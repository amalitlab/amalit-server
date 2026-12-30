/**
 * An unrelated lock wait in this database, parked before a race starts (#8906 F2, #8985): C holds a row's lock, D waits for
 * it. `fn` runs while that wait stands; then C lets go and D finishes. A barrier that counts any lock wait in the database is
 * satisfied by D alone; a barrier that counts the waiters behind the race's own holder is not. The two race tests that need
 * the proof share this one copy (deleteJudgedScope8896, resolvers.deleteLockedRowCheck8860).
 *
 * The cleanup never hides a failure of `fn`: C and D are both settled before anything is thrown, and `fn`'s own error wins over
 * theirs (#8985 item 3: `await c; await d` in a `finally` replaced it). When `fn` succeeds, a failure of C or D is thrown.
 */
import type { PrismaClient } from '../../generated/prisma/index.js';
import { backendPid, waitForLockWaitersBlockedBy } from './lockWait.js';

export async function withUnrelatedWait<T>(db: PrismaClient, nodeId: string, fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const heldP = new Promise<number>((r) => { held = r; });
  const c = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${nodeId} FOR UPDATE`;
    held(await backendPid(tx));
    await gate;
  }, { timeout: 60_000 });
  const cPid = await heldP;
  const d = db.$queryRaw`SELECT id FROM nodes WHERE id = ${nodeId} FOR UPDATE`.then(() => undefined); // waits on C's row lock like a writer would; .then starts it: a Prisma raw query is lazy. Not an UPDATE: this is not a node writer (resolvers.nodeUpdatedByUser2176 scans non-test files for one)
  let result!: T;
  let failure: { error: unknown } | null = null;
  try {
    await waitForLockWaitersBlockedBy(db, cPid);
    result = await fn();
  } catch (error) {
    failure = { error };
  }
  release();
  return answerOrThrow(failure, await Promise.allSettled([c, d]), result);
}

/** What the helper ends with, pure so a test can pin the order: the body's own failure, else a failed cleanup, else the answer. */
export function answerOrThrow<T>(failure: { error: unknown } | null, cleanup: readonly PromiseSettledResult<unknown>[], answer: T): T {
  if (failure) throw failure.error;
  for (const s of cleanup) if (s.status === 'rejected') throw s.reason;
  return answer;
}
