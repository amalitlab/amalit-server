/**
 * #8381 (from #8369 items 2 and 6; tests only, the code already complies):
 *
 *   Item 2 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, QCI A: "A platform admin still manages it"): a platform admin,
 *   no member of the organization, lists the grants of an organization's App through `appGrants` after the organization
 *   is soft-deleted, and reads their use notes, as on a live organization's App (#7044). The owner-member arm stops there
 *   (#5978); the platform-role arm does not.
 *
 *   Item 6 (hrn:node:hadronmemory.com:specs:cor:agt:050:11, cor:dmo:050:12, cor:acl:140:03, ruling 0259): an instructed
 *   `revokeGrant` that changes nothing writes no `app.credential-act` event. A grant that is already SPENT, EXPIRED or whose
 *   holder has gone keeps its first end, so the revoke is a no-op (`endGrant` reports `changed: false`). The already-revoked
 *   case is pinned in resolvers.grantManager3711.test.ts; the control below is the instructed revoke that does change something.
 *
 * Over real GraphQL POSTs, as the #3711 and #7632 door tests.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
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
/** holder: an org ADMIN who holds the seeded worker (user1). admin: platform ADMIN, in no organization (user2). */
let holderId: string; let adminId: string; let outsiderId: string;
let holderKey: string; let adminKey: string; let outsiderKey: string;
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

const TERMS = { target: 'logs', 'query-shape': 'counts' };
const NOTE = 'a use note: the App\'s content';
const past = (i: string) => raw(`${DB_NOW} - interval '${i}'`);
const ahead = (i: string) => raw(`${DB_NOW} + interval '${i}'`);
const RECORD = 'mutation($g:ID!,$v:JSON!,$d:String!){recordGrantUse(grantRef:$g,values:$v,detail:$d){uses}}';
const LIST = 'query($a:String!){appGrants(appRef:$a){total items{id state uses{total items{id detail}}}}}';
const REVOKE = 'mutation($r:ID!,$ins:ActInstructionInput){revokeGrant(ref:$r,instruction:$ins){id state revokedAt revokedByUserId holderDepartedAt}}';
const INSTRUCTION = { kind: 'LIVE_CHAT', ref: 'live-chat-8381' };

const grantRow = async (g: string) => (await db.$queryRawUnsafe<any[]>('SELECT * FROM grants WHERE id = $1', g))[0];
const revokes = (g: string) => db.$queryRawUnsafe<any[]>("SELECT * FROM grant_events WHERE grant_id = $1 AND action = 'REVOKE'", g);
const grantEvents = (g: string) => db.$queryRawUnsafe<any[]>('SELECT * FROM grant_events WHERE grant_id = $1 ORDER BY id', g);
const credentialActs = () => db.agentTeamEvent.findMany({ where: { appId: w.appId, type: 'app.credential-act' } });
const deleteOrg = () => db.organization.update({ where: { id: w.orgId }, data: { deletedAt: new Date() } });

