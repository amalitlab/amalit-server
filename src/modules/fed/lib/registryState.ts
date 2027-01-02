/**
 * amalit-server#8922 (S2a) — the one `registry_state` row. Storage only: no registry call and no rule.
 *
 * Each write is one `INSERT ... ON CONFLICT`, so two first writers do not race (a Prisma upsert can). Times are the
 * database's clock, stored as UTC like every `timestamp` column here.
 */
import type { Prisma, PrismaClient, RegistryState } from '../../../generated/prisma/index.js';

type Db = PrismaClient | Prisma.TransactionClient;

/** After this long without word from the registry (a push that advanced something, or a feed answer), the feed counts as silent and the job pulls. */
export const FEED_SILENCE_SECONDS = 15 * 60;

export function readRegistryState(db: Db): Promise<RegistryState | null> {
  return db.registryState.findUnique({ where: { id: 1 } });
}

/** Never lowers the cursor: `GREATEST` ignores the NULL of a cursor not yet set. */
export async function setFeedCursor(db: Db, seq: bigint): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, feed_cursor) VALUES (1, ${seq})
    ON CONFLICT (id) DO UPDATE SET feed_cursor = GREATEST(registry_state.feed_cursor, EXCLUDED.feed_cursor)`;
}

export async function saveDirectory(db: Db, directory: Prisma.InputJsonValue, etag: string | null): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, directory, directory_etag, directory_fetched_at)
    VALUES (1, ${JSON.stringify(directory)}::jsonb, ${etag}, clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT (id) DO UPDATE SET directory = EXCLUDED.directory, directory_etag = EXCLUDED.directory_etag,
      directory_fetched_at = EXCLUDED.directory_fetched_at`;
}

export async function touchRegistryWord(db: Db): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, last_registry_word_at) VALUES (1, clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT (id) DO UPDATE SET last_registry_word_at = EXCLUDED.last_registry_word_at`;
}

/** A 304 answer to the directory request: the copy stands and is as fresh as the fetch. */
export async function touchDirectoryFetched(db: Db): Promise<void> {
  await db.$executeRaw`
    UPDATE registry_state SET directory_fetched_at = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = 1 AND directory IS NOT NULL`;
}

/**
 * How old the directory copy and the registry's last word are, by the database's own clock (the one that stamped them), in
 * seconds; null for one never stored.
 */
export async function registryStateAges(db: Db): Promise<{ directoryAgeSeconds: number | null; wordAgeSeconds: number | null }> {
  const [row] = await db.$queryRaw<Array<{ directory_age: number | null; word_age: number | null }>>`
    SELECT EXTRACT(EPOCH FROM (clock_timestamp() AT TIME ZONE 'UTC' - directory_fetched_at))::float8 AS directory_age,
           EXTRACT(EPOCH FROM (clock_timestamp() AT TIME ZONE 'UTC' - last_registry_word_at))::float8 AS word_age
    FROM registry_state WHERE id = 1`;
  return { directoryAgeSeconds: row?.directory_age ?? null, wordAgeSeconds: row?.word_age ?? null };
}

export async function setPrefixLength(db: Db, length: number): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, prefix_length) VALUES (1, ${length})
    ON CONFLICT (id) DO UPDATE SET prefix_length = EXCLUDED.prefix_length`;
}

/** amalit-server#8938 — a reissue from `oldKid` starts: the key is kept, `done` is cleared and so is every receipt's status. */
export async function startReissueState(db: PrismaClient, oldKid: string): Promise<void> {
  await db.$transaction([
    db.$executeRaw`
      INSERT INTO registry_state (id, reissue_old_kid) VALUES (1, ${oldKid})
      ON CONFLICT (id) DO UPDATE SET reissue_old_kid = EXCLUDED.reissue_old_kid, reissue_done_at = NULL`,
    db.registryReceipt.updateMany({ where: { reissueStatus: { not: null } }, data: { reissueStatus: null } }),
  ]);
}

/** This server has presented everything and said `done`. */
export async function setReissueDone(db: Db): Promise<void> {
  await db.$executeRaw`UPDATE registry_state SET reissue_done_at = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = 1`;
}

export async function clearReissueState(db: Db): Promise<void> {
  await db.$executeRaw`UPDATE registry_state SET reissue_old_kid = NULL, reissue_done_at = NULL WHERE id = 1`;
}
