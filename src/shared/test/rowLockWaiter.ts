/**
 * An exact barrier for race tests that wait on a ROW lock (#9177, follow-up of #9163): poll pg_stat_activity until some
 * other backend of this database is blocked on a row lock (a transaction-id or tuple lock), instead of sleeping a fixed
 * time that passes without proof when the contender starts late. Fails loudly when none waits within the bound.
 * Test code only; the advisory-lock twin is `advisoryWaiter.ts` (#1739).
 */
import type { PrismaClient } from '../../generated/prisma/index.js';

/** Backends of this database, other than the caller's, that are waiting on a row lock right now. */
export async function rowLockWaiterCount(db: PrismaClient): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`;
  return n;
}

/** Wait on actual PG state until `count` backends wait on a row lock; throws after `timeoutMs`. */
export async function waitForRowLockWaiter(db: PrismaClient, { count = 1, timeoutMs = 3_000 }: { count?: number; timeoutMs?: number } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await rowLockWaiterCount(db)) >= count) return;
    if (Date.now() > deadline) throw new Error(`no backend waited on a row lock within ${timeoutMs} ms (wanted ${count})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