/** An ACTIVE `prod.read` grant held by the seeded worker; `over` makes it spent, expired or holder-gone. */
function activeGrant(over: Record<string, unknown> = {}): Promise<string> {
  return insertGrantUnguarded(w, {
    user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS,
    activated_at: past('1 minute'), starts_at: past('1 minute'), expires_at: ahead('1 hour'), max_uses: null, ...over,
  });
}

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  holderId = w.userId;
  adminId = w.user2Id;
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 6)}` } })).id;
  // The holder manages the App as an org ADMIN (the instructed-revoke arm needs a holder who may); the platform admin is in no organization.
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: holderId, role: 'ADMIN' } });
  await db.user.update({ where: { id: adminId }, data: { roles: ['ADMIN'] } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: holderId } });
  workerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: holderId, workerId: w.workerId, agentId: w.agentId } })).id;
  [holderKey, adminKey, outsiderKey] = await Promise.all([keyFor(holderId), keyFor(adminId), keyFor(outsiderId)]);
});

describe('#8381 item 2: a platform admin lists a deleted organization\'s App\'s grants (cor:dmo:050:12, QCI A)', () => {
  it('after the soft delete the admin still lists the grants through appGrants, with their notes; the org ADMIN and an outsider get the empty answer', async () => {
    const g = await activeGrant();
    const recorded = await post(holderKey, workerSession, RECORD, { g, v: TERMS, d: NOTE });
    expect(recorded.errors, JSON.stringify(recorded.errors)).toBeUndefined();
    // The premise: the admin is in no organization, so only the platform role can admit them.
    expect(await db.orgMember.count({ where: { userId: adminId } })).toBe(0);
    // Baseline: while the organization is live its ADMIN lists the grant; the outsider never does.
    const live = await post(holderKey, null, LIST, { a: w.appId });
    expect(live.errors, JSON.stringify(live.errors)).toBeUndefined();
    expect(live.data.appGrants.items.map((i: any) => i.id)).toEqual([g]);
    await deleteOrg();

    const r = await post(adminKey, null, LIST, { a: w.appId });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.appGrants.total).toBe(1);
    expect(r.data.appGrants.items.map((i: any) => i.id)).toEqual([g]);
    // With the notes: on an organization's App the platform role gives 'content' (#7044; A4 in resolvers.grantRevokePlatformAdmin7632.test.ts),
    // and the organization's deletion changes nothing for that role (QCI: "A platform admin still manages it"; #8381 re-gate, option A).
    expect(r.data.appGrants.items[0].uses.total).toBe(1);
    expect(r.data.appGrants.items[0].uses.items.map((u: any) => u.detail)).toEqual([NOTE]);

    for (const key of [holderKey, outsiderKey]) {
      const other = await post(key, null, LIST, { a: w.appId });
      expect(other.errors, JSON.stringify(other.errors)).toBeUndefined();
      expect(other.data.appGrants).toEqual({ total: 0, items: [] });
    }
  });
});

describe('#8381 item 6: an instructed revoke of an already-ended grant writes no app.credential-act event (cor:agt:050:11, cor:acl:140:03)', () => {
  it('CONTROL: an instructed revoke of a live grant ends it and writes exactly one app.credential-act event', async () => {
    const g = await activeGrant();
    const r = await post(holderKey, workerSession, REVOKE, { r: g, ins: INSTRUCTION });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.revokeGrant).toMatchObject({ id: g, revokedByUserId: holderId });
    expect(await revokes(g)).toHaveLength(1);
    expect((await credentialActs()).map((e) => (e.payload as any).act)).toEqual(['grant.revoke']);
  });

  const ended: Array<[string, Record<string, unknown>, string]> = [
    ['SPENT (its uses reached max_uses)', { max_uses: 1, use_count: 1 }, 'SPENT'],
    ['EXPIRED (past expires_at)', { starts_at: past('2 hours'), activated_at: past('2 hours'), expires_at: past('1 minute') }, 'EXPIRED'],
    ['holder gone (holder_departed_at set)', { holder_departed_at: raw(DB_NOW) }, 'HOLDER_GONE'],
  ];
  for (const [label, over, state] of ended) {
    it(`${label}: the revoke succeeds, changes nothing, and writes no event of either kind`, async () => {
      const g = await activeGrant(over);
      const before = await grantRow(g);
      const eventsBefore = await grantEvents(g);
      const r = await post(holderKey, workerSession, REVOKE, { r: g, ins: INSTRUCTION });
      expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
      expect(r.data.revokeGrant).toMatchObject({ id: g, state, revokedAt: null, revokedByUserId: null });
      const after = await grantRow(g);
      expect(after.revoked_at).toBeNull();
      expect(after.revoked_by).toBeNull();
      expect(after).toEqual(before); // the whole row, updated_at included
      expect(await revokes(g)).toHaveLength(0);
      expect(await grantEvents(g)).toEqual(eventsBefore); // no grant event of any kind
      expect(await credentialActs()).toHaveLength(0);
    });
  }
});
