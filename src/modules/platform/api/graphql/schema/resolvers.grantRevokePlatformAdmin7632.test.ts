/**
 * #7632 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, QNL: "They may still revoke a grant or a key scope";
 * hrn:node:hadronmemory.com:specs:cor:acl:140:05, Revoke: "whoever manages the App"): a platform admin acting as themselves
 * revokes a grant on a person's App without being a participant, installed or uninstalled. Nothing else opens: the revoke
 * hands the grant back with no uses (a use note is the App's content, #6518 / #194186), and an App key, a run, an
 * impersonated session, the admin's worker session (QMD: platform-admin powers stay with the person) and a non-manager
 * get the one GRANT_NOT_MANAGER an unknown grant gets. Over real GraphQL POSTs, as #6518's door tests.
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
import { grantManageMutations } from './resolvers.grantManage.js';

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
/** owner: the person whose App it becomes (user1, drives the seeded worker). admin: platform ADMIN, no part in the App. */
let ownerId: string; let adminId: string; let outsiderId: string;
let ownerKey: string; let adminKey: string; let outsiderKey: string;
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
const answer = (r: any): string => `${code(r)}|${r.errors?.[0]?.message}`;

const USE_FIELDS = 'total items{id detail}';
const RECORD = 'mutation($g:ID!,$v:JSON!,$d:String!){recordGrantUse(grantRef:$g,values:$v,detail:$d){uses}}';
const REVOKE = `mutation($r:ID!){revokeGrant(ref:$r){id revokedAt revokedByUserId allows uses{${USE_FIELDS}}}}`;
const BLANK = `mutation($e:ID!){blankGrantUseNote(eventId:$e){id}}`;
const TERMS = { target: 'logs', 'query-shape': 'counts' };
const NOTE = 'oops: the token is hdr_secret_do_not_keep';
const past = (i: string) => raw(`${DB_NOW} - interval '${i}'`);
const ahead = (i: string) => raw(`${DB_NOW} + interval '${i}'`);
const grantRow = async (g: string) => (await db.$queryRawUnsafe<any[]>('SELECT * FROM grants WHERE id = $1', g))[0];
const revokes = (g: string) => db.$queryRawUnsafe<any[]>("SELECT * FROM grant_events WHERE grant_id = $1 AND action = 'REVOKE'", g);
const useIds = async (g: string) => (await db.$queryRawUnsafe<any[]>("SELECT id FROM grant_events WHERE grant_id = $1 AND action = 'USE'", g)).map((e) => e.id as string);

