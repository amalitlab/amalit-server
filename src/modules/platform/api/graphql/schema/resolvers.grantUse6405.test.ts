/**
 * #6405 (grants slice 1; cor:acl:140:03 the use-recording door, cor:acl:140:02 `prod.read`): `recordGrantUse` and the admission of
 * `prod.read` terms, over real GraphQL POSTs. The caller gate (a worker session in its own App, one concealing answer for everyone
 * else), the shape judged first, the values judged with the use, the concurrent one-use race and the admission of the closed sets.
 * The judging matrix (every state, reach, no write on a refusal) is src/modules/platform/lib/grants/recordUse6405.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../../../auth/middleware/auth.js';
import { requireActionIssuer } from '../../../lib/grants/issuers.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { APP_SLUG, DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let http: Server;
let base: string;
beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

let w: World;
/** manager: org ADMIN (user2). member: contributor (user1, drives the worker whose role agent is w.agentId). */
let managerId: string; let memberId: string; let outsiderId: string;
let managerKey: string; let memberKey: string; let outsiderKey: string;
let workerSession: string;

async function keyFor(userId: string): Promise<string> {
  const k = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(k), keyPreview: k.slice(-4) } });
  return k;
}
async function post(key: string, session: string | null, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(session ? { 'x-hadron-session': session } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}
const code = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;
const grantRows = async () => db.$queryRawUnsafe<any[]>('SELECT * FROM grants ORDER BY created_at');


const RECORD = 'mutation($g:ID!,$v:JSON!,$d:String!){recordGrantUse(grantRef:$g,values:$v,detail:$d){grantId uses usesRemaining expiresAt}}';
const CREATE = 'mutation($i:CreateGrantInput!){createGrant(input:$i){id action state allows}}';
const TERMS = { target: 'logs', 'query-shape': 'counts' };
const DETAIL = 'counting log lines after the 16:20 deploy';
const past = (i: string) => raw(`${DB_NOW} - interval '${i}'`);
const ahead = (i: string) => raw(`${DB_NOW} + interval '${i}'`);
/** An ACTIVE one-use `prod.read` grant held by the seeded worker. */
const active = (over: Record<string, any> = {}) => insertGrantUnguarded(w, {
  user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS,
  activated_at: past('1 minute'), starts_at: past('1 minute'), expires_at: ahead('1 hour'), max_uses: 1, ...over,
});
const useEvents = (id: string) => db.$queryRawUnsafe<any[]>("SELECT * FROM grant_events WHERE grant_id = $1 AND action = 'USE'", id);
const uses = async (id: string) => (await db.$queryRawUnsafe<any[]>('SELECT use_count FROM grants WHERE id = $1', id))[0].use_count as number;

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  memberId = w.userId; managerId = w.user2Id;
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: memberId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: memberId } });
  workerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: memberId, workerId: w.workerId, agentId: w.agentId } })).id;
  [managerKey, memberKey, outsiderKey] = await Promise.all([keyFor(managerId), keyFor(memberId), keyFor(outsiderId)]);
});

describe('recordGrantUse over GraphQL (#6405)', () => {
  it('G1: a worker session records its one-use grant: the receipt, one USE event naming the worker, session and detail; a second call reads spent', async () => {
    const g = await active();
    const r = await post(memberKey, workerSession, RECORD, { g, v: TERMS, d: DETAIL });
    expect(r.errors).toBeUndefined();
    expect(r.data.recordGrantUse).toMatchObject({ grantId: g, uses: 1, usesRemaining: 0 });
    expect(await useEvents(g)).toMatchObject([{ worker_id: w.workerId, session_id: workerSession, detail: DETAIL, actor_user_id: null }]);
    const again = await post(memberKey, workerSession, RECORD, { g, v: TERMS, d: DETAIL });
    expect(code(again)).toBe('GRANT_SPENT');
    expect(await uses(g)).toBe(1);
  });

  it('G2: the grant\'s URN names it as well as its id', async () => {
    const g = await active({ max_uses: null });
    const r = await post(memberKey, workerSession, RECORD, { g: `hrn:grant:${w.orgUrn}:${APP_SLUG}:${g}`, v: TERMS, d: DETAIL });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.recordGrantUse).toMatchObject({ uses: 1, usesRemaining: null });
  });

  it('G3: one answer, no write, for everyone who is not a worker session that reaches the grant: a person (manager, member, outsider), no session, an ended session, another worker, an unknown id', async () => {
    const g = await active();
    const other = await db.agent.create({ data: { organizationId: w.orgId, name: 'b', urn: `${w.orgUrn}:b-${generateId().slice(0, 6)}` } });
    const ow = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: other.id, name: 'q', slug: `q-${generateId().slice(0, 6)}` } })).id;
    await db.worker.update({ where: { id: ow }, data: { heldByUserId: managerId } });
    const os = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: managerId, workerId: ow, agentId: other.id } })).id;
    const ended = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: memberId, workerId: w.workerId, agentId: w.agentId, endedAt: new Date() } as never })).id;
    const answers = new Set<string>();
    for (const [id, sess, key] of [
      [g, null, managerKey], [g, null, memberKey], [g, null, outsiderKey], [g, os, managerKey], [g, ended, memberKey], [generateId(), workerSession, memberKey], [generateId(), null, managerKey],
    ] as Array<[string, string | null, string]>) {
      const r = await post(key, sess, RECORD, { g: id, v: TERMS, d: DETAIL });
      answers.add(`${code(r)}|${r.errors?.[0]?.message}`);
    }
    expect([...answers]).toEqual(['GRANT_NOT_FOUND|Grant not found.']);
    expect(await uses(g)).toBe(0);
    expect(await useEvents(g)).toEqual([]);
  });

  it('G4: a malformed request is BAD_USER_INPUT before any grant is read, for every caller', async () => {
    const g = await active();
    for (const [v, d] of [[[1, 2], DETAIL], [{ target: 1 }, DETAIL], ['x', DETAIL], [TERMS, ''], [TERMS, 'x'.repeat(501)]] as Array<[unknown, string]>) {
      expect(code(await post(memberKey, workerSession, RECORD, { g, v, d })), JSON.stringify([v, d])).toBe('BAD_USER_INPUT');
      expect(code(await post(outsiderKey, null, RECORD, { g, v, d }))).toBe('BAD_USER_INPUT');
    }
    expect(await uses(g)).toBe(0);
  });

  it('G5: the supplied values are judged with the use: a grant for target=logs does not cover target=database, and records nothing', async () => {
    const g = await active();
    const r = await post(memberKey, workerSession, RECORD, { g, v: { target: 'database', 'query-shape': 'counts' }, d: DETAIL });
    expect(code(r)).toBe('GRANT_NOT_COVERING');
    expect(await uses(g)).toBe(0);
    expect(await useEvents(g)).toEqual([]);
  });

  it('G6: two concurrent calls on a one-use grant record exactly once', async () => {
    const g = await active();
    const rs = await Promise.all([1, 2, 3, 4].map(() => post(memberKey, workerSession, RECORD, { g, v: TERMS, d: DETAIL })));
    expect(rs.filter((r) => r.errors === undefined)).toHaveLength(1);
    expect(rs.filter((r) => r.errors).map(code)).toEqual(['GRANT_SPENT', 'GRANT_SPENT', 'GRANT_SPENT']);
    expect(await uses(g)).toBe(1);
    expect(await useEvents(g)).toHaveLength(1);
  });

  it('G7: a SERVER-enforced grant is refused here; only its own door spends it', async () => {
    const g = await active({ action: 'worker.session.restart', action_values: { worker: w.workerId }, max_uses: null });
    expect(code(await post(memberKey, workerSession, RECORD, { g, v: { worker: w.workerId }, d: DETAIL }))).toBe('GRANT_NOT_RECORDABLE');
    expect(await uses(g)).toBe(0);
  });
});

