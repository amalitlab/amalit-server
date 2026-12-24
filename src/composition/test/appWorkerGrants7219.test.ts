/**
 * #7219 (cor:agt:080:24, cor:api:120:04): `appWorkerGrants`, a manager's paged read of an App's AppGrant rows, live and revoked
 * (#6242: the only name left is ticker.subscribe-workers; the two legacy names were removed, and the rows here are all of it). The caller gate is `appGrants`' (a person acting as themselves who manages the App); everyone else, and an
 * unknown App, gets the same empty page. Over real GraphQL POSTs. The record carries no field that says a row allows anything.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../modules/auth/middleware/auth.js';
import { seedWorld, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let http: Server;
let base: string;
beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); await cleanDb(db); });

let w: World;
let managerKey: string; let memberKey: string; let outsiderKey: string;
let workerSession: string;
let workerIds: string[];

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

const LIST = `query($a:String!,$n:AppGrantName,$s:AppGrantState,$l:Int,$o:Int){
  appWorkerGrants(appRef:$a,name:$n,state:$s,limit:$l,offset:$o){total items{id name grantedAt revokedAt worker{id}}}}`;
const EMPTY = { total: 0, items: [] };
const NAME = 'ticker.subscribe-workers';

/** Three rows (one per worker), granted a minute apart (newest last created), the second row revoked. */
async function seedRows(): Promise<string[]> {
  const ids: string[] = [];
  for (const i of [0, 1, 2]) {
    const row = await db.appGrant.create({
      data: {
        id: generateId(), appId: w.appId, granteeWorkerId: workerIds[i]!, name: NAME,
        grantedAt: new Date(Date.UTC(2026, 11, 1, 10, i)), ...(i === 1 ? { revokedAt: new Date(Date.UTC(2026, 11, 2)) } : {}),
      },
    });
    ids.push(row.id);
  }
  return ids;
}

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  const memberId = w.userId; const managerId = w.user2Id;
  const outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: memberId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: memberId } });
  workerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: memberId, workerId: w.workerId, agentId: w.agentId } })).id;
  [managerKey, memberKey, outsiderKey] = await Promise.all([keyFor(managerId), keyFor(memberId), keyFor(outsiderId)]);
  workerIds = [];
  for (let i = 0; i < 3; i++) {
    workerIds.push((await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: `h${i}`, slug: `h${i}-${generateId().slice(0, 6)}` } })).id);
  }
});

describe('#7219 acceptance 1: a manager lists every row, live and revoked', () => {
  it('returns every row newest first with the total; limit 0 counts only; offset skips', async () => {
    const [a, b, c] = await seedRows();
    const all = await post(managerKey, null, LIST, { a: w.appId });
    expect(all.errors).toBeUndefined();
    expect(all.data.appWorkerGrants.total).toBe(3);
    expect(all.data.appWorkerGrants.items.map((i: any) => i.id)).toEqual([c, b, a]);
    expect(all.data.appWorkerGrants.items.map((i: any) => i.name)).toEqual(['TICKER_SUBSCRIBE_WORKERS', 'TICKER_SUBSCRIBE_WORKERS', 'TICKER_SUBSCRIBE_WORKERS']);
    expect(all.data.appWorkerGrants.items.map((i: any) => i.revokedAt !== null)).toEqual([false, true, false]);
    expect((await post(managerKey, null, LIST, { a: w.appId, l: 0 })).data.appWorkerGrants).toEqual({ total: 3, items: [] });
    const page = await post(managerKey, null, LIST, { a: w.appId, l: 1, o: 1 });
    expect(page.data.appWorkerGrants.total).toBe(3);
    expect(page.data.appWorkerGrants.items.map((i: any) => i.id)).toEqual([b]);
    expect((await post(managerKey, null, LIST, { a: w.appId, o: -5 })).data.appWorkerGrants.items).toHaveLength(3);
    // The bound is clampListTake's: a negative limit is the count-only page (the cap above 200 is pinned on the resolver below, since the
    // query-cost admission refuses an absurd limit before it gets here).
    expect((await post(managerKey, null, LIST, { a: w.appId, l: -1 })).data.appWorkerGrants).toEqual({ total: 3, items: [] });
  });

  it('rows granted at the same instant come in id descending order', async () => {
    const at = new Date(Date.UTC(2026, 11, 3));
    const ids: string[] = [];
    for (const i of [0, 1, 2]) {
      ids.push((await db.appGrant.create({ data: { id: generateId(), appId: w.appId, granteeWorkerId: workerIds[i]!, name: NAME, grantedAt: at } })).id);
    }
    const r = await post(managerKey, null, LIST, { a: w.appId });
    expect(r.data.appWorkerGrants.items.map((i: any) => i.id)).toEqual([...ids].sort().reverse());
    const second = await post(managerKey, null, LIST, { a: w.appId, l: 1, o: 1 });
    expect(second.data.appWorkerGrants.items.map((i: any) => i.id)).toEqual([[...ids].sort().reverse()[1]]);
  });

  it('an App\'s URN names it as its id does, and another App\'s rows never appear', async () => {
    const ids = await seedRows();
    const other = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.app2Id, agentId: w.agentId, name: 'o', slug: `o-${generateId().slice(0, 6)}` } });
    await db.appGrant.create({ data: { id: generateId(), appId: w.app2Id, granteeWorkerId: other.id, name: NAME } });
    const urn = (await db.app.findUniqueOrThrow({ where: { id: w.appId } })).urn;
    const r = await post(managerKey, null, LIST, { a: urn });
    expect(r.data.appWorkerGrants.total).toBe(3);
    expect(r.data.appWorkerGrants.items.map((i: any) => i.id).sort()).toEqual([...ids].sort());
  });
});

