/**
 * #6405 (grants slice 1; cor:acl:140:03, the use-recording door; cor:acl:140:02, `prod.read`): the library door and the shared cover
 * check for the two closed-set types. One pin per answer of the door, each also pinning that a refusal writes nothing, plus the
 * one-use race on two connections and the two spellings of the cover rule (in memory and SQL) against each other.
 */
import { beforeEach, afterAll, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../../test/grantFixtures3668.js';
import { PLATFORM_ACTIONS, PROD_QUERY_SHAPES, PROD_TARGETS, upsertPlatformActions } from './actions.js';
import { coverableAction, findCoveringGrants, valueCovers } from './cover.js';
import { renderGrantSummary } from './summary.js';
import { GrantUseRefusal, recordGrantUse, type GrantUseCode } from './recordUse.js';

let w: World;
beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); w = await seedWorld(); await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } }); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

const TERMS = { target: 'logs', 'query-shape': 'counts' };
const STAMP = new Date(Date.now() - 10_000);
const past = (i: string) => raw(`${DB_NOW} - interval '${i}'`);
const ahead = (i: string) => raw(`${DB_NOW} + interval '${i}'`);
/** An ACTIVE `prod.read` grant held by the seeded worker: one use unless overridden. */
const grant = (over: Parameters<typeof insertGrantUnguarded>[1] = {}) => insertGrantUnguarded(w, {
  user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS,
  activated_at: past('1 minute'), starts_at: past('1 minute'), expires_at: ahead('1 hour'), max_uses: 1, ...over,
});
const use = (grantId: string, over: { values?: Record<string, string>; detail?: string; workerId?: string; sessionId?: string | null } = {}) =>
  db.$transaction((tx) => recordGrantUse(tx, {
    reader: { appId: w.appId, workerId: over.workerId ?? w.workerId }, grantId, values: over.values ?? TERMS,
    detail: over.detail ?? 'counting the log lines of the last deploy', sessionId: over.sessionId === undefined ? w.sessionId : over.sessionId,
  }));
const refusedWith = async (p: Promise<unknown>): Promise<GrantUseCode> => {
  try { await p; } catch (e) { if (e instanceof GrantUseRefusal) return e.code; throw e; }
  throw new Error('expected a refusal');
};
const state = async (id: string) => ({
  count: (await db.$queryRaw<Array<{ use_count: number }>>`SELECT use_count FROM grants WHERE id = ${id}`)[0].use_count,
  events: await db.$queryRaw<Array<{ worker_id: string | null; session_id: string | null; detail: string | null }>>`SELECT worker_id, session_id, detail FROM grant_events WHERE grant_id = ${id} AND action = 'USE'`,
});
const NOTHING = { count: 0, events: [] };

describe('prod.read is registered as the issue states it', () => {
  it('HARNESS_INSTRUCTION, APP_MANAGER, WORKER_OR_ROLE_AGENT, two closed parameters, no list, no count and no lifetime of its own', () => {
    const a = PLATFORM_ACTIONS.find((x) => x.name === 'prod.read')!;
    expect(a).toMatchObject({ enforcement: 'HARNESS_INSTRUCTION', issuerRule: 'APP_MANAGER', reach: 'WORKER_OR_ROLE_AGENT', tool: null, summaryTemplate: 'Read {target} of production, only: {query-shape}' });
    expect(a.parameters).toEqual([{ name: 'target', type: 'prod-target', refusesWildcard: true }, { name: 'query-shape', type: 'prod-query-shape', refusesWildcard: true }]);
    expect(a.listParameters).toBeUndefined();
    expect(a.maxUses).toBeUndefined();
    expect(a.lifetimeSeconds).toBeUndefined();
    expect([...PROD_TARGETS]).toEqual(['database', 'logs', 'host', 'config']);
    expect([...PROD_QUERY_SHAPES]).toEqual(['counts', 'census', 'catalog', 'logs', 'config', 'host-metrics']);
  });
});

