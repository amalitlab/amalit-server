/**
 * amalit-server#9970, slice 3: the two CHECKs on `sign_in_removal_events` that say who wrote a row and how long the notice runs
 * (chk_sign_in_removal_event_actor, chk_sign_in_removal_event_notice_gap), the door that writes both dates from one timestamp, and
 * the migration that refuses on data with SQLSTATE HDPRF. Each row inserts a violating row by hand and the database refuses it.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { requestSignInRemoval } from './signInRemoval.js';

const MIGRATION = new URL('../../../../../prisma/migrations/20270102120000_sign_in_removal_checks_9970/migration.sql', import.meta.url);
const INVARIANTS = new URL('../../../../../prisma/sign-in-removal-invariants.sql', import.meta.url);

let admin: string;
let sue: string;
let tom: string;
const mkUser = async (handle: string, over: Record<string, unknown> = {}) =>
  (await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], googleId: `g-${handle}`, appleId: `a-${handle}`, ...over } })).id;

/** A `requested` row by hand. `gap` is the text of the interval between occurred_at and effective_at. */
const requested = (over: { account?: string; actor?: string; gap?: string; requestId?: string } = {}) => db.$executeRaw`
  INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
  VALUES (${generateId()}, ${over.requestId ?? generateId()}, 'requested', ${over.account ?? sue}, 'apple', ${over.actor ?? admin}, 'administrator', 'x',
    TIMESTAMP '2027-01-10 12:00:00' + ${over.gap ?? '7 days'}::interval, TIMESTAMP '2027-01-10 12:00:00')`;
/** A `stopped` row by hand for a request that is open already. */
const stopped = async (over: { actor: string; actorKind: string }) => {
  const requestId = generateId();
  await requested({ requestId });
  return db.$executeRaw`
    INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind)
    VALUES (${generateId()}, ${requestId}, 'stopped', ${sue}, 'apple', ${over.actor}, ${over.actorKind})`;
};

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
  admin = await mkUser('ada9970c', { roles: ['ADMIN'] });
  sue = await mkUser('sue9970c');
  tom = await mkUser('tom9970c');
}, 120000);

describe('#9970 slice 3: chk_sign_in_removal_event_actor', () => {
  const ACTOR = /chk_sign_in_removal_event_actor/;
  it('a requested row about the administrator\'s own account is refused; about someone else it is written', async () => {
    await expect(requested({ account: admin })).rejects.toThrow(ACTOR);
    await requested({ account: sue });
  });
  it('a stop by the account is `account`, a stop by someone else is `administrator`; the other pairings are refused', async () => {
    await expect(stopped({ actor: admin, actorKind: 'account' })).rejects.toThrow(ACTOR);
    await expect(stopped({ actor: sue, actorKind: 'administrator' })).rejects.toThrow(ACTOR);
    await stopped({ actor: sue, actorKind: 'account' });
    await stopped({ actor: admin, actorKind: 'administrator' });
    await stopped({ actor: tom, actorKind: 'administrator' }); // the check is about the pairing; whether the actor is an administrator is the door's judgement
  });
});

describe('#9970 slice 3: chk_sign_in_removal_event_notice_gap', () => {
  const GAP = /chk_sign_in_removal_event_notice_gap/;
  it.each([
    ['seven days', '7 days'],
    ['seven days less a millisecond (the previous release read the clock twice)', '7 days - 1 millisecond'],
    ['seven days less the second of slack', '7 days - 1 second'],
  ])('takes a gap of %s', async (_n, gap) => { await requested({ gap }); });
  it.each([
    ['one millisecond past the slack', '7 days - 1001 milliseconds'],
    ['six days and twenty-three hours', '6 days 23 hours'],
    ['no notice at all', '0 seconds'],
    ['a negative gap (the effective date before the request)', '-1 day'],
    ['seven days and a millisecond', '7 days 1 millisecond'],
    ['thirty days', '30 days'],
  ])('refuses a gap of %s', async (_n, gap) => { await expect(requested({ gap })).rejects.toThrow(GAP); });
});

describe('#9970 slice 3: the door writes both dates from one timestamp', () => {
  it('every request the door writes has exactly seven days between occurred_at and effective_at', async () => {
    const lib = (target: string) => requestSignInRemoval(db as unknown as PrismaClient, { actorUserId: admin, targetUserId: target, provider: 'apple', reason: 'Lost the phone; verified.' });
    const targets: string[] = [];
    for (let i = 0; i < 6; i++) targets.push(await mkUser(`t${i}x9970c`));
    await Promise.all(targets.map(lib));
    const rows = await db.$queryRaw<Array<{ exact: boolean }>>`
      SELECT (effective_at = occurred_at + interval '7 days') AS exact FROM sign_in_removal_events WHERE kind = 'requested'`;
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.exact)).toBe(true);
  });
});

describe('#9970 slice 3: the migration', () => {
  const sqlOf = () => readFileSync(MIGRATION, 'utf8');
  /** The migration is several statements: a raw `pg` connection on the test database (the per-worker URL) runs it as one script. */
  const withClient = async <T>(fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try { return await fn(c); } finally { await c.end(); }
  };
  it('carries the invariants file\'s two checks verbatim (one source)', () => {
    const inv = readFileSync(INVARIANTS, 'utf8');
    const block = inv.slice(inv.indexOf('-- amalit-server#9970 slice 3'), inv.indexOf('-- One `requested` row and at most one terminal row per request'));
    expect(block).toContain('chk_sign_in_removal_event_actor');
    expect(block).toContain('chk_sign_in_removal_event_notice_gap');
    expect(sqlOf()).toContain(block);
  });
  it.each([
    ['an administrator\'s request about their own account', () => admin, '7 days'],
    ['a notice of three days', () => sue, '3 days'],
  ])('refuses on %s, with SQLSTATE HDPRF, and writes nothing', async (_n, account, gap) => {
    const code = await withClient(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('ALTER TABLE sign_in_removal_events DROP CONSTRAINT chk_sign_in_removal_event_actor, DROP CONSTRAINT chk_sign_in_removal_event_notice_gap');
        await c.query(
          `INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
           VALUES ($1, $2, 'requested', $3, 'apple', $4, 'administrator', 'x', TIMESTAMP '2027-01-10 12:00:00' + $5::interval, TIMESTAMP '2027-01-10 12:00:00')`,
          [generateId(), generateId(), account(), admin, gap]);
        await c.query(sqlOf());
        return 'NO_ERROR';
      } catch (e) { return (e as { code?: string }).code ?? String(e); } finally { await c.query('ROLLBACK'); }
    });
    expect(code).toBe('HDPRF');
    expect(await db.$queryRaw`SELECT 1 FROM sign_in_removal_events`).toHaveLength(0);
    const names = await db.$queryRaw<Array<{ conname: string }>>`SELECT conname FROM pg_constraint WHERE conrelid = 'sign_in_removal_events'::regclass`;
    expect(names.map((n) => n.conname)).toEqual(expect.arrayContaining(['chk_sign_in_removal_event_actor', 'chk_sign_in_removal_event_notice_gap']));
  });
  it('runs cleanly over a table of good rows, and again (idempotent)', async () => {
    await requested();
    await withClient(async (c) => { await c.query(sqlOf()); await c.query(sqlOf()); });
    expect(await db.$queryRaw`SELECT 1 FROM sign_in_removal_events`).toHaveLength(1);
  });
});
