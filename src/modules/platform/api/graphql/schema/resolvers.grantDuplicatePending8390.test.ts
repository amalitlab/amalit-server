/**
 * #8390 (split from #8370; QAAN = A, Holger 2026-12-24; cor:acl:140:01, :05): at most ONE pending grant per (App, holder, action,
 * values). A second identical ask on any door (worker `createGrant`, manager `createGrant`, MCP `amalit_create_grant`) writes no row
 * and answers with the existing pending grant, projected under the CALLER's own read gate. A different holder, action or values is
 * not a duplicate; a grant that is revoked, expired or whose holder departed is not pending, so it is not one either; a concurrent
 * pair writes exactly one row. The ruled key is holder, action and values: the second ask's dates, count and reason are not compared.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../../../../shared/test/lockWait.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey, type AuthContext } from '../../../../auth/middleware/auth.js';
import { endHeldGrants } from '../../../lib/grants/departure.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedReadableNodes, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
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
let pubNode: string;
let pubNode2: string;
let workerKey: string;
let sessionId: string;
let managerKey: string;
let managerId: string;
let otherWorkerId: string;
let kbId: string | undefined;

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
const CREATE = 'mutation($i:CreateGrantInput!){createGrant(input:$i){id appId action values holderKind holderId reason requestedByUserId requestedByWorkerId activatedAt}}';
const input = (over: Record<string, unknown> = {}) => ({
  action: 'schedule.create', values: { entryNode: pubNode }, holderKind: 'WORKER', holderRef: w.workerId, reason: 'nightly digest', ...over,
});
const asWorker = (over: Record<string, unknown> = {}) => post(workerKey, sessionId, CREATE, { i: input(over) });
const asManager = (over: Record<string, unknown> = {}) => post(managerKey, null, CREATE, { i: { ...input(over), appRef: w.appId } });
const rows = () => db.$queryRawUnsafe<any[]>('SELECT * FROM grants ORDER BY created_at');
/** An App holder takes memory.read (the one shipped action only the App itself holds, #5321): ask for it over a knowledge memory of the org. */
async function appAsk(): Promise<any> {
  kbId ??= (await db.memory.create({ data: { id: generateId(), name: 'kb', urn: `${(await db.organization.findUniqueOrThrow({ where: { id: w.orgId } })).urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: w.orgId } as never })).id;
  return asManager({ holderKind: 'APP', holderRef: w.appId, action: 'memory.read', values: { memory: [kbId] } });
}
const mcp = async (over: Record<string, unknown> = {}) => {
  const auth = { userId: managerId, roles: ['READER'], clientId: `user:${managerId}`, appId: w.appId, organizationId: w.orgId } as AuthContext;
  const s = createTestableMcpServer(auth, { sessionId: `g-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
  return s.callToolText('amalit_create_grant', { app: w.appId, ...input(over) });
};

beforeEach(async () => {
  await cleanDb(db);
  kbId = undefined;
  w = await seedWorld();
  [pubNode, pubNode2] = await seedReadableNodes(w.orgId, 2);
  await upsertPlatformActions(db);
  managerId = w.user2Id;
  for (const [userId, role] of [[w.userId, 'CONTRIBUTOR'], [managerId, 'ADMIN']] as const) await db.orgMember.create({ data: { organizationId: w.orgId, userId, role } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: w.userId } });
  sessionId = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: w.userId, workerId: w.workerId, agentId: w.agentId } })).id;
  workerKey = await keyFor(w.userId);
  managerKey = await keyFor(managerId);
  otherWorkerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'p', slug: `p-${generateId().slice(0, 6)}` } })).id;
});