describe('the door records a covered use', () => {
  it('writes one USE event naming the caller, the session and the detail, spends the one use, and then reads spent', async () => {
    const g = await grant();
    const r = await use(g);
    expect(r).toMatchObject({ grantId: g, uses: 1, usesRemaining: 0 });
    expect(await state(g)).toEqual({ count: 1, events: [{ worker_id: w.workerId, session_id: w.sessionId, detail: 'counting the log lines of the last deploy' }] });
    expect(await refusedWith(use(g))).toBe('GRANT_SPENT');
    expect((await state(g)).count).toBe(1);
  });

  it('a standing grant (no count) records every time and reports no remaining count', async () => {
    const g = await grant({ max_uses: null });
    expect(await use(g)).toMatchObject({ uses: 1, usesRemaining: null });
    expect(await use(g)).toMatchObject({ uses: 2, usesRemaining: null });
    expect((await state(g)).events).toHaveLength(2);
  });

  it('a grant of three reports what is left', async () => {
    const g = await grant({ max_uses: 3 });
    expect(await use(g)).toMatchObject({ uses: 1, usesRemaining: 2 });
  });

  it('a role agent\'s grant reaches its live workers, and no other agent\'s worker', async () => {
    const g = await grant({ worker_id: null, agent_id: w.agentId, max_uses: null });
    const mate = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'mate', slug: 'mate' } });
    expect(await use(g, { workerId: mate.id })).toMatchObject({ uses: 1 });
    const other = await db.agent.create({ data: { organizationId: w.orgId, name: 'other', urn: `other.${w.orgId}` } });
    await db.appAgent.create({ data: { appId: w.appId, agentId: other.id } });
    const stranger = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: other.id, name: 'stranger', slug: 'stranger' } });
    expect(await refusedWith(use(g, { workerId: stranger.id }))).toBe('GRANT_NOT_FOUND');
    expect((await state(g)).count).toBe(1);
  });
});