describe('createGrant admits prod.read terms by the closed sets (#6405)', () => {
  const create = (values: unknown, over: Record<string, unknown> = {}) => post(managerKey, null, CREATE, {
    i: { appRef: w.appId, action: 'prod.read', values, holderKind: 'WORKER', holderRef: w.workerId, reason: 'a one-time look at the logs', maxUses: 1, ...over },
  });

  it('C1: a target and a query shape from the sets make a PENDING grant that allows nothing', async () => {
    const r = await create(TERMS);
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.createGrant).toMatchObject({ action: 'prod.read', state: 'PENDING', allows: false });
  });

  it('C2: a wildcard, a list, an empty value, a kind outside the sets, a missing or an extra parameter is refused at creation', async () => {
    for (const values of [
      { target: '*', 'query-shape': 'counts' }, { target: 'logs', 'query-shape': '*' }, { target: ['logs', 'host'], 'query-shape': 'counts' },
      { target: 'logs', 'query-shape': ['counts'] }, { target: '', 'query-shape': 'counts' }, { target: 'logs', 'query-shape': 'free text please' },
      { target: 'production', 'query-shape': 'counts' }, { target: 'LOGS', 'query-shape': 'counts' }, { target: 'logs' }, { ...TERMS, extra: 'x' },
    ]) {
      const r = await create(values);
      expect(r.errors, JSON.stringify(values)).toBeDefined();
    }
    expect(await grantRows()).toEqual([]);
  });

  it('C3: the summary the signer reads is the template filled from the two values', async () => {
    const r = await create({ target: 'host', 'query-shape': 'host-metrics' });
    const row = (await grantRows())[0];
    expect(r.errors).toBeUndefined();
    const s = await db.$queryRawUnsafe<any[]>('SELECT summary_template FROM actions WHERE name = $1', 'prod.read');
    expect(s[0].summary_template).toBe('Read {target} of production, only: {query-shape}');
    expect(row.action_values).toEqual({ target: 'host', 'query-shape': 'host-metrics' });
  });

  it('C4 (#6484 item 13a): a person or the App itself as holder is refused, since prod.read reaches only a worker or its role agent', async () => {
    for (const over of [{ holderKind: 'USER', holderRef: memberId }, { holderKind: 'USER', holderRef: managerId }, { holderKind: 'APP', holderRef: w.appId }]) {
      expect(code(await create(TERMS, over)), JSON.stringify(over)).toBe('GRANT_HOLDER_NOT_ALLOWED');
    }
    expect(await grantRows()).toEqual([]);
  });
});

describe('who may sign a prod.read grant (#6405, QFS B)', () => {
  it('I1: the issuer rule is APP_MANAGER: whoever manages the team App may issue it; a plain member, an outsider and an App key may not', async () => {
    const issue = (userId: string, extra: Record<string, unknown> = {}) => requireActionIssuer({ db, userId, roles: [], ...extra } as unknown as Context, 'prod.read', w.appId);
    await expect(issue(managerId)).resolves.toBeUndefined();
    await expect(issue(memberId)).rejects.toThrow();
    await expect(issue(outsiderId)).rejects.toThrow();
    await expect(issue(managerId, { appKeyId: 'k' })).rejects.toThrow();
  });
});
