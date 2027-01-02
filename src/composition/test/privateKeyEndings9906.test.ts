/**
 * amalit-server#9906, slice B (cor:dmo:060:20; Xabat's ruling 4 and 6, conditions 8, 10 and 12): each way the key that reads its owner's
 * private memory ENDS, through the real door where one exists, and what the key answers afterwards on every surface.
 *
 * The endings are not a second set of checks beside the shared gate: the rule behind `personalKeyReach` reads the key's row and the App's and
 * the owner's rows on every request (slice A), so an ending is a change to one of those rows. Here each change is made by the door production
 * uses (End access, deleteApp, deleteUserAccount, a hand-over, an organization taking the App, a second member) and the key must then answer,
 * on every Query field and every MCP tool, as the ordinary key answers for a memory that never existed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppMember } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../mcp/server.js';
import { testableOf } from '../mcp/testableTools.js';
import { createEndUserAccessMutations } from '../../modules/platform/api/graphql/schema/resolvers.endUserAccess.js';
import { portalPersonCtx } from '../../modules/auth/test/portalPerson.js';
import { deleteUserAccount } from '../../modules/auth/controller/operations/deleteUser.js';
import { NODE_LOC, buildPrivateWorld, makeReadKey, probeGraphql, probeMcp, type PrivateWorld, type ReadKey } from './privateKeyProbe9906.js';

const Q = resolvers.Query as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const M = { ...(resolvers.Mutation as any), ...createEndUserAccessMutations(async () => {}) }; // eslint-disable-line @typescript-eslint/no-explicit-any
let w: PrivateWorld;
let admin: { id: string };

const reads = async (k: ReadKey) => {
  const byId = (await Q.memory(null, { ref: w.privateId }, k.ctx))?.id === w.privateId;
  const listed = (await Q.memories(null, {}, k.ctx)).items.some((m: { id: string }) => m.id === w.privateId);
  const viaMcp = (await testableOf(createMcpServerInstance(k.auth as never, () => undefined, null)).callToolText('amalit_get_node', { urn: `hrn:node:${w.privateUrn}:${NODE_LOC}` })).includes('content9906');
  return { byId, listed, viaMcp };
};
/** The key reads on all three of the common entrances, or on none; and once ended it answers as for a memory that never existed, everywhere. */
const expectReads = async (k: ReadKey) => expect(await reads(k)).toEqual({ byId: true, listed: true, viaMcp: true });
const expectEnded = async (k: ReadKey, whole = true) => {
  expect(await reads(k)).toEqual({ byId: false, listed: false, viaMcp: false });
  if (!whole) return;
  const answers = [...await probeGraphql(w, k.ctx), ...await probeMcp(w, k.auth as never)];
  expect(answers.filter((a) => a.leaked.length || a.differs.length)).toEqual([]);
};

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
  await cleanDb(db);
  w = await buildPrivateWorld();
  admin = await db.user.create({ data: { id: generateId(), handle: 'adm9906', email: 'adm9906@example.test', roles: ['ADMIN'] } });
}, 120000);