describe('the door refuses, and a refusal writes nothing', () => {
  const cases: Array<[GrantUseCode, string, Parameters<typeof insertGrantUnguarded>[1]]> = [
    ['GRANT_SPENT', 'spent', { use_count: 1 }],
    ['GRANT_EXPIRED', 'expired', { starts_at: past('2 hours'), expires_at: past('1 hour') }],
    ['GRANT_REVOKED', 'revoked', { revoked_at: past('10 seconds'), revoked_by: 'someone' }],
    ['GRANT_WITHDRAWN', 'withdrawn', { revoked_at: STAMP, revoked_by: 'someone', withdrawn_at: STAMP, activated_at: null }],
    ['GRANT_HOLDER_GONE', 'holder gone', { holder_departed_at: past('10 seconds'), holder_departure_reason: 'WORKER_RETIRED' }],
    ['GRANT_SECRET_DELETED', 'secret deleted (#8528)', { secret_deleted_at: past('10 seconds') }],
    ['GRANT_PENDING', 'pending (never signed)', { activated_at: null }],
    ['GRANT_NOT_STARTED', 'signed but before its start', { starts_at: ahead('1 hour'), expires_at: ahead('2 hours') }],
  ];
  for (const [code, label, over] of cases) {
    it(`${code}: a grant that is ${label}`, async () => {
      const g = await grant(over);
      const before = await state(g);
      expect(await refusedWith(use(g))).toBe(code);
      expect(await state(g)).toEqual({ ...before, events: [] });
    });
  }

  it('GRANT_NOT_RECORDABLE: a SERVER-enforced grant is spent only by its own door', async () => {
    const g = await grant({ action: 'worker.session.restart', action_values: { worker: w.workerId }, max_uses: null });
    expect(await refusedWith(use(g, { values: { worker: w.workerId } }))).toBe('GRANT_NOT_RECORDABLE');
    expect(await state(g)).toEqual(NOTHING);
  });

  it('GRANT_NOT_COVERING: a value outside the signed terms (target=logs does not cover target=database), judged with the use', async () => {
    const g = await grant();
    for (const values of [
      { target: 'database', 'query-shape': 'counts' }, { target: 'logs', 'query-shape': 'census' }, { target: '*', 'query-shape': 'counts' },
      { target: 'logs', 'query-shape': '*' }, { target: 'logs', 'query-shape': 'anything-else' }, { target: 'LOGS', 'query-shape': 'counts' },
    ]) {
      expect(await refusedWith(use(g, { values })), JSON.stringify(values)).toBe('GRANT_NOT_COVERING');
    }
    expect(await state(g)).toEqual(NOTHING);
  });

  it('the order (#6471, Peter and Vera): a state refusal comes before the parameter names; a live grant is judged on its names; an unreachable grant is not found whatever the names', async () => {
    const wrongNames = { target: 'logs' };
    for (const [code, , over] of cases) {
      const g = await grant(over);
      expect(await refusedWith(use(g, { values: wrongNames })), `${code} with a missing name`).toBe(code);
    }
    const live = await grant();
    expect(await refusedWith(use(live, { values: wrongNames }))).toBe('BAD_USER_INPUT');
    const other = await db.agent.create({ data: { organizationId: w.orgId, name: 'other-order', urn: `other-order.${w.orgId}` } });
    await db.appAgent.create({ data: { appId: w.appId, agentId: other.id } });
    const stranger = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: other.id, name: 'stranger-order', slug: 'stranger-order' } });
    const strangerGrant = await grant({ activated_at: null });
    expect(await refusedWith(use(strangerGrant, { values: wrongNames, workerId: stranger.id }))).toBe('GRANT_NOT_FOUND');
  });

  it('BAD_USER_INPUT: values that do not name exactly the action\'s parameters, and a detail that is empty, too long or has a control character', async () => {
    const g = await grant();
    const malformed: Array<Record<string, string>> = [{ target: 'logs' }, { ...TERMS, extra: 'x' }, {}, { target: 'logs', 'query-shape': 'counts', 'query-shape2': 'counts' }];
    for (const values of malformed) {
      expect(await refusedWith(use(g, { values })), JSON.stringify(values)).toBe('BAD_USER_INPUT');
    }
    for (const detail of ['', '   ', 'x'.repeat(501), 'a\u0000b', 'lone \ud800 surrogate', 'c1\u0085control', 'zero\u200bwidth', 'bidi\u202eflip', '\ufeffbom']) {
      expect(await refusedWith(use(g, { detail })), JSON.stringify(detail)).toBe('BAD_USER_INPUT');
    }
    expect(await use(g, { detail: 'é'.repeat(500) })).toMatchObject({ uses: 1 });
  });

  it('GRANT_NOT_FOUND, one answer: unknown, another App\'s, a person\'s, another worker\'s, a deleted App\'s; the same text as a missing grant', async () => {
    const missing = await use('no-such-grant').catch((e: GrantUseRefusal) => e);
    const personal = await grant({ worker_id: null, user_id: w.userId });
    const other = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'o', slug: 'o' } });
    const theirs = await grant({ worker_id: other.id });
    const elsewhere = await grant({ app_id: w.app2Id, worker_id: null, user_id: w.userId });
    for (const id of [personal, theirs, elsewhere]) {
      const e = await use(id).catch((x: GrantUseRefusal) => x);
      expect(e).toBeInstanceOf(GrantUseRefusal);
      expect((e as GrantUseRefusal).code).toBe('GRANT_NOT_FOUND');
      expect((e as GrantUseRefusal).message).toBe((missing as GrantUseRefusal).message);
      expect(await state(id)).toEqual(NOTHING);
    }
    const mine = await grant();
    await db.app.update({ where: { id: w.appId }, data: { deletedAt: new Date() } });
    expect(await refusedWith(use(mine))).toBe('GRANT_NOT_FOUND');
  });

  it('a stranger is told nothing of a grant\'s state: every state of another worker\'s grant, and an action that reaches no worker, answer GRANT_NOT_FOUND', async () => {
    const other = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'o2', slug: 'o2' } });
    const theirs = [
      await grant({ worker_id: other.id, use_count: 1 }), await grant({ worker_id: other.id, starts_at: past('2 hours'), expires_at: past('1 hour') }),
      await grant({ worker_id: other.id, holder_departed_at: past('10 seconds'), holder_departure_reason: 'WORKER_RETIRED' }),
      await grant({ worker_id: other.id, activated_at: null }), await grant({ worker_id: other.id, revoked_at: STAMP, revoked_by: 'someone' }),
      await grant({ worker_id: other.id, action: 'worker.session.restart', action_values: { worker: w.workerId } }),
    ];
    for (const id of theirs) expect(await refusedWith(use(id)), id).toBe('GRANT_NOT_FOUND');
    // An action whose reach is NO_WORKER (secret.use) names no worker, even one holding the row: not found, never "not recordable".
    const noWorker = await grant({ action: 'secret.use', action_values: { secret: 'x' } });
    expect(await refusedWith(use(noWorker))).toBe('GRANT_NOT_FOUND');
    for (const id of [...theirs, noWorker]) expect(await state(id)).toEqual({ count: expect.any(Number), events: [] });
  });

  it('a grant that names the caller only through an agent that is no longer installed reaches nothing: not found, nothing written', async () => {
    const g = await grant({ worker_id: null, agent_id: w.agentId, max_uses: null });
    await db.appAgent.deleteMany({ where: { appId: w.appId, agentId: w.agentId } });
    expect(await refusedWith(use(g))).toBe('GRANT_NOT_FOUND');
    expect(await state(g)).toEqual(NOTHING);
  });
});

describe('two racing calls on a one-use grant record once', () => {
  it('one succeeds and the other reads spent, however many race', async () => {
    const g = await grant();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => use(g)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const codes = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as GrantUseRefusal).code);
    expect(codes).toEqual(Array(5).fill('GRANT_SPENT'));
    expect(await state(g)).toMatchObject({ count: 1 });
    expect((await state(g)).events).toHaveLength(1);
  });
});

