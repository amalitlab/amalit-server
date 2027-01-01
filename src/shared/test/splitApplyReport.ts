/**
 * #9356: the member split's apply takes `LOCK TABLE … NOWAIT` and, since #9361, answers the typed SPLIT_TABLES_BUSY, which carries
 * no detail on purpose. A test that calls the apply wraps it here so a CI refusal names who held what: for each locked table the
 * backends that hold or wait on it (the first query adds the transaction, tuple and advisory rows once), read on a separate
 * connection. On any other Prisma error it adds the code, meta and cause (vitest cuts a Prisma error to its first line) and keeps
 * `code` and `meta` on the rethrown error. An error that is neither the refusal nor a Prisma error (a Node ECONNRESET, say) is rethrown untouched. It reports; it does not retry, wait or change the refusal (the lock stays NOWAIT).
 */
import type { PrismaClient } from '../../generated/prisma/index.js';
import { describeLockHolders } from './lockWait.js';

type Reader = Pick<PrismaClient, '$queryRaw'>;
/** A Prisma request error code (P2028 …) or a driver code under `meta`: what the executor's refusals and timeouts carry. */
const isPrismaError = (e: any): boolean => /^P\d{4}$/.test(String(e?.code ?? '')) || e?.meta !== undefined;

export function withSplitRefusalReport<D extends Reader, A extends unknown[], R>(
  apply: (d: D, ...rest: A) => Promise<R>,
  tables: readonly string[],
): (d: D, ...rest: A) => Promise<R> {
  return async (d, ...rest) => Promise.resolve().then(() => apply(d, ...rest)).catch(async (e: any) => {
    if (e?.message === 'SPLIT_TABLES_BUSY') {
      let holders: string;
      try {
        const rows: unknown[] = []; let truncated = false;
        for (const [i, t] of tables.entries()) {
          const found = await describeLockHolders(d, t); truncated = truncated || found.truncated;
          // describeLockHolders returns the tuple, transaction and advisory rows (no relation of their own) on every call: keep them from the first only.
          const firstCall = i === 0;
          rows.push(...found.rows.filter((r) => firstCall || r.relation === t));
        }
        holders = JSON.stringify(rows, null, 1) + (truncated ? '\n(truncated)' : '');
      } catch (captureErr) { holders = `(capture failed: ${String((captureErr as Error)?.message ?? captureErr)})`; }
      const { message: _m, cause: _c, stack: _s, ...own } = { ...e }; // #9465: never let an own `message`/`cause`/`stack` field replace the wrapped ones
      throw Object.assign(new Error(`${e.message}\nlock holders on ${tables.join(', ')} at the refusal (#9356):\n${holders}`, { cause: e }), own);
    }
    if (!isPrismaError(e)) throw e;
    throw Object.assign(new Error(`${e.message}\nprisma code=${e.code} meta=${JSON.stringify(e.meta)} cause=${String(e.cause)}`, { cause: e }), { code: e.code, meta: e.meta });
  });
}
