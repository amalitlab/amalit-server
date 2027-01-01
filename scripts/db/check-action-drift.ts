/**
 * #9262 (QAAI = A, cor:acl:140:02): the READ-ONLY check of the stored actions against the code list, before a deploy that refuses a
 * changed meaning. It compares every action in the list with its stored row (the fields the deploy stores) and names each one missing
 * from the table and each whose stored meaning differs, with the fields. It reads only the `actions` table, in a read-only transaction:
 * no grant, no other row. A drifted row is what the deploy would refuse, so a finding is settled by a recorded decision before the deploy.
 *
 *   DATABASE_URL=<url> pnpm tsx scripts/db/check-action-drift.ts
 *
 * A run against production needs its own register grant, like any production read.
 *
 * Exit codes: 0 no drift, 1 failed (the line names a class, `connect`, `query` or `other`, and nothing of the error), 2 no database URL,
 * 3 drift found. Exit 0 also when rows are ONLY MISSING: the deploy inserts a missing name and a missing name is no drift, so read the
 * `db.actions_drift.missing` lines (and `missing=` in the summary) as well as the exit code to see what a deploy would add; only a changed
 * meaning exits 3. It prints action names, field names and counts only, never a URL, a value or an error body.
 */
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { PLATFORM_ACTIONS, actionDrift, type ActionDefinition } from '../../src/modules/platform/lib/grants/actions.js';

/** A comparator that returns 0 for equal names (a sort that never does is not a total order). */
export const compareNames = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * amalit-server#9392: why a check failed, as one word from a closed set, never an error's text (a URL or a value can sit in it):
 * `connect` (the database could not be reached; a malformed URL is not pinned by a test), `query` (the database answered with an error), `other`.
 */
export function errorClass(e: unknown): 'connect' | 'query' | 'other' {
  const name = e instanceof Error ? e.name : '';
  if (name === 'PrismaClientInitializationError') return 'connect';
  if (name === 'PrismaClientKnownRequestError' || name === 'PrismaClientUnknownRequestError' || name === 'PrismaClientRustPanicError') return 'query';
  return 'other';
}

export async function main(env: NodeJS.ProcessEnv, log: (line: string) => void, list: readonly ActionDefinition[] = PLATFORM_ACTIONS): Promise<number> {
  const url = env.DATABASE_URL;
  if (!url) { log('db.actions_drift.database_url_missing'); return 2; }
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    const drift = await client.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return actionDrift(tx, list);
    });
    for (const c of [...drift.changed].sort((a, b) => compareNames(a.action, b.action))) log(`db.actions_drift.changed action=${c.action} fields=${c.fields.join(',')}`);
    for (const m of [...drift.missing].sort(compareNames)) log(`db.actions_drift.missing action=${m}`);
    log(`db.actions_drift checked=${drift.checked} missing=${drift.missing.length} drifted=${drift.changed.length}`);
    return drift.changed.length > 0 ? 3 : 0;
  } catch (e) {
    log(`db.actions_drift_failed class=${errorClass(e)}`);
    return 1;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.env, (line) => console.log(line));
}