/** An ACTIVE `prod.read` grant held by the seeded worker, with one recorded use carrying a note (the App's content). */
async function grantWithNote(): Promise<string> {
  const g = await insertGrantUnguarded(w, {
    user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS,
    activated_at: past('1 minute'), starts_at: past('1 minute'), expires_at: ahead('1 hour'), max_uses: null,
  });
  const r = await post(ownerKey, workerSession, RECORD, { g, v: TERMS, d: NOTE });
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return g;
}
/** The App becomes the owner's own (a person's App). */
const toPersonsApp = () => db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: ownerId } });

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  ownerId = w.userId;
  adminId = w.user2Id;
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 6)}` } })).id;
  // The owner is an Org member only so the use can be recorded while the App is still the Org's; the admin is never one.
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: ownerId, role: 'CONTRIBUTOR' } });
  await db.user.update({ where: { id: adminId }, data: { roles: ['ADMIN'] } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: ownerId } });
  workerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: ownerId, workerId: w.workerId, agentId: w.agentId } })).id;
  [ownerKey, adminKey, outsiderKey] = await Promise.all([keyFor(ownerId), keyFor(adminId), keyFor(outsiderId)]);
});

describe('#7632: a platform admin revokes a grant on a person\'s App (cor:dmo:050:12, cor:acl:140:05)', () => {
  /** Red on main: resolveTaskActor asks participation, which the platform role does not give on a person's App. */
  it('A1: the admin, no participant, revokes on an installed person\'s App: stamped, one REVOKE event naming them, and no uses handed back', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    const r = await post(adminKey, null, REVOKE, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.revokeGrant).toMatchObject({ id: g, allows: false, revokedByUserId: adminId });
    expect(r.data.revokeGrant.revokedAt).not.toBeNull();
    // The build condition (cor:acl:140:05): the revoked grant is handed back to a caller who may not read its uses, so none are listed.
    expect(r.data.revokeGrant.uses).toEqual({ total: 0, items: [] });
    expect(JSON.stringify(r)).not.toContain('hdr_secret');
    expect((await grantRow(g)).revoked_by).toBe(adminId);
    const ev = await revokes(g);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ actor_user_id: adminId, worker_id: null, session_id: null });
  });

  it('A2: the same on an UNINSTALLED person\'s App (#4167: the manager arm revokes there too)', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
    const r = await post(adminKey, null, REVOKE, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.revokeGrant.uses).toEqual({ total: 0, items: [] });
    expect((await grantRow(g)).revoked_by).toBe(adminId);
    expect(await revokes(g)).toHaveLength(1);
  });

  it('A3: a second revoke changes nothing: still one REVOKE event', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    expect((await post(adminKey, null, REVOKE, { r: g })).errors).toBeUndefined();
    const again = await post(adminKey, null, REVOKE, { r: g });
    expect(again.errors, JSON.stringify(again.errors)).toBeUndefined();
    expect(await revokes(g)).toHaveLength(1);
  });

  it('A4 CONTROL: on an organization\'s App the admin, no Org member, revokes too, and reads the uses there (#7044: the role gives content)', async () => {
    const g = await grantWithNote();
    const r = await post(adminKey, null, REVOKE, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.revokeGrant.uses.total).toBe(1);
    expect((await grantRow(g)).revoked_by).toBe(adminId);
  });

  it('A5 CONTROL: the App\'s owner still revokes as before, and reads the uses', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    const r = await post(ownerKey, null, REVOKE, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.revokeGrant.uses.total).toBe(1);
  });
});

describe('#7632: what stays refused on a person\'s App, each the one answer an unknown grant gets', () => {
  it('R1: a non-manager and an unknown grant get the same GRANT_NOT_MANAGER, byte-identical; nothing is revoked', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    const refused = await post(outsiderKey, null, REVOKE, { r: g });
    const unknownToAdmin = await post(adminKey, null, REVOKE, { r: generateId() });
    const unknownToOutsider = await post(outsiderKey, null, REVOKE, { r: generateId() });
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect(new Set([answer(refused), answer(unknownToAdmin), answer(unknownToOutsider)]).size).toBe(1);
    expect((await grantRow(g)).revoked_at).toBeNull();
  });

  it('R2: the admin as a run, as an App key and through an impersonated session gets the one answer; the same person context revokes', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    const person = { db, userId: adminId, roles: ['ADMIN'] };
    const unknown = await grantManageMutations.revokeGrant(null, { ref: generateId() }, person as never).catch((e) => e);
    for (const ctx of [
      { ...person, clientId: 'run:some-run' },
      { db, appKeyId: 'some-key', appId: w.appId, roles: ['ADMIN'] },
      { ...person, impersonation: { userId: ownerId } },
    ]) {
      const e = await grantManageMutations.revokeGrant(null, { ref: g }, ctx as never).catch((x) => x);
      expect(e).toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
      expect(e.message).toBe(unknown.message);
    }
    expect((await grantRow(g)).revoked_at).toBeNull();
    const ok = await grantManageMutations.revokeGrant(null, { ref: g }, person as never);
    expect(ok.id).toBe(g);
    expect((await grantRow(g)).revoked_by).toBe(adminId);
  });

  it('R3: the admin through a worker session gets the one answer (QMD: platform-admin powers stay with the person)', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: adminId } });
    const adminSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: adminId, workerId: w.workerId, agentId: w.agentId } })).id;
    const refused = await post(adminKey, adminSession, REVOKE, { r: g });
    const unknown = await post(adminKey, adminSession, REVOKE, { r: generateId() });
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect(answer(refused)).toBe(answer(unknown));
    expect((await grantRow(g)).revoked_at).toBeNull();
  });

  it('R3b: the admin\'s context naming a worker session row, with a valid instruction, gets the one answer (QMD: the person gate reads the row, so the instructed arm never carries the platform role)', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: adminId } }); // the instructed arm's holder check passes
    const adminWorkerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: adminId, workerId: w.workerId, agentId: w.agentId } })).id;
    const person = { db, userId: adminId, roles: ['ADMIN'] };
    const unknown = await grantManageMutations.revokeGrant(null, { ref: generateId() }, person as never).catch((e) => e);
    const instruction = { kind: 'LIVE_CHAT' as const, ref: 'live-chat-1' };
    const e = await grantManageMutations.revokeGrant(null, { ref: g, instruction }, { ...person, sessionId: adminWorkerSession } as never).catch((x) => x);
    expect(e).toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect(e.message).toBe(unknown.message);
    expect((await grantRow(g)).revoked_at).toBeNull();
  });

  it('R4: the admin still may not blank a use note there (content): the one answer, the note kept', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    const [use] = await useIds(g);
    const refused = await post(adminKey, null, BLANK, { e: use });
    const unknown = await post(adminKey, null, BLANK, { e: generateId() });
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect(answer(refused)).toBe(answer(unknown));
    expect((await db.$queryRawUnsafe<any[]>('SELECT detail FROM grant_events WHERE id = $1', use))[0].detail).toBe(NOTE);
  });

  it('R5: a deleted person\'s App answers the admin as an unknown grant', async () => {
    const g = await grantWithNote();
    await toPersonsApp();
    await db.app.update({ where: { id: w.appId }, data: { deletedAt: new Date() } });
    const refused = await post(adminKey, null, REVOKE, { r: g });
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect(answer(refused)).toBe(answer(await post(adminKey, null, REVOKE, { r: generateId() })));
    expect((await grantRow(g)).revoked_at).toBeNull();
  });
});
