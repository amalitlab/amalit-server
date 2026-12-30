/**
 * amalit-server#9356: the member split's NOWAIT table lock was refused in CI by `autovacuum: VACUUM ANALYZE public.nodes`
 * (ShareUpdateExclusiveLock, which conflicts with the split's EXCLUSIVE lock). `waitUntilTablesUnlocked` is what tests call before an
 * apply, so it also turns autovacuum off on the tables it is given, in the test database only: `cleanDb`'s deletes are what
 * make autovacuum want those tables. The ALTER takes ShareUpdateExclusiveLock itself, so a vacuum already running on a table is
 * cancelled by it.
 */
import { describe, expect, it } from 'vitest';
import { db } from '../integrations/db/client.js';
import { waitUntilTablesUnlocked } from './tableLocks.js';

const optionsOf = async (table: string) =>
  (await db.$queryRawUnsafe<{ reloptions: string[] | null }[]>(`SELECT reloptions FROM pg_class WHERE oid = '${table}'::regclass`))[0].reloptions ?? [];

describe('#9356 waitUntilTablesUnlocked', () => {
  it('turns autovacuum off on the tables it waits for, and only on those', async () => {
    const tables = ['nodes', 'org_members'];
    await db.$executeRawUnsafe('ALTER TABLE nodes RESET (autovacuum_enabled)');
    await db.$executeRawUnsafe('ALTER TABLE org_members RESET (autovacuum_enabled)');
    await db.$executeRawUnsafe('ALTER TABLE apps RESET (autovacuum_enabled)');
    await waitUntilTablesUnlocked(db, tables);
    for (const t of tables) expect(await optionsOf(t), t).toContain('autovacuum_enabled=false');
    expect(await optionsOf('apps')).not.toContain('autovacuum_enabled=false');
  });

  it('still refuses to hide a table that stays locked', async () => {
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let ready!: () => void; const isReady = new Promise<void>((r) => { ready = r; });
    const held = db.$transaction(async (tx) => { await tx.$executeRawUnsafe('LOCK TABLE org_members IN ROW EXCLUSIVE MODE'); ready(); await released; }, { timeout: 30_000, maxWait: 10_000 });
    await isReady;
    try { await expect(waitUntilTablesUnlocked(db, ['org_members'], { attempts: 3, delayMs: 10 })).rejects.toThrow('stayed locked'); }
    finally { release(); await held.catch(() => undefined); }
  });
});