describe('#7219 acceptance 2: the filters narrow; a row carries no field that says it allows anything', () => {
  it('name and state each narrow, and together', async () => {
    const [a, b, c] = await seedRows();
    const one = async (v: Record<string, unknown>) => (await post(managerKey, null, LIST, { a: w.appId, ...v })).data.appWorkerGrants;
    expect((await one({ n: 'TICKER_SUBSCRIBE_WORKERS' })).items.map((i: any) => i.id)).toEqual([c, b, a]);
    expect((await one({ s: 'REVOKED' })).items.map((i: any) => i.id)).toEqual([b]);
    const live = await one({ s: 'LIVE' });
    expect(live.total).toBe(2);
    expect(live.items.every((i: any) => i.revokedAt === null)).toBe(true);
    expect((await one({ n: 'TICKER_SUBSCRIBE_WORKERS', s: 'LIVE' })).total).toBe(2);
    expect((await one({ n: 'TICKER_SUBSCRIBE_WORKERS', s: 'REVOKED' })).items.map((i: any) => i.id)).toEqual([b]);
  });

  it('a removed name is refused as an unknown enum value, never read as "no name filter" (#6242)', async () => {
    await seedRows();
    for (const n of ['WORKERS_STAFF', 'APP_MEMBERS']) {
      const r = await post(managerKey, null, LIST, { a: w.appId, n });
      expect(r.data, n).toBeUndefined();
      // Over the real server a variable that fails coercion is concealed (formatError.ts, #5571); the exact words are pinned in
      // appGrantNamesContract6242.test.ts.
      expect(r.errors[0].message, n).toBe('Invalid GraphQL variable input.');
      expect(r.errors[0].extensions, n).toMatchObject({ code: 'BAD_USER_INPUT', inputRefusal: 'VARIABLE_COERCION' });
    }
  });

  it('a live row is listed, and AppGrant has no active or allows field', async () => {
    await db.appGrant.create({ data: { id: generateId(), appId: w.appId, granteeWorkerId: workerIds[0]!, name: NAME } });
    const r = await post(managerKey, null, LIST, { a: w.appId, n: 'TICKER_SUBSCRIBE_WORKERS' });
    expect(r.data.appWorkerGrants.items).toHaveLength(1);
    const t = await post(managerKey, null, '{ __type(name:"AppGrant"){ fields{ name } } }');
    const fields = t.data.__type.fields.map((f: any) => f.name);
    // The exact set: a new field here (an "active" or "allows" one) must be a deliberate change.
    expect([...fields].sort()).toEqual(['app', 'grantedAt', 'id', 'name', 'revokedAt', 'worker']);
  });
});