describe('a second identical ask answers with the existing pending grant and writes nothing', () => {
  it('worker arm: the same id, one row, the first ask\'s terms', async () => {
    const a = await asWorker();
    expect(a.errors).toBeUndefined();
    const b = await asWorker({ reason: 'a different wording', maxUses: 5 });
    expect(b.errors).toBeUndefined();
    expect(b.data.createGrant.id).toBe(a.data.createGrant.id);
    expect(b.data.createGrant.reason).toBe('nightly digest');
    expect(await rows()).toHaveLength(1);
  });

  it('manager arm: the same id, one row', async () => {
    const a = await asManager({ holderRef: otherWorkerId });
    expect(a.errors).toBeUndefined();
    const b = await asManager({ holderRef: otherWorkerId });
    expect(b.data.createGrant.id).toBe(a.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });

  it('MCP arm: the same id as the first ask, one row', async () => {
    const a = JSON.parse(await mcp({ holderRef: otherWorkerId }));
    const b = JSON.parse(await mcp({ holderRef: otherWorkerId }));
    expect(b.id).toBe(a.id);
    expect(await rows()).toHaveLength(1);
  });

  it('across doors: a manager asked first, the worker\'s ask for itself returns that grant (its own holder, so readable)', async () => {
    const a = await asManager();
    const b = await asWorker();
    expect(b.errors).toBeUndefined();
    expect(b.data.createGrant.id).toBe(a.data.createGrant.id);
    expect(b.data.createGrant.requestedByUserId).toBe(managerId);
    expect(await rows()).toHaveLength(1);
  });

  it('a worker asking for its own holder never reads a grant held by another worker', async () => {
    const a = await asManager({ holderRef: otherWorkerId });
    const b = await asWorker({ holderRef: otherWorkerId });
    expect(b.errors?.[0]?.extensions?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(JSON.stringify(b)).not.toContain(a.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });

  it('a concurrent pair writes exactly one row and both answer the same grant', async () => {
    const [a, b] = await Promise.all([asManager({ holderRef: otherWorkerId }), asManager({ holderRef: otherWorkerId })]);
    expect(a.errors).toBeUndefined();
    expect(b.errors).toBeUndefined();
    expect(a.data.createGrant.id).toBe(b.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });

  it('a worker and a manager asking at once for the worker\'s own holder write exactly one row', async () => {
    const [a, b] = await Promise.all([asWorker(), asManager()]);
    expect(a.errors, JSON.stringify(a)).toBeUndefined();
    expect(b.errors, JSON.stringify(b)).toBeUndefined();
    expect(a.data.createGrant.id).toBe(b.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });

  it('an agent holder through GraphQL: the repeat answers the first grant, one row', async () => {
    const a = await asManager({ holderKind: 'AGENT', holderRef: w.agentId });
    expect(a.errors, JSON.stringify(a)).toBeUndefined();
    const b = await asManager({ holderKind: 'AGENT', holderRef: w.agentId });
    expect(b.data.createGrant.id).toBe(a.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });

  it('a refused ask is refused whether or not a twin exists (no oracle)', async () => {
    // The same invalid terms, once for values that have a pending twin and once for values that have none: the two refusals must be
    // the same answer, so the refusal says nothing about whether a twin exists.
    const noTwin = await asWorker({ values: { entryNode: pubNode2 }, maxUses: 0 });
    expect(noTwin.errors?.[0]?.extensions?.code).toBe('GRANT_TERMS_INVALID');
    expect(await rows()).toHaveLength(0);
    await asWorker();
    const withTwin = await asWorker({ values: { entryNode: pubNode }, maxUses: 0 });
    expect(withTwin.errors?.[0]?.extensions?.code).toBe('GRANT_TERMS_INVALID');
    expect(withTwin.errors?.[0]?.message).toBe(noTwin.errors?.[0]?.message);
    // The whole `extensions` object, not only the code: a refusal that added a field only for a twin (an id, a flag) would be an oracle
    // too. Only a per-request field (`requestId`, which the formatter adds to internal errors) is left out (#8518 item 4).
    const stable = (r: any) => { const { requestId: _requestId, ...rest } = r.errors?.[0]?.extensions ?? {}; return rest; };
    expect(stable(withTwin)).toEqual(stable(noTwin));
    expect(await rows()).toHaveLength(1);
  });

  // The key a non-agent holder (a worker or an App; no action this door offers admits a person holder here) is serialized on, `grant-ask:<app>:<kind>:<id>`, has no other door, so a pair of asks
  // that never interleaves would pass without it. Hold the key from another transaction, start the ask, and see it wait on that backend.
  // The key literal is copied from create.ts on purpose: renaming it must fail here, not silently split the ask path from the lock (#8518 item 6).
  for (const kind of ['worker', 'app'] as const) {
    it(`an ask for a ${kind} holder takes the grant-ask key: it waits behind a holder of it, then answers`, async () => {
      const holderId = kind === 'worker' ? otherWorkerId : w.appId;
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let holding!: (pid: number) => void;
      const holdingP = new Promise<number>((r) => { holding = r; });
      const blocker = db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`grant-ask:${w.appId}:${kind}:${holderId}`}))`;
        holding((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]!.pid);
        await held;
      }, { timeout: 30_000 });
      let asked: Promise<any> | undefined;
      try {
        const pid = await holdingP;
        asked = kind === 'worker' ? asManager({ holderRef: otherWorkerId }) : appAsk();
        let waited = false;
        for (let i = 0; i < 400 && !waited; i++) {
          await new Promise((r) => setTimeout(r, 25));
          waited = (await lockWaitersBehind(db, pid)).size > 0;
        }
        expect(waited, `the ask waited on the grant-ask key for a ${kind} holder`).toBe(true);
        expect(await rows()).toHaveLength(0);
        release();
        await blocker;
        const a = await asked;
        expect(a.errors, JSON.stringify(a)).toBeUndefined();
      } finally {
        // A failed waiter check must not leave the ask running behind the next test (#8518 item 3).
        release();
        await blocker.catch(() => undefined);
        if (asked) await Promise.allSettled([asked]);
      }
      expect(await rows()).toHaveLength(1);
    });
  }

  it('an App holder: the repeat answers the first grant, one row (the `app` arm of holderColumn)', async () => {
    // holderColumn maps each holder kind to its grants column; the twin read uses it. Mapping `app` to another column (user_id) finds no
    // twin, so the repeat would write a second row: this pins the app arm (#8518 item 8).
    const a = await appAsk();
    expect(a.errors, JSON.stringify(a)).toBeUndefined();
    const b = await appAsk();
    expect(b.errors, JSON.stringify(b)).toBeUndefined();
    expect(b.data.createGrant.id).toBe(a.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });
});

describe('what is not a duplicate', () => {
  it('a different values, action or holder writes a new row', async () => {
    const a = await asWorker();
    const values = await asWorker({ values: { entryNode: pubNode2 } });
    const holder = await asManager({ holderRef: otherWorkerId });
    expect(new Set([a.data.createGrant.id, values.data.createGrant.id, holder.data.createGrant.id]).size).toBe(3);
    expect(await rows()).toHaveLength(3);
  });

  it('an earlier grant that is revoked is not pending, so the ask writes a new one', async () => {
    const a = await asWorker();
    await db.$executeRawUnsafe(`UPDATE grants SET revoked_at = (clock_timestamp() AT TIME ZONE 'UTC'), revoked_by = $1 WHERE id = $2`, managerId, a.data.createGrant.id);
    const b = await asWorker();
    expect(b.errors).toBeUndefined();
    expect(b.data.createGrant.id).not.toBe(a.data.createGrant.id);
    expect(await rows()).toHaveLength(2);
  });

  it('an earlier grant past its expiry reads expired, not pending, so the ask writes a new one', async () => {
    // Control: a pending grant with a LIVE expiry is still the twin (a twin query that only matched "no expiry" would fail here).
    const live = await asWorker({ expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    expect(live.errors, JSON.stringify(live)).toBeUndefined();
    const sameLive = await asWorker();
    expect(sameLive.data.createGrant.id).toBe(live.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
    // A pending grant whose expiry is already past, for another holder, in a row no shipped path can make (the guard would refuse it): no
    // sleeping past a near expiry, so no timing for the pin to depend on. The ask for that holder writes a new row.
    const expired = await insertGrantUnguarded(w, {
      user_id: null, worker_id: otherWorkerId, action: 'schedule.create', action_values: { entryNode: pubNode }, requested_by_user_id: managerId,
      expires_at: raw(`${DB_NOW} - interval '1 hour'`),
    });
    const b = await asManager({ holderRef: otherWorkerId });
    expect(b.errors, JSON.stringify(b)).toBeUndefined();
    expect(b.data.createGrant.id).not.toBe(expired);
    expect(await rows()).toHaveLength(3);
  });

  it('an expired pending row beside a live twin for the SAME holder: the ask answers the live twin (expiry is judged before LIMIT 1)', async () => {
    // Both rows on ONE holder, the expired one OLDER. Expiry judged after `LIMIT 1` would pick the expired row (the oldest), find it expired,
    // and answer no twin: the ask would then write a third row instead of returning the live one (#8518 item 9).
    const expired = await insertGrantUnguarded(w, {
      user_id: null, worker_id: otherWorkerId, action: 'schedule.create', action_values: { entryNode: pubNode }, requested_by_user_id: managerId,
      expires_at: raw(`${DB_NOW} - interval '1 hour'`),
    });
    const live = await asManager({ holderRef: otherWorkerId });
    expect(live.errors, JSON.stringify(live)).toBeUndefined();
    expect(live.data.createGrant.id).not.toBe(expired);
    const again = await asManager({ holderRef: otherWorkerId });
    expect(again.errors, JSON.stringify(again)).toBeUndefined();
    expect(again.data.createGrant.id).toBe(live.data.createGrant.id);
    expect(await rows()).toHaveLength(2);
  });

  it('a SIGNED (active) grant is not pending, so the ask writes a new pending one', async () => {
    const signed = await insertGrantUnguarded(w, {
      user_id: null, worker_id: otherWorkerId, action: 'schedule.create', action_values: { entryNode: pubNode }, requested_by_user_id: managerId,
      issuer_user_id: managerId, verification_kind: 'passkey', verified_by: managerId, activated_at: raw(DB_NOW),
    });
    const b = await asManager({ holderRef: otherWorkerId });
    expect(b.errors, JSON.stringify(b)).toBeUndefined();
    expect(b.data.createGrant.id).not.toBe(signed);
    expect(b.data.createGrant.activatedAt).toBeNull();
    expect(await rows()).toHaveLength(2);
  });

  it('an agent whose grant departed with an uninstall and is installed again is not served that dead grant', async () => {
    const a = await asManager({ holderKind: 'AGENT', holderRef: w.agentId });
    await db.appAgent.deleteMany({ where: { appId: w.appId, agentId: w.agentId } });
    await db.$transaction((tx) => endHeldGrants(tx, 'agent', w.agentId, 'AGENT_UNINSTALLED'));
    await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
    const b = await asManager({ holderKind: 'AGENT', holderRef: w.agentId });
    expect(b.errors, JSON.stringify(b)).toBeUndefined();
    expect(b.data.createGrant.id).not.toBe(a.data.createGrant.id);
    expect(await rows()).toHaveLength(2);
  });

  it('a grant whose holder departed is never served as a twin: the ask is refused as any ask for a gone holder', async () => {
    const a = await asManager({ holderRef: otherWorkerId });
    await db.$transaction(async (tx) => {
      await tx.worker.update({ where: { id: otherWorkerId }, data: { retiredAt: new Date() } });
      await endHeldGrants(tx, 'worker', otherWorkerId, 'WORKER_RETIRED');
    });
    const b = await asManager({ holderRef: otherWorkerId });
    expect(b.data?.createGrant).toBeUndefined();
    expect(b.errors?.[0]?.extensions?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(JSON.stringify(b)).not.toContain(a.data.createGrant.id);
    expect(await rows()).toHaveLength(1);
  });
});
