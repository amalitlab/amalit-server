/**
 * #6484 (follow-ups of the #6471 review; cor:acl:140:03, the use-recording door): the library half. The lock of another App's grant
 * (item 3), a RECORDED_ONLY action and the revoke-versus-record race (item 6), and the characters `detail` admits (items 7, 8, 11).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { DB_NOW, TEST_ACTION, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from './grantFixtures3668.js';
import { PLATFORM_ACTIONS, upsertPlatformActions, type ActionDefinition } from './actions.js';
import { readGrantForUpdate } from './live.js';
import { endGrant } from './manage.js';
import { GrantUseRefusal, isValidUseDetail, recordGrantUse } from './recordUse.js';

let w: World;
beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); w = await seedWorld(); await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } }); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

const TERMS = { target: 'logs', 'query-shape': 'counts' };
const grant = (over: Parameters<typeof insertGrantUnguarded>[1] = {}) => insertGrantUnguarded(w, {
  user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS, max_uses: 1,
  activated_at: raw(`${DB_NOW} - interval '1 minute'`), starts_at: raw(`${DB_NOW} - interval '1 minute'`), expires_at: raw(`${DB_NOW} + interval '1 hour'`), ...over,
});
const record = (tx: Prisma.TransactionClient, grantId: string, values: Record<string, string> = TERMS, detail = 'counting log lines') =>
  recordGrantUse(tx, { reader: { appId: w.appId, workerId: w.workerId }, grantId, values, detail, sessionId: w.sessionId });
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'RECORDED'; } catch (e) { if (e instanceof GrantUseRefusal) return e.code; throw e; }
};
const row = async (id: string) => (await db.$queryRaw<Array<{ use_count: number; revoked_at: Date | null }>>`SELECT use_count, revoked_at FROM grants WHERE id = ${id}`)[0];
const events = async (id: string) => (await db.$queryRaw<Array<{ action: string }>>`SELECT action FROM grant_events WHERE grant_id = ${id} ORDER BY at`).map((e) => e.action);

describe('another App\'s grant row is never locked (item 3)', () => {
  /** `fn` while a second connection holds the grant row FOR UPDATE; a wait on that lock fails after a second instead of hanging. */
  async function whileRowIsHeld<T>(id: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      expect((await holder.query('SELECT id FROM grants WHERE id = $1 FOR UPDATE', [id])).rowCount).toBe(1);
      return await db.$transaction(async (tx) => { await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '1s'`); return fn(tx); });
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
  }

  it('the door answers GRANT_NOT_FOUND for a foreign grant id without waiting for, or taking, its row lock', async () => {
    const foreign = await grant({ app_id: w.app2Id, worker_id: null, user_id: w.userId });
    expect(await codeOf(whileRowIsHeld(foreign, (tx) => record(tx, foreign)))).toBe('GRANT_NOT_FOUND');
  });

  it('control: the caller\'s own App\'s grant IS locked, so the same held row makes the door wait', async () => {
    const mine = await grant();
    await expect(whileRowIsHeld(mine, (tx) => record(tx, mine))).rejects.toThrow(/lock timeout/);
    expect(await row(mine)).toMatchObject({ use_count: 0 });
  });

  it('the shared reader matches the App only when it is given one: the other doors keep their answer', async () => {
    const id = await grant();
    const read = (appId?: string) => db.$transaction((tx) => readGrantForUpdate(tx, id, appId));
    expect(await read()).toMatchObject({ live: true, row: { id, appId: w.appId } });
    expect(await read(w.appId)).toMatchObject({ live: true, row: { id } });
    expect(await read(w.app2Id)).toBeNull();
  });
});

describe('a RECORDED_ONLY action is recordable through the door (item 6)', () => {
  // No shipped action has this level yet, so the registry carries a synthetic one for the length of the test.
  it('records the use, while the same action at the SERVER level is refused', async () => {
    const registry = PLATFORM_ACTIONS as ActionDefinition[];
    const synthetic = (enforcement: ActionDefinition['enforcement']): ActionDefinition =>
      ({ name: TEST_ACTION, source: 'PLATFORM', parameters: [], tool: null, enforcement, issuerRule: 'APP_MANAGER', summaryTemplate: 'test' });
    const g = await grant({ action: TEST_ACTION, action_values: {}, max_uses: null });
    for (const [level, answer] of [['SERVER', 'GRANT_NOT_RECORDABLE'], ['CREDENTIAL', 'GRANT_NOT_RECORDABLE'], ['RECORDED_ONLY', 'RECORDED']] as const) {
      registry.push(synthetic(level));
      try { expect(await codeOf(db.$transaction((tx) => record(tx, g, {}))), level).toBe(answer); } finally { registry.pop(); }
    }
    expect(await row(g)).toMatchObject({ use_count: 1 });
    expect(await events(g)).toEqual(['USE']);
  });
});

describe('a revocation and a use of the same one-use grant: the first to take the row wins (item 6)', () => {
  const revoke = (tx: Prisma.TransactionClient, id: string) =>
    endGrant(tx, id, { userId: w.userId, workerId: null, sessionId: null }, { kind: 'revoke', authorize: () => undefined });

  /** Runs `first` and keeps its transaction open until `second` is seen waiting on it, then commits: the order is the lock's, not the clock's. */
  async function inOrder<A, B>(first: (tx: Prisma.TransactionClient) => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    let commit!: () => void;
    const held = new Promise<void>((r) => { commit = r; });
    let holding!: (pid: number) => void;
    const pidP = new Promise<number>((r) => { holding = r; });
    const a = db.$transaction(async (tx) => {
      const out = await first(tx);
      holding((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await held;
      return out;
    }, { timeout: 30_000 });
    try {
      const pid = await Promise.race([pidP, a.then(() => { throw new Error('the first act ended before it held the row'); })]);
      const b = second();
      b.catch(() => undefined);
      let waited = false;
      for (let i = 0; i < 400 && !waited; i++) {
        await new Promise((r) => setTimeout(r, 25));
        const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
        waited = n > 0;
      }
      expect(waited, 'the second act waited on the first').toBe(true);
      commit();
      return [await a, await b];
    } finally {
      commit();
      await a.catch(() => undefined);
    }
  }

  it('revoked first: the waiting use reads GRANT_REVOKED and writes nothing', async () => {
    const g = await grant();
    const [revoked, used] = await inOrder((tx) => revoke(tx, g), () => codeOf(db.$transaction((tx) => record(tx, g))));
    expect([revoked.changed, used]).toEqual([true, 'GRANT_REVOKED']);
    expect(await row(g)).toMatchObject({ use_count: 0, revoked_at: expect.any(Date) });
    expect(await events(g)).toEqual(['REVOKE']);
  });

  it('used first: the waiting revocation finds the grant spent and leaves it as it ended', async () => {
    const g = await grant();
    const [, revoked] = await inOrder((tx) => record(tx, g), () => db.$transaction((tx) => revoke(tx, g)));
    expect(revoked.changed).toBe(false);
    expect(await row(g)).toEqual({ use_count: 1, revoked_at: null });
    expect(await events(g)).toEqual(['USE']);
  });
});

describe('the characters a detail may hold (items 7, 8, 11)', () => {
  const cp = (n: number) => `U+${n.toString(16).toUpperCase().padStart(4, '0')}`;
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  it('admits the zero-width joiner and non-joiner inside text, and tab and line breaks', () => {
    for (const ok of ['done \u{1F468}\u200d\u{1F4BB}', 'می\u200cخواهم', 'a\tb\r\nc', '\u{1F600}'.repeat(500)]) {
      expect(isValidUseDetail(ok), JSON.stringify(ok)).toBe(true);
    }
  });

  it('refuses every control, invisible and direction-changing character the rule names', () => {
    const refused = [
      ...range(0x00, 0x08), 0x0b, 0x0c, ...range(0x0e, 0x1f), ...range(0x7f, 0x9f), 0x061c, 0x200b, 0x200e, 0x200f,
      0x2028, 0x2029, ...range(0x202a, 0x202e), 0x2060, ...range(0x2066, 0x2069), 0xfeff, ...range(0xe0000, 0xe007f),
    ];
    expect(refused.filter((n) => isValidUseDetail(`a${String.fromCodePoint(n)}b`)).map(cp)).toEqual([]);
  });

  it('admits the neighbours of every refused range, so the class is no wider than the rule', () => {
    const admitted = [0x09, 0x0a, 0x0d, 0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200a, 0x200c, 0x200d, 0x2010, 0x2027, 0x202f, 0x205f, 0x2065, 0x206a, 0xfefe, 0xff00, 0xe0080];
    expect(admitted.filter((n) => !isValidUseDetail(`a${String.fromCodePoint(n)}b`)).map(cp)).toEqual([]);
  });

  it('a detail of nothing but joiners and spaces is empty', () => {
    for (const blank of ['\u200d', '\u200c\u200d', ' \u200d ']) expect(isValidUseDetail(blank), JSON.stringify(blank)).toBe(false);
  });

  it('the refusal names what it refuses, and says that tab and line breaks are allowed', () => {
    const { message } = new GrantUseRefusal('BAD_USER_INPUT');
    expect(message).toContain('no control, invisible or direction-changing character');
    expect(message).toContain('tab and line breaks are allowed');
  });
});
