/**
 * #9356: the member split's apply takes `LOCK TABLE … NOWAIT` and, since #9361, answers the typed SPLIT_TABLES_BUSY, which carries
 * no detail on purpose. A test that calls the apply wraps it here so a CI refusal names who held what: for each locked table the
 * backends that hold or wait on it (the first query adds the transaction, tuple and advisory rows once), read on a separate
 * connection. On any other Prisma error it adds the code, meta and cause (vitest cuts a Prisma error to its first line) and keeps
 * `code` and `meta` on the rethrown error. It reports; it does not retry, wait or change the refusal (the lock stays NOWAIT).
 */
import { describeLockHolders } from './lockWait.js';

export function withSplitRefusalReport<A extends unknown[], R>(
  apply: (d: any, ...rest: A) => Promise<R>,
  tables: readonly string[],
): (d: any, ...rest: A) => Promise<R> {
  return (d, ...rest) => apply(d, ...rest).catch(async (e: any) => {
    if (e?.message === 'SPLIT_TABLES_BUSY') {
      let holders: string;
      try {
        const rows: unknown[] = []; let truncated = false;
        for (const [i, t] of tables.entries()) {
          const found = await describeLockHolders(d, t); truncated = truncated || found.truncated;
          rows.push(...found.rows.filter((r) => i === 0 || r.relation === t));
        }
        holders = JSON.stringify(rows, null, 1) + (truncated ? '\n(truncated)' : '');
      } catch (captureErr) { holders = `(capture failed: ${String((captureErr as Error)?.message ?? captureErr)})`; }
      throw new Error(`${e.message}\nlock holders on ${tables.join(', ')} at the refusal (#9356):\n${holders}`, { cause: e });
    }
    if (e?.code === undefined && e?.meta === undefined) throw e;
    throw Object.assign(new Error(`${e.message}\nprisma code=${e.code} meta=${JSON.stringify(e.meta)} cause=${String(e.cause)}`, { cause: e }), { code: e.code, meta: e.meta });
  });
}
