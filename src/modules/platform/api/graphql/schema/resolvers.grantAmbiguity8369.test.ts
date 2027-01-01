/**
 * #8369 (QAAL A, QAAM A; cor:urn:030:02, ruling 0221; cor:acl:140:02): the App doors and an ambiguous legacy App URN, and the App key.
 *
 * ITEM 3. A legacy URN that two or more live Apps claim: a caller this door ADMITS at one claimant or more gets the one ambiguity
 * refusal (`AmbiguousLegacyUrnError`, no claimant named, no count); a caller it admits at none gets the door's own unknown-App answer,
 * byte for byte what a URN no App claims gets. It never resolves to the one claimant the caller may use. "Admits" is each door's own
 * gate for one resolved App: the manager predicate for `appGrants`, the manager arm of `createGrant` and `amalit_create_grant`; the
 * participation predicate for `grantActions` and `action`. Claimants are counted after liveness and before access: the claimant the
 * caller may use sorts LAST here, so a fold that looked at the first two would conceal where the rule says ambiguous.
 *
 * ITEM 4. An App key reads no action list: `grantActions` / `action` answer the empty page / null by name, also for a context that
 * carries an App key AND a participant's user id (which the participation predicate alone would admit).
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { USER_API_KEY_PREFIX, hashUserApiKey, type AuthContext } from '../../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { dropTestActions, seedReadableNodes, seedWorld, type World } from '../../../test/grantFixtures3668.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';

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
let legacy: string; // the legacy URN two (or three) Apps claim
let unclaimed: string; // a legacy-shaped URN no App claims
let managerId: string; let managerKey: string; // ADMIN of w.orgId: manages w.app only
let memberId: string; let memberKey: string; // CONTRIBUTOR of w.orgId: takes part in w.app, manages nothing
let outsiderId: string; let outsiderKey: string; // in no org
let otherAppId: string; let thirdAppId: string;

async function keyFor(userId: string): Promise<string> {
  const k = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(k), keyPreview: k.slice(-4) } });
  return k;
}
async function gql(key: string, query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ query, variables }) });
  return res.json();
}
const LIST = 'query($a:String!){appGrants(appRef:$a){total items{id}}}';
const CREATE = 'mutation($i:CreateGrantInput!){createGrant(input:$i){id}}';
const ACTIONS = 'query($a:String!){grantActions(appRef:$a){total items{name}}}';
const ACTION = 'query($a:String!,$r:ID!){action(appRef:$a,ref:$r){name}}';
const createInput = (appRef: string) => ({ appRef, action: 'schedule.create', values: { entryNode: pubNode }, holderKind: 'AGENT', holderRef: w.agentId, reason: 'nightly digest' });
async function createOverMcp(userId: string, appRef: string): Promise<string> {
  const auth = { userId, roles: ['READER'], clientId: `user:${userId}`, appId: w.appId, organizationId: w.orgId } as AuthContext;
  const { appRef: app, ...rest } = createInput(appRef);
  return createTestableMcpServer(auth, { sessionId: `g-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } }).callToolText('amalit_create_grant', { app, ...rest });
}
const grantCount = async () => (await db.$queryRawUnsafe<unknown[]>('SELECT id FROM grants')).length;
const claimedBy = async (...ids: string[]) => { for (const id of ids) await db.app.update({ where: { id }, data: { legacyUrn: legacy.replace(/^hrn:app:/, '') } }); };

/** Every answer of the five doors for `appRef`, as one comparable record. */
async function answers(key: string, appRef: string) {
  const [list, create, actions, action] = await Promise.all([
    gql(key, LIST, { a: appRef }), gql(key, CREATE, { i: createInput(appRef) }), gql(key, ACTIONS, { a: appRef }), gql(key, ACTION, { a: appRef, r: 'schedule.create' }),
  ]);
  return { list, create, actions, action };
}
const refusalOf = (r: any) => ({ code: r.errors?.[0]?.extensions?.code, message: r.errors?.[0]?.message, extensions: r.errors?.[0]?.extensions });

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  [pubNode] = await seedReadableNodes(w.orgId);
  await upsertPlatformActions(db);
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  managerId = w.user2Id; memberId = w.userId;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: memberId, role: 'CONTRIBUTOR' } });
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 8)}` } })).id;
  [managerKey, memberKey, outsiderKey] = await Promise.all([keyFor(managerId), keyFor(memberId), keyFor(outsiderId)]);
  // Two more Apps in ANOTHER organization, nobody here belongs to it: the other claimants. Ids chosen so that w.app sorts LAST.
  const tag = randomBytes(5).toString('hex');
  const otherOrg = await db.organization.create({ data: { name: `o-${tag}`, urn: `o-${tag}.test` } });
  otherAppId = `000-${generateId()}`; thirdAppId = `001-${generateId()}`;
  await db.app.create({ data: { id: otherAppId, organizationId: otherOrg.id, name: 'other', urn: `${otherOrg.urn}:other` } });
  await db.app.create({ data: { id: thirdAppId, organizationId: otherOrg.id, name: 'third', urn: `${otherOrg.urn}:third` } });
  legacy = `hrn:app:legacy-${tag}.test:old`;
  unclaimed = `hrn:app:legacy-none-${tag}.test:old`;
});

const AMBIGUOUS = 'AmbiguousLegacyUrnError';

describe('#8369 item 3: an ambiguous legacy App URN', () => {
  it('a manager of ONE claimant gets the ambiguity refusal on appGrants and createGrant, and nothing is listed or created', async () => {
    await claimedBy(w.appId, otherAppId);
    const a = await answers(managerKey, legacy);
    expect(refusalOf(a.list).code).toBe(AMBIGUOUS);
    expect(a.list.data?.appGrants ?? null).toBeNull();
    expect(refusalOf(a.create).code).toBe(AMBIGUOUS);
    expect(await grantCount()).toBe(0);
  });

  it('the same over MCP (amalit_create_grant): the ambiguity refusal, no grant', async () => {
    await claimedBy(w.appId, otherAppId);
    // The tool boundary rethrows a typed refusal to the SDK, as for every MCP door that meets an ambiguous reference: loud, no claimant in it.
    await expect(createOverMcp(managerId, legacy)).rejects.toThrow(/AMBIGUOUS_LEGACY_URN/);
    expect(await grantCount()).toBe(0);
    // The caller who manages none gets the tool's one not-manager answer, the same as for a URN no App claims.
    expect(await createOverMcp(outsiderId, legacy)).toBe(await createOverMcp(outsiderId, unclaimed));
  });

  it('a participant of one claimant gets the ambiguity refusal on grantActions and action', async () => {
    await claimedBy(w.appId, otherAppId);
    const a = await answers(memberKey, legacy);
    expect(refusalOf(a.actions).code).toBe(AMBIGUOUS);
    expect(refusalOf(a.action).code).toBe(AMBIGUOUS);
  });

  it('a caller the door admits at NO claimant gets exactly the unknown-App answer of a URN no App claims, on every door', async () => {
    await claimedBy(w.appId, otherAppId);
    for (const [who, key] of [['outsider', outsiderKey], ['member (manages nothing)', memberKey]] as const) {
      const amb = await answers(key, legacy);
      const none = await answers(key, unclaimed);
      // The member takes part in w.app, so the READ doors admit them; the manage doors do not.
      expect(amb.list, `${who} appGrants`).toEqual(none.list);
      expect(amb.create, `${who} createGrant`).toEqual(none.create);
      if (key === outsiderKey) {
        expect(amb.actions, `${who} grantActions`).toEqual(none.actions);
        expect(amb.action, `${who} action`).toEqual(none.action);
      }
    }
    expect((await answers(outsiderKey, legacy)).list.data.appGrants).toEqual({ total: 0, items: [] });
    expect(refusalOf((await answers(memberKey, legacy)).create).code).toBe('GRANT_NOT_MANAGER');
    expect((await answers(outsiderKey, legacy)).action.data.action).toBeNull();
  });

  it('a caller who manages ONE claimant is never answered as if that claimant were the match (the managed claimant sorts last)', async () => {
    await claimedBy(w.appId, otherAppId, thirdAppId);
    const a = await answers(managerKey, legacy);
    expect(refusalOf(a.list).code).toBe(AMBIGUOUS);
    expect(refusalOf(a.create).code).toBe(AMBIGUOUS);
    expect(await grantCount()).toBe(0);
  });

  it('the refusal names no claimant and counts none: two claimants and three give the same bytes, with no id, URN or number of an App in it', async () => {
    await claimedBy(w.appId, otherAppId);
    const two = refusalOf((await answers(managerKey, legacy)).list);
    await claimedBy(thirdAppId);
    const three = refusalOf((await answers(managerKey, legacy)).list);
    expect(three).toEqual(two);
    const text = JSON.stringify(two);
    for (const secret of [w.appId, otherAppId, thirdAppId, w.orgUrn, 'other', 'third']) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/\b[23]\b/);
  });

  it('control: ONE live claimant still resolves for its manager on appGrants, and createGrant over the legacy URN is unchanged', async () => {
    await claimedBy(w.appId);
    // The list is read before the create: `answers` fires them together, and the create of this row succeeds, so a create that
    // committed first made the list count its grant (#9952).
    const list = await gql(managerKey, LIST, { a: legacy });
    expect(list.errors).toBeUndefined();
    expect(list.data.appGrants.total).toBe(0);
    const create = await gql(managerKey, CREATE, { i: createInput(legacy) });
    expect(refusalOf(create).code).not.toBe(AMBIGUOUS);
    expect(create.errors).toBeUndefined();
    expect((await gql(managerKey, LIST, { a: legacy })).data.appGrants.total).toBe(1);
  });
});

describe('#8369 item 4: an App key reads no action list', () => {
  const appKeyCtx = (extra: Record<string, unknown> = {}) => ({ db, workerCredential: null, appId: w.appId, appKeyId: generateId(), roles: [], ...extra }) as unknown as Context;
  const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

  it('an App key gets the empty page and null, same as every other refusal', async () => {
    expect(await Q.grantActions(null, { appRef: w.appId }, appKeyCtx())).toEqual({ items: [], total: 0 });
    expect(await Q.action(null, { appRef: w.appId, ref: 'schedule.create' }, appKeyCtx())).toBeNull();
  });

  it('an App key that also names a participant is refused by name (the participation predicate alone would admit that person)', async () => {
    const ctx = appKeyCtx({ userId: memberId });
    expect(await Q.grantActions(null, { appRef: w.appId }, ctx)).toEqual({ items: [], total: 0 });
    expect(await Q.action(null, { appRef: w.appId, ref: 'schedule.create' }, ctx)).toBeNull();
    // Control: the same participant without the key reads the list.
    const person = { db, workerCredential: null, userId: memberId, roles: [] } as unknown as Context;
    expect((await Q.grantActions(null, { appRef: w.appId }, person)).total).toBeGreaterThan(0);
  });

  it('an App key over an ambiguous legacy URN is the empty page, not the ambiguity refusal', async () => {
    await claimedBy(w.appId, otherAppId);
    expect(await Q.grantActions(null, { appRef: legacy }, appKeyCtx())).toEqual({ items: [], total: 0 });
  });
});
