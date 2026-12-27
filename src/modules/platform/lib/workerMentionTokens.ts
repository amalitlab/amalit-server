/**
 * #8884 (#6382 W10; QAFO = a, D-2026-12-11-005; QAHK, Proposed): the mention tokens that reach each Worker — the token
 * of its current name, and the token of every name it gave up that still leads to it. A former name leads to the Worker
 * that took it last (`worker_names.taken_at`) while no live Worker holds it now, the same rule as `resolveWorkerIdByName`;
 * once another takes the name, a mention of it reaches the new holder only.
 *
 * Every reader that asks "does this message mention this Worker" takes its tokens from here (the wake scan, the delivery
 * batch, the register's mention read, the chat's mentionsRef filter), so none of them can disagree on who a name reaches.
 * Mentions themselves are stored as written (the raw tokens, cor:agt:020:04); only the reader side widens.
 */
import { Prisma } from '../../../generated/prisma/index.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';
import { mentionTokenOf } from './mentionToken.js';

/**
 * The one rule: a former name `h` (a `worker_names` row) of the Worker `w` still leads to it. Both readers below put it in
 * their WHERE, so they cannot drift apart.
 */
const FORMER_NAME_REACHES = Prisma.sql`lower(h.name) IS DISTINCT FROM lower(w.name)
      AND NOT EXISTS (SELECT 1 FROM workers o
        WHERE o.app_id = h.app_id AND o.retired_at IS NULL AND lower(o.name) = lower(h.name))
      AND NOT EXISTS (SELECT 1 FROM worker_names x
        WHERE x.app_id = h.app_id AND lower(x.name) = lower(h.name)
          AND (x.taken_at > h.taken_at OR (x.taken_at = h.taken_at AND x.id > h.id)))`;

function addToken(list: string[], name: string | null): void {
  const token = mentionTokenOf(name);
  if (token && !list.includes(token)) list.push(token);
}

/** Worker id → its tokens, current name first; a Worker that no name reaches maps to []. */
export async function workerMentionTokens(
  db: Pick<DbClient, '$queryRaw'>,
  workers: readonly { id: string; name: string | null }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const w of workers) {
    const own = mentionTokenOf(w.name);
    out.set(w.id, own ? [own] : []);
  }
  if (workers.length === 0) return out;
  const former = await db.$queryRaw<Array<{ worker_id: string; name: string }>>`
    SELECT h.worker_id, h.name
    FROM worker_names h
    JOIN workers w ON w.id = h.worker_id
    WHERE h.worker_id = ANY(${workers.map((w) => w.id)}::text[])
      AND ${FORMER_NAME_REACHES}
    ORDER BY h.worker_id, h.taken_at DESC, h.id DESC`;
  for (const r of former) addToken(out.get(r.worker_id)!, r.name);
  return out;
}

/**
 * The same tokens for the Workers `where` selects (a predicate on `workers w`), read in ONE query with the Workers
 * themselves: for a caller that has not loaded them (the register's mention read, the chat's mentionsRef filter; #7101's
 * budget). Worker id → its tokens, current name first; every selected Worker has an entry, [] when no name reaches it.
 */
export async function mentionTokensOfWorkersWhere(
  db: Pick<DbClient, '$queryRaw'>,
  where: Prisma.Sql,
): Promise<Map<string, string[]>> {
  const rows = await db.$queryRaw<Array<{ worker_id: string; name: string | null }>>`
    SELECT worker_id, name FROM (
      SELECT w.id AS worker_id, w.name, 0 AS former, NULL::timestamp AS taken_at, NULL::text AS hid FROM workers w WHERE ${where}
      UNION ALL
      SELECT h.worker_id, h.name, 1, h.taken_at, h.id FROM worker_names h JOIN workers w ON w.id = h.worker_id
      WHERE (${where}) AND ${FORMER_NAME_REACHES}
    ) t ORDER BY worker_id, former, taken_at DESC, hid DESC`;
  const out = new Map<string, string[]>();
  for (const r of rows) {
    let list = out.get(r.worker_id);
    if (!list) out.set(r.worker_id, (list = []));
    addToken(list, r.name);
  }
  return out;
}