describe('#7219 acceptance 3: everyone else gets the one empty page', () => {
  it('a member who does not manage, an outsider, a worker session and an unknown App answer identically', async () => {
    await seedRows();
    const answers = [
      await post(memberKey, null, LIST, { a: w.appId }),
      await post(outsiderKey, null, LIST, { a: w.appId }),
      await post(memberKey, workerSession, LIST, { a: w.appId }),
      await post(managerKey, workerSession, LIST, { a: w.appId }),
      await post(managerKey, null, LIST, { a: generateId() }),
      await post(managerKey, null, LIST, { a: 'no-such.example:app' }),
    ];
    answers.forEach((a, i) => expect([i, a.errors, a.data]).toEqual([i, undefined, { appWorkerGrants: EMPTY }]));
  });

  it('a soft-deleted App conceals its rows', async () => {
    await seedRows();
    await db.app.update({ where: { id: w.appId }, data: { deletedAt: new Date() } });
    expect((await post(managerKey, null, LIST, { a: w.appId })).data).toEqual({ appWorkerGrants: EMPTY });
  });
});

describe('#7219 acceptance 4: a row revoked between two reads is shown as revoked', () => {
  it('the second read carries revokedAt', async () => {
    const [a, , c] = await seedRows();
    const row = (r: any, id: string) => r.data.appWorkerGrants.items.find((i: any) => i.id === id);
    const before = await post(managerKey, null, LIST, { a: w.appId, n: 'TICKER_SUBSCRIBE_WORKERS' });
    expect(row(before, a!)).toMatchObject({ id: a, revokedAt: null });
    await db.appGrant.update({ where: { id: a! }, data: { revokedAt: new Date() } });
    const after = await post(managerKey, null, LIST, { a: w.appId, n: 'TICKER_SUBSCRIBE_WORKERS' });
    expect(row(after, a!).revokedAt).not.toBeNull();
    // Only the row that was revoked changed; the live one is still live.
    expect((await post(managerKey, null, LIST, { a: w.appId, s: 'LIVE', n: 'TICKER_SUBSCRIBE_WORKERS' })).data.appWorkerGrants.items.map((i: any) => i.id)).toEqual([c]);
  });
});

describe('#7219 the callers the HTTP door cannot send, judged on the resolver with the same App and rows', () => {
  const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
  let managerId: string;
  const call = (c: Partial<Context>, args: Record<string, unknown> = {}) =>
    Q.appWorkerGrants!(null, { appRef: w.appId, ...args }, { db, roles: [], ...c } as unknown as Context);

  beforeEach(async () => { managerId = w.user2Id; await seedRows(); });

  it('the manager as themselves is the control: all three rows', async () => {
    expect((await call({ userId: managerId, clientId: `user:${managerId}` })).total).toBe(3);
  });

  it('an impersonated manager, a run whose user is the manager, and an App key of the App get the empty page', async () => {
    expect(await call({ userId: managerId, clientId: `user:${managerId}`, impersonation: { actorUserId: w.userId } as never })).toEqual(EMPTY);
    expect(await call({ userId: managerId, clientId: 'run:7219-run' })).toEqual(EMPTY);
    expect(await call({ appId: w.appId, appKeyId: 'key-7219', clientId: 'app-key:7219' } as never)).toEqual(EMPTY);
  });

  it('limit is clamped like every list: negative is count-only, above 200 is capped, never an error', async () => {
    const asManager = { userId: managerId, clientId: `user:${managerId}` };
    expect(await call(asManager, { limit: -1 })).toMatchObject({ total: 3, items: [] });
    expect((await call(asManager, { limit: 100000 })).items).toHaveLength(3);
    for (let i = 0; i < 205; i++) {
      await db.appGrant.create({ data: { id: generateId(), appId: w.appId, granteeWorkerId: workerIds[0]!, name: NAME, revokedAt: new Date(), grantedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, i)) } });
    }
    const capped = await call(asManager, { limit: 100000 });
    expect(capped.total).toBe(208);
    expect(capped.items).toHaveLength(200);
  });

  it('a name the enum does not map is refused, never read as "no name filter"', async () => {
    await expect(call({ userId: managerId, clientId: `user:${managerId}` }, { name: 'NOT_A_NAME' })).rejects.toThrow(/name/i);
  });
});
