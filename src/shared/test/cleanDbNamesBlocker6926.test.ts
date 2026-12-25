/**
 * #6926: cleanDb's quiescence wait (truncateAfterQuiescence) names a backend that stays busy, but only once its bound
 * has passed. With the bound equal to vitest's 10 s hook budget, the hook was cut at the same instant, so a timed-out
 * `beforeEach(cleanDb)` never said what held it (resolvers.agentTaskLint5170 on #6768's shard 10). The bound now sits
 * under the hook budget, so the warning reaches the log first. This names the blocker; it is not shown to stop the
 * timeout: a backend still writing `nodes` blocks the LOCK that follows, and the hook can still run out.
 *
 * The holder is a raw connection running pg_sleep: `active`, no table lock, so cleanup can go on once it has warned.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../integrations/db/client.js';
import { cleanDb, truncateAfterQuiescence } from './helpers.js';

const holders: Client[] = [];
/** Starts a backend that stays `active` (pg_sleep) until it is cancelled; resolves once the database sees it. */
async function holdBackendActive(seconds: number, tag: string): Promise<void> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  holders.push(c);
  void c.query(`SELECT pg_sleep(${seconds}) /* ${tag} */`).catch(() => undefined);
  for (let i = 0; i < 200; i++) {
    const { rowCount } = await db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query LIKE '%${tag}%' AND query NOT LIKE '%pg_stat_activity%'`,
    ).then((r) => ({ rowCount: r.length }));
    if (rowCount > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`holder ${tag} never became active`);
}
async function releaseHolders(): Promise<void> {
  await db.$executeRawUnsafe(
    `SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%/* hold6926-%' AND pid <> pg_backend_pid()`,
  );
  await Promise.all(holders.splice(0).map((c) => c.end().catch(() => undefined)));
}

describe('#6926 truncateAfterQuiescence names a busy backend inside the hook budget', () => {
  afterEach(releaseHolders);

  it('warns, naming the busy query, within 7 s (the hook budget is 10 s)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await holdBackendActive(60, 'hold6926-unit');
      const t0 = Date.now();
      let warnedAt: number | null = null;
      warn.mockImplementation((...args: unknown[]) => {
        if (warnedAt === null && String(args[0]).includes('still busy')) warnedAt = Date.now() - t0;
      });
      await truncateAfterQuiescence('SELECT 1');
      expect(warnedAt, 'the still-busy warning was emitted').not.toBeNull();
      expect(warnedAt!).toBeLessThan(7_000);
      const line = String(warn.mock.calls.find((c) => String(c[0]).includes('still busy'))![0]);
      expect(line).toContain('hold6926-unit');
    } finally {
      warn.mockRestore();
    }
  }, 30_000);
});

describe('#6926 a beforeEach(cleanDb) with the default hook budget reports the holder instead of timing out silently', () => {
  const warnings: string[] = [];
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    await cleanDb(db);
  });
  afterAll(async () => {
    warn?.mockRestore();
    await releaseHolders();
  });

  it('leaves a busy backend behind, as an un-awaited query of a previous test would', async () => {
    warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(String(args[0])); });
    await holdBackendActive(60, 'hold6926-hook');
  });

  it('the next hook got through within its budget and its cleanDb named the holder', () => {
    expect(warnings.some((w) => w.includes('still busy') && w.includes('hold6926-hook'))).toBe(true);
  });
});
