/**
 * Test helper for code that takes a table lock with NOWAIT (the member split's executor does, on purpose: it refuses rather
 * than queues behind a writer). A write an earlier test left in flight (a fire-and-forget embedding enqueue, say) can hold a
 * row lock when the next apply starts, and the lock then refuses with 55P03. `waitUntilTablesUnlocked` waits until the
 * tables can be locked exclusively without waiting: the same retry an operator would make.
 *
 * #9356: a background AUTOVACUUM holds ShareUpdateExclusiveLock on a table and refuses the same lock (`autovacuum: VACUUM ANALYZE
 * public.nodes` was named in CI), and `cleanDb`'s deletes are what make it want the table. So the helper first turns autovacuum off on
 * the given tables. The ALTER takes that lock itself, and Postgres cancels an ORDINARY autovacuum that blocks it once `deadlock_timeout`
 * passes; an anti-wraparound vacuum is not cancelled. It touches the test database only.
 *
 * #9459: the ALTER runs under `SET LOCAL lock_timeout`, inside the same retry as the lock, so a stronger lock held on a table (ACCESS
 * EXCLUSIVE, say) reaches the bounded "stayed locked" error instead of queueing the ALTER behind it. The timeout must stay above
 * `deadlock_timeout` (1 s by default) or the ALTER could never cancel a vacuum; the overall wait is one deadline, attempts x delay, as before.
 * Each ALTER is its own transaction (Prisma's 5 s limit applies to one, not to all of them) and runs until it has succeeded.
 */
import type { PrismaClient } from '../../generated/prisma/index.js';

const LOCK_NOT_AVAILABLE = '55P03'; // also what `lock_timeout` raises
const DEFAULT_ALTER_LOCK_TIMEOUT_MS = 2_000;

/** A table name as an identifier, `schema.table` or plain: every part double-quoted, a quote inside it doubled. */
export function quoteTable(name: string): string {
  return name.split('.').map((part) => `"${part.replaceAll('"', '""')}"`).join('.');
}

export async function waitUntilTablesUnlocked(
  db: PrismaClient, tables: readonly string[], opts: { attempts?: number; delayMs?: number; alterLockTimeoutMs?: number } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 200;
  const delayMs = opts.delayMs ?? 100;
  const alterTimeoutMs = Math.trunc(opts.alterLockTimeoutMs ?? DEFAULT_ALTER_LOCK_TIMEOUT_MS);
  // One deadline for the whole call, the one the retries always had (attempts x delay): the ALTER waits come out of it, so a lock held
  // against the ALTER cannot stretch the call to attempts x lock_timeout (#9459, LOCAL F1).
  const deadline = Date.now() + attempts * delayMs;
  const quoted = tables.map(quoteTable);
  const pending = new Set(quoted); // tables whose autovacuum is not yet off: each is altered once, in a transaction of its own
  for (let i = 0; i < attempts; i++) {
    try {
      for (const t of [...pending]) {
        const timeoutMs = Math.max(50, Math.min(alterTimeoutMs, deadline - Date.now()));
        await db.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${timeoutMs}ms'`);
          await tx.$executeRawUnsafe(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
        });
        pending.delete(t);
      }
      await db.$transaction(async (tx) => { await tx.$executeRawUnsafe(`LOCK TABLE ${quoted.join(', ')} IN EXCLUSIVE MODE NOWAIT`); });
      return;
    } catch (e) {
      const code = (e as { meta?: { code?: string } } | null)?.meta?.code ?? (e as { code?: string } | null)?.code;
      if (code !== LOCK_NOT_AVAILABLE) throw e;
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`${tables.join(', ')} stayed locked by a background write`);
}
