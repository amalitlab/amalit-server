/**
 * #6697: a horizon refusal names who held it. Each test backend carries an `application_name` with the run pid, the
 * worker slot and the test file; the holder list adds when each backend started and last changed state and which
 * backends block it; the message names the failing run's own database, session and run id. The horizon was
 * instance-wide then (this database's since #8569); these tests use only transactions they open themselves and assert only what those guarantee.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { db } from '../integrations/db/client.js';
import { testApplicationName } from './dbWorkers.js';
import { settleTeamEventHorizon } from './teamEventHorizon.js';

const opened: Client[] = [];
async function session(applicationName: string): Promise<Client> {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('application_name', applicationName);
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  opened.push(client);
  return client;
}
afterEach(async () => {
  for (const client of opened.splice(0)) {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
});

async function waitUntilBlocked(probe: Client, applicationName: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { rowCount } = await probe.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`, [applicationName]);
    if (rowCount) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`${applicationName} never blocked`);
}

async function refusal(): Promise<string> {
  return settleTeamEventHorizon(db, { budgetMs: 0 }).then(() => '', (e: Error) => e.message);
}
/** The JSON array after `holders: ` (the capture ends it with `; failing: `). */
function holdersOf(message: string): Array<Record<string, unknown>> {
  const body = message.split('; holders: ')[1]?.split('; failing: ')[0] ?? '';
  return JSON.parse(body);
}

describe('#6697 testApplicationName', () => {
  it('leads with the run and the slot, keeps the file name when the path is cut, and fits 63 bytes', () => {
    expect(testApplicationName('212789', 2, '/srv/x/src/modules/team/lib/lateStop3255.test.ts'))
      .toBe('t212789 w2 src/modules/team/lib/lateStop3255.test.ts');
    const long = testApplicationName('3795838', 12, '/srv/x/src/modules/platform/api/graphql/schema/resolvers.agentTeamEventHandle4153.test.ts');
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long.startsWith('t3795838 w12 ..')).toBe(true);
    expect(long.endsWith('resolvers.agentTeamEventHandle4153.test.ts')).toBe(true);
    expect(testApplicationName('1', 1, undefined)).toBe('t1 w1');
  });
});

describe('#6697 horizon capture, real database', () => {
  it("this file's backends carry the run, the slot and this file in application_name", async () => {
    const [{ name }] = await db.$queryRaw<Array<{ name: string }>>`SELECT current_setting('application_name') AS name`;
    expect(name).toMatch(new RegExp(`^t${process.env.AMALIT_TEST_RUN_ID} w\\d+ .*teamEventHorizonCapture6697\\.test\\.ts$`));
  });

  it('names the holder: application_name, backend_start, xact_start, state_change and who blocks it', async () => {
    const holder = await session('holder-6697');
    await holder.query('BEGIN');
    await holder.query('SELECT pg_current_xact_id()');
    const message = await refusal();
    const row = holdersOf(message).find(r => r.application_name === 'holder-6697');
    expect(row).toBeDefined();
    for (const key of ['backend_start', 'xact_start', 'state_change']) expect(typeof row![key], key).toBe('string');
    expect(row!.blocked_by).toEqual([]);
    expect(row!.state).toBe('idle in transaction');
  });

  it('names the backend a waiter is blocked by, and lists that blocker beside it', async () => {
    // The holder takes no xid: only the blocker branch lists it (a mutant without that branch must fail this test).
    const holder = await session('lock-holder-6697');
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(66970001)');
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const waiter = await session('lock-waiter-6697');
    await waiter.query('BEGIN');
    await waiter.query('SELECT pg_current_xact_id()');
    const waiting = waiter.query('SELECT pg_advisory_xact_lock(66970001)').catch(() => undefined);
    try {
      for (let i = 0; i < 100; i++) {
        const { rowCount } = await holder.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = 'lock-waiter-6697' AND wait_event_type = 'Lock'`);
        if (rowCount) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const rows = holdersOf(await refusal());
      const waiterRow = rows.find(r => r.application_name === 'lock-waiter-6697');
      expect(waiterRow?.blocked_by).toEqual([holderPid]);
      expect(waiterRow?.wait_event_type).toBe('Lock');
      expect(rows.some(r => r.pid === holderPid && r.application_name === 'lock-holder-6697')).toBe(true);
    } finally {
      await holder.query('ROLLBACK');
      await waiting;
    }
  }, 30_000);

  it('lists an idle session-level lock holder (no transaction) that blocks a waiter', async () => {
    const holder = await session('idle-lock-holder-6697');
    await holder.query('SELECT pg_advisory_lock(66970002)');
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const waiter = await session('idle-lock-waiter-6697');
    await waiter.query('BEGIN');
    await waiter.query('SELECT pg_current_xact_id()');
    const waiting = waiter.query('SELECT pg_advisory_xact_lock(66970002)').catch(() => undefined);
    try {
      await waitUntilBlocked(holder, 'idle-lock-waiter-6697');
      const rows = holdersOf(await refusal());
      const row = rows.find(r => r.pid === holderPid);
      expect(row?.application_name).toBe('idle-lock-holder-6697');
      expect(row?.xact_start).toBeNull();
    } finally {
      await holder.query('SELECT pg_advisory_unlock(66970002)');
      await waiting;
    }
  }, 30_000);

  it('keeps a blocker in the list behind more than ten older holders', async () => {
    for (let i = 0; i < 11; i++) {
      const older = await session(`older-holder-6697-${i}`);
      await older.query('BEGIN');
      await older.query('SELECT pg_current_xact_id()');
    }
    const holder = await session('late-lock-holder-6697');
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(66970003)');
    const waiter = await session('late-lock-waiter-6697');
    await waiter.query('BEGIN');
    await waiter.query('SELECT pg_current_xact_id()');
    const waiting = waiter.query('SELECT pg_advisory_xact_lock(66970003)').catch(() => undefined);
    try {
      await waitUntilBlocked(holder, 'late-lock-waiter-6697');
      const rows = holdersOf(await refusal());
      expect(rows.length).toBeLessThanOrEqual(10);
      expect(rows.some(r => r.application_name === 'late-lock-holder-6697')).toBe(true);
    } finally {
      await holder.query('ROLLBACK');
      await waiting;
    }
  }, 30_000);

  it("closes the message with the failing run's id and the failing session's database, pid and application_name", async () => {
    const holder = await session('holder-6697-failing');
    await holder.query('BEGIN');
    await holder.query('SELECT pg_current_xact_id()');
    const message = await refusal();
    expect(message).toMatch(/^team event horizon: an older transaction stayed open for 0 seconds; holders: .*; failing: \{/s);
    const failing = JSON.parse(message.split('; failing: ')[1]);
    const [{ database, pid, name }] = await db.$queryRaw<Array<{ database: string; pid: number; name: string }>>`
      SELECT current_database() AS database, pg_backend_pid() AS pid, current_setting('application_name') AS name`;
    expect(failing.run).toBe(process.env.AMALIT_TEST_RUN_ID);
    expect(failing.database).toBe(database);
    expect(failing.application_name).toBe(name);
    expect(typeof failing.pid).toBe('number');
    expect(pid).toBeGreaterThan(0);
  });
});
