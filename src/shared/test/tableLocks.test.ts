/**
 * amalit-server#9356: the member split's NOWAIT table lock was refused in CI by `autovacuum: VACUUM ANALYZE public.nodes`
 * (ShareUpdateExclusiveLock, which conflicts with the split's EXCLUSIVE lock). `waitUntilTablesUnlocked` is what tests call before an
 * apply, so it also turns autovacuum off on the tables it is given, in the test database only: `cleanDb`'s deletes are what
 * make autovacuum want those tables. The ALTER takes ShareUpdateExclusiveLock itself, so a vacuum already running on a table is
 * cancelled by it.
 */
import { describe, expect, it } from 'vitest';
import { db } from '../integrations/db/client.js';
import { quoteTable, waitUntilTablesUnlocked } from './tableLocks.js';

const optionsOf = async (table: string) =>
  (await db.$queryRawUnsafe<{ reloptions: string[] | null }[]>(`SELECT reloptions FROM pg_class WHERE oid = '${table}'::regclass`))[0].reloptions ?? [];

/** Holds `mode` on `table` in an open transaction until the returned function is called. */
async function holdLock(table: string, mode: string): Promise<() => Promise<void>> {
  let release!: () => void; const released = new Promise<void>((r) => { release = r; });
  let ready!: () => void; const isReady = new Promise<void>((r) => { ready = r; });
  const held = db.$transaction(async (tx) => { await tx.$executeRawUnsafe(`LOCK TABLE ${table} IN ${mode} MODE`); ready(); await released; }, { timeout: 30_000, maxWait: 10_000 });
  await isReady;
  return async () => { release(); await held.catch(() => undefined); };
}

