/**
 * #7243 (cor:dmo:010:04, cor:api:140:00): the shared MCP memory READ gate refuses a SOFT-DELETED memory as not-found,
 * whoever the caller is: the memory's owner and a platform ADMIN included. `canReadMemory`, `filterReadableMemoryIds`
 * and the row gate they share (`canReadMemoryRow`) did not read `Memory.deletedAt`, so every arm that does not go
 * through the access map (which already drops deleted rows) admitted a deleted memory: the owner arm of a user-owned
 * memory, the strict owner of a free-standing personal memory, and the platform role's shortcut. The share-grantee arm
 * (#6352, `granteeShareAccess`) does not read `deletedAt` either, so the gate's refusal is the only thing that refuses a
 * `reader` grantee of a deleted personal memory: it is pinned here too (SECURITY P3 on #7303).
 *
 * The first door this reaches is `amalit_create_edge`'s TARGET: a node of a deleted memory stays addressable by id
 * (`deleteMemory` tombstones only the Memory row), and the target check is the read gate. It must answer exactly as a
 * target id that does not exist. The write half (the source) is #6778.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { addEdge } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, filterReadableMemoryIds } from '../../modules/core/mcp/access-control.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';

const EXPLICIT = { explicitRef: true } as const;

let adminId: string; // platform ADMIN, no membership
let ownerId: string; // owns the user-owned memories
let orgAdminId: string; // org ADMIN member, no platform role
let orgId: string;
let orgMemoryId: string;
let orgSourceId: string; // a node in a LIVE org memory: the edge source for the admin and the org admin
let doomedOrgMemoryId: string;
let doomedOrgNodeId: string;
let ownedMemoryId: string;
let ownedSourceId: string; // a node in the owner's LIVE memory: the owner's edge source
let doomedOwnedMemoryId: string;
let doomedOwnedNodeId: string;
let doomedPersonalMemoryId: string;
let doomedPersonalNodeId: string;
let granteeId: string; // holds a `reader` MemoryShare on the owner's free-standing personal memory
let granteeMemoryId: string;
let granteeSourceId: string; // a node in the grantee's own LIVE memory: the grantee's edge source

const auth = (userId: string, roles: string[]): AuthContext => ({ userId, roles, clientId: `user:${userId}` }) as AuthContext;
/** The share arm admits only a person acting as themselves (#6352 `actsAsThemselves`): a sign-in credential. */
const signedIn = (userId: string): AuthContext => ({ ...auth(userId, ['READER']), signInCredential: true }) as AuthContext;

/** A caller paired with a memory it CAN read while the memory is live, and a live source node it can write an edge from.
 * Built lazily: the ids are assigned in beforeEach. */
interface Pair { who: string; caller: () => AuthContext; memory: () => string; target: () => string; source: () => string; live: () => string }
const pairs: Pair[] = [
  { who: 'a platform ADMIN', caller: () => auth(adminId, ['ADMIN']), memory: () => doomedOrgMemoryId, target: () => doomedOrgNodeId, source: () => orgSourceId, live: () => orgMemoryId },
  { who: 'the owner of a user-owned memory', caller: () => auth(ownerId, ['READER']), memory: () => doomedOwnedMemoryId, target: () => doomedOwnedNodeId, source: () => ownedSourceId, live: () => ownedMemoryId },
  { who: 'the owner of a free-standing personal memory', caller: () => auth(ownerId, ['READER']), memory: () => doomedPersonalMemoryId, target: () => doomedPersonalNodeId, source: () => ownedSourceId, live: () => ownedMemoryId },
  { who: 'an org ADMIN member', caller: () => auth(orgAdminId, ['READER']), memory: () => doomedOrgMemoryId, target: () => doomedOrgNodeId, source: () => orgSourceId, live: () => orgMemoryId },
  { who: 'a `reader` share grantee of a personal memory', caller: () => signedIn(granteeId), memory: () => doomedPersonalMemoryId, target: () => doomedPersonalNodeId, source: () => granteeSourceId, live: () => granteeMemoryId },
];

let githubSeq = 7_243_000;
const makeUser = async (handle: string, roles: ('ADMIN' | 'READER')[]) =>
  (await db.user.create({ data: { id: generateId(), githubId: githubSeq++, githubUsername: `${handle}-${generateId()}`, roles } })).id;
const makeNode = async (memoryId: string, loc: string) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x' } })).id;
const softDelete = (id: string) => db.memory.update({ where: { id }, data: { deletedAt: new Date() } });

