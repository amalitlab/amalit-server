/**
 * #990, #7063, #8884: a worker NAME to its id within one App. Moved out of resolvers.worker.ts (#8884) so every reader
 * (the resolvers, the chat's mention filter) shares one definition.
 */
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';
import { refHasUnstorableChars } from '../../../shared/lib/entityRef/refNamesNothing.js';

/**
 * Resolve a worker NAME to its id within one App (#990) — the ergonomic handle
 * a human already knows ("Iris"), for surfaces that carry App context.
 *
 * Judged with the DATABASE's `lower()`, the exact expression
 * `workers_app_name_uniq` indexes — never ECMAScript `toLowerCase()`, whose
 * locale-sensitive folding diverges on dotted capital I and friends, so a
 * JS-folded lookup could miss the very row the constraint says owns the name
 * (the `takenWorkersByName` rule, #985 review).
 *
 * #8884 (#6382 W10; QAFO = a, D-2026-12-11-005; QAHK, Proposed): the live worker that holds the name now; else the
 * worker that took it last, from the name history (`worker_names.taken_at`) — a worker renamed away from it, or a
 * retired one, until another takes the name. So a retired worker still resolves by its name while no live worker has
 * taken it, and the caller refuses the BINDING with the specific `WORKER_RETIRED`, which is far more useful than "not
 * found" for a name the user can see in the roster. One answer per name: the live holder is unique
 * (`workers_app_name_uniq`), and the history is ordered.
 *
 * Identity only. This function answers "does this App have an Iris?", which is
 * a fact about the roster — so every caller MUST apply the staff read gate
 * (`requireWorkerReadAccess`) BEFORE calling it, or it becomes an existence
 * oracle over another tenant's staff.
 */
export async function resolveWorkerIdByName(
  db: DbClient,
  appId: string,
  name: string,
): Promise<string | null> {
  const trimmed = name.trim();
  if (trimmed === '') return null; // blank is absent (cor:agt:020:02)
  // #4971: a NUL or lone surrogate names nothing (no stored name holds one); Postgres would reject it as a
  // query parameter and the lookup would surface as a driver fault instead of the absent answer.
  if (refHasUnstorableChars(trimmed)) return null;
  return (await resolveWorkerIdsByName(db, appId, [trimmed])).get(trimmed) ?? null;
}

/**
 * #7063 — {@link resolveWorkerIdByName} for many names in one query: the worker of each name that has one, by the name
 * as given. #8884: the live holder first, else the latest holder in the name history (ties, which the clock makes
 * unlikely, go to the higher row id, so the answer is stable).
 */
export async function resolveWorkerIdsByName(
  db: Pick<DbClient, '$queryRaw'>,
  appId: string,
  names: readonly string[],
): Promise<Map<string, string>> {
  const usable = names.filter((n) => n.trim() !== '' && !refHasUnstorableChars(n.trim())); // as the single lookup
  if (usable.length === 0) return new Map();
  const rows = await db.$queryRaw<{ i: number; id: string | null }[]>`
    SELECT n.i::int AS i, COALESCE(
      (SELECT w.id FROM workers w WHERE w.app_id = ${appId} AND lower(w.name) = lower(n.name) AND w.retired_at IS NULL),
      (SELECT h.worker_id FROM worker_names h WHERE h.app_id = ${appId} AND lower(h.name) = lower(n.name)
        ORDER BY h.taken_at DESC, h.id DESC LIMIT 1)) AS id
    FROM unnest(${usable.map((n) => n.trim())}::text[]) WITH ORDINALITY AS n(name, i)`;
  return new Map(rows.flatMap((r) => (r.id == null ? [] : [[usable[r.i - 1], r.id] as const])));
}