describe('#9356 waitUntilTablesUnlocked', () => {
  // This pins the mechanism (the option is set, on those tables only). That a running autovacuum is cancelled by the ALTER is Postgres's
  // behaviour, after deadlock_timeout and for ordinary autovacuum only; it is not driven here (no vacuum can be made to run on demand).
  it('turns autovacuum off on the tables it waits for, and only on those', async () => {
    const tables = ['nodes', 'org_members'];
    await db.$executeRawUnsafe('ALTER TABLE nodes RESET (autovacuum_enabled)');
    await db.$executeRawUnsafe('ALTER TABLE org_members RESET (autovacuum_enabled)');
    await db.$executeRawUnsafe('ALTER TABLE apps RESET (autovacuum_enabled)');
    await waitUntilTablesUnlocked(db, tables);
    for (const t of tables) expect(await optionsOf(t), t).toContain('autovacuum_enabled=false');
    expect(await optionsOf('apps')).not.toContain('autovacuum_enabled=false');
  });

  it('a ROW EXCLUSIVE lock held on the table does not stop the ALTER (it does not queue behind it), and the lock it cannot take is refused as stayed locked', async () => {
    const release = await holdLock('org_members', 'ROW EXCLUSIVE');
    try { await expect(waitUntilTablesUnlocked(db, ['org_members'], { attempts: 3, delayMs: 10 })).rejects.toThrow('stayed locked'); }
    finally { await release(); }
  });

  // #9459: a STRONGER lock than the ALTER takes. Without `lock_timeout` the ALTER queues behind it and the call hangs until the test's own
  // timeout instead of raising the bounded error.
  it('an ACCESS EXCLUSIVE lock held on the table reaches the bounded stayed-locked error, not a hang', async () => {
    const release = await holdLock('org_members', 'ACCESS EXCLUSIVE');
    const started = Date.now();
    try { await expect(waitUntilTablesUnlocked(db, ['org_members'], { attempts: 3, delayMs: 10, alterLockTimeoutMs: 100 })).rejects.toThrow('stayed locked'); }
    finally { await release(); }
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  // #9459 (LOCAL F1): the bound is one deadline, not attempts x lock_timeout. All defaults but the delay: 200 attempts of 10 ms is a 2 s deadline;
  // had each attempt waited its own 2 s lock_timeout, this would take minutes.
  it('with the default attempts and ALTER timeout, an ACCESS EXCLUSIVE lock reaches stayed-locked at the deadline (attempts x delay), not after attempts x lock_timeout', async () => {
    const release = await holdLock('org_members', 'ACCESS EXCLUSIVE');
    const started = Date.now();
    try { await expect(waitUntilTablesUnlocked(db, ['org_members'], { delayMs: 10 })).rejects.toThrow('stayed locked'); }
    finally { await release(); }
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);

  // #9566 (follow-up of #9472, LOCAL delta F1): each ALTER's lock_timeout is min(alterLockTimeoutMs, time left to the deadline). Here the deadline
  // (3 attempts x 100 ms = 300 ms) is far below the ALTER timeout (5 s): with the cap the one ALTER gives up at the deadline; with the plain
  // alterLockTimeoutMs it would wait its 5 s behind the ACCESS EXCLUSIVE lock before the deadline break could run.
  it('the ALTER wait is capped by the time left to the deadline: a deadline far below alterLockTimeoutMs is overshot by well under that timeout', async () => {
    const release = await holdLock('org_members', 'ACCESS EXCLUSIVE');
    const started = Date.now();
    try { await expect(waitUntilTablesUnlocked(db, ['org_members'], { attempts: 3, delayMs: 100, alterLockTimeoutMs: 5_000 })).rejects.toThrow('stayed locked'); }
    finally { await release(); }
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 30_000);

  // #9566: a table whose ALTER has succeeded is not altered again on the next attempt. ROW EXCLUSIVE does not stop the ALTER but refuses the
  // NOWAIT lock, so every attempt gets past the ALTERs and fails at the lock: the retry the ALTERs must not repeat on.
  it('the ALTERs run once per table across the retries of the lock', async () => {
    const tables = ['org_members', 'nodes'];
    const ran: string[] = [];
    const spy = { $transaction: (fn: (tx: unknown) => Promise<unknown>) => db.$transaction((tx) => fn(new Proxy(tx, {
      get: (target, prop, recv) => prop === '$executeRawUnsafe'
        ? (sql: string) => { ran.push(sql); return (target as never as Record<string, (s: string) => unknown>).$executeRawUnsafe!(sql); }
        : Reflect.get(target, prop, recv),
    }))) } as unknown as Parameters<typeof waitUntilTablesUnlocked>[0];
    const release = await holdLock('org_members', 'ROW EXCLUSIVE');
    try { await expect(waitUntilTablesUnlocked(spy, tables, { attempts: 5, delayMs: 250 })).rejects.toThrow('stayed locked'); }
    finally { await release(); }
    const alters = ran.filter((s) => s.startsWith('ALTER TABLE'));
    // At least two attempts, not exactly five (#9593): the call's deadline is attempts x delay, and a host so loaded that it ends the retries early
    // must not fail this test. Two attempts are all the once-only claim needs: a repeated ALTER would show on the second.
    expect(ran.filter((s) => s.startsWith('LOCK TABLE')).length, 'the lock was retried').toBeGreaterThanOrEqual(2);
    expect(alters.length, alters.join(' | ')).toBe(tables.length);
    expect(new Set(alters).size).toBe(tables.length);
  });

  it('the ALTERs of many tables each run in a transaction of their own: twenty-three distinct tables are altered in one call', async () => {
    const names = (await db.$queryRawUnsafe<{ tablename: string }[]>(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename LIMIT 23`)).map((r) => r.tablename);
    expect(names).toHaveLength(23);
    await waitUntilTablesUnlocked(db, names);
    for (const t of names) expect(await optionsOf(t), t).toContain('autovacuum_enabled=false');
  }, 30_000);

  it('a schema-qualified name works, and the identifier is quoted', async () => {
    await waitUntilTablesUnlocked(db, ['public.org_members']);
    expect(await optionsOf('public.org_members')).toContain('autovacuum_enabled=false');
    expect(quoteTable('public.nodes')).toBe('"public"."nodes"');
    expect(quoteTable('a"b')).toBe('"a""b"');
  });
});