beforeEach(async () => {
  await cleanDb(db);
  adminId = await makeUser('padmin', ['ADMIN']);
  ownerId = await makeUser('owner', ['READER']);
  orgAdminId = await makeUser('orgadmin', ['READER']);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'o7243', urn: `o7243-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdminId, role: 'ADMIN' } });
  const orgMemory = (name: string) =>
    db.memory.create({ data: { id: generateId(), class: 'knowledge', name, urn: `o7243:${generateId()}`, organizationId: orgId } });
  orgMemoryId = (await orgMemory('live')).id;
  orgSourceId = await makeNode(orgMemoryId, 'source');
  doomedOrgMemoryId = (await orgMemory('doomed')).id;
  doomedOrgNodeId = await makeNode(doomedOrgMemoryId, 'target');
  const ownedMemory = (name: string) =>
    db.memory.create({ data: { id: generateId(), class: 'knowledge', name, urn: `u7243:${generateId()}`, ownerUserId: ownerId } });
  ownedMemoryId = (await ownedMemory('live')).id;
  ownedSourceId = await makeNode(ownedMemoryId, 'source');
  doomedOwnedMemoryId = (await ownedMemory('doomed')).id;
  doomedOwnedNodeId = await makeNode(doomedOwnedMemoryId, 'target');
  doomedPersonalMemoryId = (await db.memory.create({
    data: { id: generateId(), class: 'personal', name: 'mine', urn: `p7243:${generateId()}`, userId: ownerId, ownerUserId: ownerId },
  })).id;
  doomedPersonalNodeId = await makeNode(doomedPersonalMemoryId, 'target');
  granteeId = await makeUser('grantee', ['READER']);
  granteeMemoryId = (await db.memory.create({
    data: { id: generateId(), class: 'knowledge', name: 'grantee', urn: `g7243:${generateId()}`, ownerUserId: granteeId },
  })).id;
  granteeSourceId = await makeNode(granteeMemoryId, 'source');
  await db.memoryShare.create({ data: { memoryId: doomedPersonalMemoryId, granteeId, grantorId: ownerId, role: 'reader' } });
});

describe('#7243 canReadMemory refuses a soft-deleted memory to every caller', () => {
  for (const pair of pairs) {
    it(`${pair.who}: reads the memory while it is live, is refused once it is soft-deleted`, async () => {
      expect(await canReadMemory(db, pair.caller(), pair.memory(), EXPLICIT), 'live control').toBe(true);
      expect(await canReadMemory(db, pair.caller(), pair.memory()), 'live control, no explicit ref').toBe(true);
      await softDelete(pair.memory());
      expect(await canReadMemory(db, pair.caller(), pair.memory(), EXPLICIT)).toBe(false);
      expect(await canReadMemory(db, pair.caller(), pair.memory())).toBe(false);
    });
  }

  it('restoring the memory restores the read (the refusal is the tombstone, not a lasting state)', async () => {
    await softDelete(doomedOwnedMemoryId);
    await db.memory.update({ where: { id: doomedOwnedMemoryId }, data: { deletedAt: null } });
    expect(await canReadMemory(db, auth(ownerId, ['READER']), doomedOwnedMemoryId, EXPLICIT)).toBe(true);
  });
});

describe('#7243 filterReadableMemoryIds decides as canReadMemory does', () => {
  for (const pair of pairs) {
    it(`${pair.who}: the batch drops the deleted memory and keeps the live one, agreeing with the point gate`, async () => {
      const live = pair.live();
      const ids = [pair.memory(), live];
      expect([...await filterReadableMemoryIds(db, pair.caller(), ids)].sort(), 'live control').toEqual([...ids].sort());
      await softDelete(pair.memory());
      const batch = await filterReadableMemoryIds(db, pair.caller(), ids);
      expect([...batch]).toEqual([live]);
      for (const id of ids) expect(batch.has(id), `point and batch agree on ${id === live ? 'live' : 'deleted'}`).toBe(await canReadMemory(db, pair.caller(), id));
    });
  }
});

describe('#7243 amalit_create_edge: a target in a soft-deleted memory answers as a target id that does not exist', () => {
  const run = (caller: AuthContext, sourceUrn: string, targetUrn: string) => addEdge({ sourceUrn, targetUrn, name: 'rel', auth: caller });

  for (const pair of pairs) {
    it(`${pair.who}: writes the edge while the target is live; once its memory is deleted, the missing-target answer and no edge`, async () => {
      const created = await run(pair.caller(), pair.source(), pair.target());
      expect(created, 'live control').not.toHaveProperty('error');
      expect(await db.edge.count({ where: { sourceId: pair.source() } })).toBe(1);
      await db.edge.deleteMany({ where: { sourceId: pair.source() } });

      await softDelete(pair.memory());
      const missing = await run(pair.caller(), pair.source(), generateId());
      expect(missing).toEqual({ error: 'Edge target not found' });
      expect(await run(pair.caller(), pair.source(), pair.target())).toEqual(missing);
      expect(await db.edge.count({ where: { sourceId: pair.source() } }), 'no edge written').toBe(0);
    });
  }
});

// The read-grant arms (#5321): an App that acts with no person behind it (a pure App key, a userless run) reads a memory
// outside its own through a live `memory.read` grant. The gate judges the tombstone before that arm too (#7243), so a deleted
// memory the grant still names is refused.
describe('#7243 the read-grant arms refuse a soft-deleted memory the grant still names', () => {
  let keyAuth: AuthContext;
  let runAuth: AuthContext;

  beforeEach(async () => {
    await upsertPlatformActions(db);
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'App', urn: `o7243-app-${generateId()}` } as never });
    const keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k7243' } })).id;
    await db.$executeRawUnsafe(
      `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, $3, $4)`, generateId(), keyId, 'grant:read', orgAdminId);
    await insertGrantUnguarded({ appId: app.id, userId: orgAdminId } as World, {
      user_id: null, grantee_app_id: app.id, issuer_user_id: orgAdminId, action: 'memory.read', action_values: { memory: doomedOrgMemoryId },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: orgAdminId,
    } as never);
    keyAuth = { workerCredential: null, appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext;
    runAuth = { workerCredential: null, appId: app.id, roles: [], clientId: 'run:r7243' } as AuthContext;
  });

  for (const [who, caller] of [['a pure App key', () => keyAuth], ['a userless run', () => runAuth]] as const) {
    it(`${who}: reads the granted memory while it is live, is refused once it is soft-deleted (point and batch)`, async () => {
      expect(await canReadMemory(db, caller(), doomedOrgMemoryId, EXPLICIT), 'live control').toBe(true);
      expect(await canReadMemory(db, caller(), doomedOrgMemoryId), 'live control, no explicit ref').toBe(true);
      expect([...await filterReadableMemoryIds(db, caller(), [doomedOrgMemoryId])], 'live control, batch').toEqual([doomedOrgMemoryId]);
      await softDelete(doomedOrgMemoryId);
      expect(await canReadMemory(db, caller(), doomedOrgMemoryId, EXPLICIT)).toBe(false);
      expect(await canReadMemory(db, caller(), doomedOrgMemoryId)).toBe(false);
      expect([...await filterReadableMemoryIds(db, caller(), [doomedOrgMemoryId])]).toEqual([]);
    });
  }
});

// The install-memory arm (#2044, #7916): the content of an install memory is read by its live App's participants. The
// memory can be soft-deleted while that App stays live, and the point gate's audience (`installedRow.audience`) does not
// read `deletedAt`, so the gate's tombstone line is the only thing that refuses a participant there. The batch's read set
// (`installedRow.readable`) filters deleted rows itself as well, so the batch holds with either one.
describe('#7243 the install-memory arm refuses a soft-deleted memory to a participant of its live App', () => {
  let participant: AuthContext;
  let appId: string;
  let installId: string;

  beforeEach(async () => {
    const agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'Agent', urn: `o7243-agent-${generateId()}` } })).id;
    appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'App', urn: `o7243-app-${generateId()}` } as never })).id;
    await db.appAgent.create({ data: { appId, agentId } });
    installId = (await db.memory.create({ data: {
      id: generateId(), class: 'system', name: 'install', urn: `o7243:${generateId()}`, organizationId: orgId,
      appId, installOfAgentId: agentId, isInstallMemory: true,
    } })).id;
    const userId = await makeUser('participant', ['READER']);
    await db.appMember.create({ data: { appId, userId, role: 'READER' } });
    participant = auth(userId, ['READER']);
  });

  it('a participant: reads it while it is live, is refused once it is soft-deleted (point and batch), the App still live', async () => {
    expect(await canReadMemory(db, participant, installId, EXPLICIT), 'live control').toBe(true);
    expect(await canReadMemory(db, participant, installId), 'live control, no explicit ref').toBe(true);
    expect([...await filterReadableMemoryIds(db, participant, [installId])], 'live control, batch').toEqual([installId]);
    await softDelete(installId);
    expect(await db.app.findUniqueOrThrow({ where: { id: appId }, select: { deletedAt: true, uninstalledAt: true } }), 'the App stays live')
      .toEqual({ deletedAt: null, uninstalledAt: null });
    expect(await canReadMemory(db, participant, installId, EXPLICIT)).toBe(false);
    expect(await canReadMemory(db, participant, installId)).toBe(false);
    expect([...await filterReadableMemoryIds(db, participant, [installId])]).toEqual([]);
  });
});