describe('#9906 B: the ways the key ends, by the door production uses', () => {
  it('a second member joins it ends; the member leaves, it returns (ruling 4)', async () => {
    const k = await makeReadKey(w);
    await expectReads(k);
    const other = await db.user.create({ data: { handle: `o${generateId().slice(-6)}` } });
    await createDbAppMember(db, w.appId, other.id, 'member');
    await expectEnded(k);
    // The member leaves through the door (removeAppMember), as the owner of the App removes them; the row is gone, not hand-deleted.
    expect(await M.removeAppMember({}, { appRef: w.appId, userRef: other.id }, await portalPersonCtx(db, w.ownerId))).toBe(true);
    expect(await db.appMember.findUnique({ where: { appId_userId: { appId: w.appId, userId: other.id } } })).toBeNull();
    await expectReads(k);
  }, 600000);

  it('the owner is suspended on this server by an administrator (#9738); the lift brings it back (ruling 6)', async () => {
    const k = await makeReadKey(w);
    await expectReads(k);
    await M.suspendUserHere({}, { userRef: w.ownerId, reason: 'abuse report' }, await portalPersonCtx(db, admin.id));
    await expectEnded(k);
    await M.liftUserSuspensionHere({}, { userRef: w.ownerId, reason: 'resolved' }, await portalPersonCtx(db, admin.id));
    await expectReads(k);
  }, 600000);

  it('End access on the owner: the key is revoked by the act and answers nothing afterwards (ruling 6, cor:aut:020:05)', async () => {
    const k = await makeReadKey(w);
    await expectReads(k);
    await M.endUserAccess({}, { userRef: w.ownerId, reason: 'lost laptop' }, await portalPersonCtx(db, admin.id));
    expect((await db.appKey.findUniqueOrThrow({ where: { id: k.id } })).revokedAt, 'End access revokes the key of an App the person owns').not.toBeNull();
    await expectEnded(k);
  }, 600000);

  it('the App is deleted by its owner', async () => {
    const k = await makeReadKey(w);
    await expectReads(k);
    await M.deleteApp({}, { ref: w.appId }, await portalPersonCtx(db, w.ownerId));
    await expectEnded(k);
  }, 600000);

  it('the App is uninstalled; reinstalled, the key reads again (the App is the same, so is its owner)', async () => {
    const k = await makeReadKey(w);
    expect(await M.uninstallApp({}, { ref: w.appId }, await portalPersonCtx(db, w.ownerId))).toBe(true);
    expect((await db.app.findUniqueOrThrow({ where: { id: w.appId } })).uninstalledAt).not.toBeNull();
    await expectEnded(k);
    expect(await M.reinstallApp({}, { ref: w.appId }, await portalPersonCtx(db, w.ownerId))).toBe(true);
    expect((await db.app.findUniqueOrThrow({ where: { id: w.appId } })).uninstalledAt).toBeNull();
    await expectReads(k);
  }, 600000);

  it('the App passes to another person: the key was made by someone who is no longer its owner', async () => {
    const k = await makeReadKey(w);
    const next = await db.user.create({ data: { handle: `n${generateId().slice(-6)}` } });
    // The new owner's own private memory in the App: the key, made by the previous owner, must not read it either (it is not its maker's).
    const nexts = await db.memory.create({ data: { id: generateId(), urn: `${w.privateUrn}-next`, name: 'next', class: 'private', userId: next.id, ownerUserId: next.id, appId: w.appId, userMemoryOfAgentId: w.agentId } });
    await db.app.update({ where: { id: w.appId }, data: { ownerUserId: next.id } });
    await expectEnded(k);
    expect((await Q.memory(null, { ref: nexts.id }, k.ctx))?.id ?? null, 'the new owner\'s private memory').toBeNull();
  }, 600000);

  it('an organization takes the App: it is no longer a person\'s own', async () => {
    const k = await makeReadKey(w);
    const org = await db.organization.create({ data: { id: generateId(), name: 'org9906', urn: 'org9906' } });
    await db.app.update({ where: { id: w.appId }, data: { ownerUserId: null, organizationId: org.id } });
    await expectEnded(k);
  }, 600000);

  it('the owner\'s account is deleted', async () => {
    const k = await makeReadKey(w);
    await expectReads(k);
    await deleteUserAccount(db, { targetUserId: w.ownerId, actorUserId: admin.id, reason: 'test of the ending' });
    await expectEnded(k);
  }, 600000);
});

describe('#9906 B: revocation is independent (condition 12)', () => {
  it('revoking this key leaves an ordinary key of the App working, and revoking the ordinary key leaves another reading key of the App reading', async () => {
    const reading = await makeReadKey(w);
    const ordinary = await makeReadKey(w, { prefix: 'hdr_app_', readsPrivateMemory: false });
    const canUse = async (k: ReadKey) => (await Q.apps(null, {}, k.ctx)).items?.length !== undefined;
    const owner = await portalPersonCtx(db, w.ownerId);
    expect(await M.revokeAppKey({}, { id: reading.id }, owner)).toBe(true);
    expect((await db.appKey.findUniqueOrThrow({ where: { id: reading.id } })).revokedAt).not.toBeNull();
    await expectEnded(reading, false);
    expect(await canUse(ordinary)).toBe(true);
    // No door un-revokes a key (a revocation is for good); the second half starts from a fresh reading key, and the ordinary key is revoked through its door.
    const again = await makeReadKey(w);
    expect(await M.revokeAppKey({}, { id: ordinary.id }, owner)).toBe(true);
    expect((await db.appKey.findUniqueOrThrow({ where: { id: ordinary.id } })).revokedAt).not.toBeNull(); // the return alone cannot tell a no-op from a revocation
    await expectReads(again);
  }, 600000);
});