describe('the cover check for the closed-set types: two spellings of one rule', () => {
  it('valueCovers and coverSql agree on every target and shape, and on values outside the sets', async () => {
    const action = coverableAction('prod.read');
    const values = [...PROD_TARGETS, '*', '', 'nope', 'LOGS'];
    const shapes = [...PROD_QUERY_SHAPES, '*', '', 'nope'];
    for (const [t, s] of [['logs', 'counts'], ['database', 'host-metrics']] as const) {
      const g = await grant({ action_values: { target: t, 'query-shape': s }, max_uses: null });
      for (const vt of values) for (const vs of shapes) {
        const inMemory = valueCovers(action, 'target', t, vt) && valueCovers(action, 'query-shape', s, vs);
        const rows = await db.$transaction((tx) => findCoveringGrants(tx, { appId: w.appId, action, workerId: w.workerId, values: { target: vt, 'query-shape': vs }, order: 'ACTIVATED' }));
        expect(rows.some((r) => r.id === g), `${t}/${s} vs ${vt}/${vs}`).toBe(inMemory);
      }
    }
  }, 120_000);

  it('a stored value outside a closed set (the wildcard, an unlisted token) covers NOTHING, even an act that names the same string', async () => {
    const action = coverableAction('prod.read');
    for (const stored of ['*', 'production', '']) {
      expect(valueCovers(action, 'target', stored, stored), `memory ${JSON.stringify(stored)}`).toBe(false);
      const g = await grant({ action_values: { target: stored, 'query-shape': 'counts' }, max_uses: null });
      const rows = await db.$transaction((tx) => findCoveringGrants(tx, { appId: w.appId, action, workerId: w.workerId, values: { target: stored, 'query-shape': 'counts' }, order: 'ACTIVATED' }));
      expect(rows.some((r) => r.id === g), `sql ${JSON.stringify(stored)}`).toBe(false);
    }
  });
});

describe('the signing page can write a prod.read grant (#6471 second F1)', () => {
  const action = PLATFORM_ACTIONS.find((a) => a.name === 'prod.read')!;
  const render = (values: Record<string, unknown>) => renderGrantSummary({ action, app: { urn: 'hrn:app:x.test:a' }, values, refs: {} } as never);
  it('writes every target and shape as its own token', () => {
    for (const target of PROD_TARGETS) for (const shape of PROD_QUERY_SHAPES) {
      expect(render({ target, 'query-shape': shape })).toBe(`Read ${target} of production, only: ${shape}`);
    }
  });
  it('refuses a wildcard, a list, an empty value, a missing one and any string outside the set, so nothing unsignable is shown as signable', () => {
    for (const bad of ['*', ['logs'], '', undefined, 'production', 'LOGS', { a: 1 }, 7]) {
      expect(() => render({ target: bad, 'query-shape': 'counts' }), JSON.stringify(bad)).toThrow();
      expect(() => render({ target: 'logs', 'query-shape': bad }), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('another App\'s role-agent grant is not found (#6471 second F2)', () => {
  it('answers GRANT_NOT_FOUND, not its state, for a grant of the same agent in another App', async () => {
    await db.appAgent.create({ data: { appId: w.app2Id, agentId: w.agentId } });
    const g = await grant({ app_id: w.app2Id, worker_id: null, agent_id: w.agentId, use_count: 1 });
    expect(await refusedWith(use(g))).toBe('GRANT_NOT_FOUND');
  });
});

describe('the holder match is pinned in both arms (#6471 security F1)', () => {
  it('a grant held by another agent in the same App, and a role-agent grant of another App, answer GRANT_NOT_FOUND in a disclosing state', async () => {
    const other = await db.agent.create({ data: { organizationId: w.orgId, name: 'holder-other', urn: `holder-other.${w.orgId}` } });
    await db.appAgent.create({ data: { appId: w.appId, agentId: other.id } });
    const sameAppOtherAgent = await grant({ worker_id: null, agent_id: other.id, use_count: 1 });
    expect(await refusedWith(use(sameAppOtherAgent))).toBe('GRANT_NOT_FOUND');
    await db.appAgent.create({ data: { appId: w.app2Id, agentId: w.agentId } });
    const otherAppSameAgent = await grant({ app_id: w.app2Id, worker_id: null, agent_id: w.agentId, expires_at: past('1 hour'), starts_at: past('2 hours') });
    expect(await refusedWith(use(otherAppSameAgent))).toBe('GRANT_NOT_FOUND');
  });
});
