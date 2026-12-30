/**
 * Test helper for code that takes a table lock with NOWAIT (the member split's executor does, on purpose: it refuses rather
 * than queues behind a writer). A write an earlier test left in flight (a fire-and-forget embedding enqueue, say) can hold a
 * row lock when the next apply starts, and the lock then refuses with 55P03. `waitUntilTablesUnlocked` waits until the
 * tables can be locked exclusively without waiting: the same retry an operator would make.
 *
 * #9356: a background AUTOVACUUM holds ShareUpdateExclusiveLock on a table and refuses the same lock (`autovacuum: VACUUM ANALYZE
 * public.nodes` was named in CI), and `cleanDb`'s deletes are what make it want the table. So the helper first turns autovacuum off on
 * the given tables; the ALTER takes that lock itself, which cancels a vacuum already running. It touches the test database only.
 */
import type { PrismaClient } from '../../generated/prisma/index.js';

const LOCK_NOT_AVAILABLE = '55P03';

export async function waitUntilTablesUnlocked(
  db: PrismaClient, tables: readonly string[], opts: { attempts?: number; delayMs?: number } = {},
): Promise<void> {
  for (const t of tables) await db.$executeRawUnsafe(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
  const attempts = opts.attempts ?? 200;
  const delayMs = opts.delayMs ?? 100;
  for (let i = 0; i < attempts; i++) {
    try {
      await db.$transaction(async (tx) => { await tx.$executeRawUnsafe(`LOCK TABLE ${tables.join(', ')} IN EXCLUSIVE MODE NOWAIT`); });
      return;
    } catch (e) {
      const code = (e as { meta?: { code?: string } } | null)?.meta?.code ?? (e as { code?: string } | null)?.code;
      if (code !== LOCK_NOT_AVAILABLE) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`${tables.join(', ')} stayed locked by a background write`);
}
