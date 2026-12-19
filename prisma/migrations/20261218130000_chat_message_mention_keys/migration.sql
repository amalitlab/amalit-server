-- CreateTable
CREATE TABLE "chat_message_mention_keys" (
    "channel_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "node_id" TEXT NOT NULL,

    CONSTRAINT "chat_message_mention_keys_pkey" PRIMARY KEY ("channel_id","key","seq","node_id")
);

-- CreateIndex
CREATE INDEX "chat_message_mention_keys_node_id_idx" ON "chat_message_mention_keys"("node_id");

-- No node write can fall between the fill and the triggers: the file is one transaction (Prisma runs it in one, so SET
-- LOCAL holds to its end), and this lock holds off every writer to its end; readers of nodes are never stopped, since
-- nothing below takes a stronger lock on nodes (the triggers are created with CREATE OR REPLACE, not dropped).
-- A busy nodes table is not waited for: under the lock timeout a lock not granted in time (55P03) or a deadlock (40P01)
-- becomes the HDPRF refusal (#3770, as #6254's migration does), so boot marks this migration rolled back and serves, and
-- the next boot tries it again. Until it applies, the wake engine's mention search fails loudly (MENTION_KEYS_NOT_LIVE)
-- rather than miss a mention.
SET LOCAL lock_timeout = '10s';
DO $$
BEGIN
LOCK TABLE nodes IN SHARE ROW EXCLUSIVE MODE;
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'refusing to add the chat-message mention keys: nodes is busy (%)', SQLSTATE
      USING ERRCODE = 'HDPRF',
            HINT = 'The next boot retries (#7169); nothing was applied.';
END $$;

-- #7169: the mention keys of every live team-chat message, kept by triggers on nodes, so ONE mechanism covers every writer.
-- The wake engine's mention search reads them (src/modules/team/lib/tickers/dueWakes.ts, `searchMessages`): per watcher
-- and key, the first rows after its own position, in seq order, instead of walking the channel from the furthest-behind
-- watcher's position to the head. Prisma can model neither the functions nor the triggers. One source, shared verbatim
-- with migration 20261218130000_chat_message_mention_keys (pinned by a test). Idempotent.
--
-- A key says one way the message can reach a watcher. It is the wake engine's `probeMatches` predicate without its
-- authorship clause, which the search still applies, together with the whole predicate, to each row it reads:
--   t:<token>     a string in `mentions` (a direct mention of whoever has that token);
--   w:<workerId>  a worker of a team tag (`teamTagsVersion` 1 and `teamBroadcastWorkerIds`), mentioned directly;
--   b:immediate   a broadcast that wakes at once: stamped (`broadcastWakes`), and `all`, or `team` on a message older than
--                 team tags (whose stamp is read as text, as the search reads it);
--   b:mention     a broadcast a ticker subscriber is due for: every b:immediate message, and any `all` or `team` on a
--                 message older than team tags, stamped or not.
-- A message with no `mentions` array (an encrypted one stores `{"__enc": …}`) has no t: or b: key.
-- A t: or w: value over 512 bytes is keyed by its md5 instead (t#<md5>, w#<md5>), so no value a message carries can make
-- a key too long for the btree (about 2.7 kB) and fail the message's own write; the search keys a probe the same way
-- (`mentionKeyOf` in dueWakes.ts). Two values sharing an md5 only add a row, which the whole predicate then turns away.
--
-- The triggers are created with CREATE OR REPLACE, which locks nodes in SHARE ROW EXCLUSIVE mode, as the fill does:
-- DROP TRIGGER would take ACCESS EXCLUSIVE and stop every read of nodes until the transaction ends, and would leave a
-- moment with no trigger when this file runs outside one.
--
-- Only rows of node_type 'chat-message' with a channel and a seq, not deleted, have keys. Every other write to nodes
-- is passed over by the triggers' WHEN clauses and pays nothing more.

CREATE OR REPLACE FUNCTION hadron_chat_message_mention_key(kind text, v text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN octet_length(v) <= 512 THEN kind || ':' || v ELSE kind || '#' || md5(v) END
$$;

CREATE OR REPLACE FUNCTION hadron_chat_message_mention_keys_of(d jsonb) RETURNS SETOF text
LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT DISTINCT k FROM (
    SELECT public.hadron_chat_message_mention_key('t', e #>> '{}') AS k
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d->'mentions') = 'array' THEN d->'mentions' ELSE '[]'::jsonb END) e
      WHERE jsonb_typeof(e) = 'string'
    UNION ALL
    SELECT public.hadron_chat_message_mention_key('w', e #>> '{}')
      FROM jsonb_array_elements(CASE WHEN (d->'teamTagsVersion') = '1'::jsonb AND jsonb_typeof(d->'teamBroadcastWorkerIds') = 'array'
        THEN d->'teamBroadcastWorkerIds' ELSE '[]'::jsonb END) e
      WHERE jsonb_typeof(e) = 'string'
    UNION ALL
    SELECT b.k FROM (VALUES ('b:immediate'), ('b:mention')) AS b(k)
      WHERE jsonb_typeof(d->'mentions') = 'array'
        AND CASE WHEN (d->'teamTagsVersion') = '1'::jsonb
          THEN (d->'broadcastWakes') = 'true'::jsonb AND (d->'mentions') ? 'all'
          ELSE (d->'mentions') ?| ARRAY['all', 'team'] AND (b.k = 'b:mention' OR (d->>'broadcastWakes') = 'true') END
  ) keys
$$;

CREATE OR REPLACE FUNCTION hadron_chat_message_mention_keys_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM public.chat_message_mention_keys WHERE node_id = OLD.id;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.node_type = 'chat-message' AND NEW.message_channel_id IS NOT NULL AND NEW.seq IS NOT NULL
    AND NEW.deleted_at IS NULL THEN
    INSERT INTO public.chat_message_mention_keys (channel_id, key, seq, node_id)
      SELECT NEW.message_channel_id, k, NEW.seq, NEW.id FROM public.hadron_chat_message_mention_keys_of(NEW.data) k;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER chat_message_mention_keys_insert AFTER INSERT ON nodes
  FOR EACH ROW WHEN (NEW.node_type = 'chat-message')
  EXECUTE FUNCTION hadron_chat_message_mention_keys_write();

CREATE OR REPLACE TRIGGER chat_message_mention_keys_update AFTER UPDATE OF data, seq, message_channel_id, deleted_at, node_type ON nodes
  FOR EACH ROW WHEN ((OLD.node_type = 'chat-message' OR NEW.node_type = 'chat-message') AND (
    OLD.data IS DISTINCT FROM NEW.data OR OLD.seq IS DISTINCT FROM NEW.seq
    OR OLD.message_channel_id IS DISTINCT FROM NEW.message_channel_id OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
    OR OLD.node_type IS DISTINCT FROM NEW.node_type))
  EXECUTE FUNCTION hadron_chat_message_mention_keys_write();

CREATE OR REPLACE TRIGGER chat_message_mention_keys_delete AFTER DELETE ON nodes
  FOR EACH ROW WHEN (OLD.node_type = 'chat-message')
  EXECUTE FUNCTION hadron_chat_message_mention_keys_write();

-- The fill, in one statement: every live team-chat message's keys, by the same function the triggers use.
INSERT INTO chat_message_mention_keys (channel_id, key, seq, node_id)
  SELECT n.message_channel_id, k, n.seq, n.id FROM nodes n CROSS JOIN LATERAL hadron_chat_message_mention_keys_of(n.data) k
  WHERE n.node_type = 'chat-message' AND n.message_channel_id IS NOT NULL AND n.seq IS NOT NULL AND n.deleted_at IS NULL;
