/**
 * #6778 (cor:dmo:010:04, ruling 0195): the MCP write gate refuses a SOFT-DELETED memory before every arm, whoever the
 * caller is, and the node-id door of `amalit_create_edge` answers a node of such a memory exactly as it answers a node id
 * that does not exist. #6768 closed the GraphQL half (`requireMemoryWriteAccess`); `canWriteToMemory`,
 * `filterWritableMemoryIds` and the write branch of `isMemoryHiddenFrom` did not read `Memory.deletedAt`.
 *
 * A soft-deleted memory's nodes stay addressable by id (`deleteMemory` tombstones only the Memory row), so the id door
 * reaches the gate with that memory.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { addEdge } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canWriteToMemory, filterWritableMemoryIds } from '../../modules/core/mcp/access-control.js';
import { isMemoryHiddenFrom } from '../../modules/core/mcp/urnResolution.js';

const EXPLICIT = { explicitRef: true } as const;

let adminId: string; // platform ADMIN
let ownerId: string; // owns the user-owned memory
let orgAdminId: string; // org ADMIN member, no platform role
let strangerId: string;
let orgMemoryId: string;
let ownedMemoryId: string;
/** Two nodes per memory: the source of the edge and a live target in the same memory (readable by whoever writes it). */
let orgNodeId: string;
let orgOtherNodeId: string;
let ownedNodeId: string;
let ownedOtherNodeId: string;
let liveMemoryId: string;
let liveNodeId: string;

const auth = (userId: string, roles: string[]): AuthContext => ({ userId, roles, clientId: `user:${userId}` }) as AuthContext;

/** A caller paired with a memory (and its two nodes) that caller CAN write while the memory is live. Built lazily: the ids
 * are assigned in beforeEach, so nothing here may be evaluated at collection time. */
interface Pair { who: string; caller: () => AuthContext; memory: () => string; source: () => string; target: () => string }
const pairs: Pair[] = [
  { who: 'a platform ADMIN', caller: () => auth(adminId, ['ADMIN']), memory: () => orgMemoryId, source: () => orgNodeId, target: () => orgOtherNodeId },
  { who: 'the memory owner', caller: () => auth(ownerId, ['READER']), memory: () => ownedMemoryId, source: () => ownedNodeId, target: () => ownedOtherNodeId },
  { who: 'an org ADMIN member', caller: () => auth(orgAdminId, ['READER']), memory: () => orgMemoryId, source: () => orgNodeId, target: () => orgOtherNodeId },
];

let githubSeq = 6_778_000;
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
  strangerId = await makeUser('stranger', ['READER']);
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'o6778', urn: `o6778-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdminId, role: 'ADMIN' } });
  orgMemoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'org', urn: `o6778:${generateId()}`, organizationId: orgId } })).id;
  ownedMemoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'own', urn: `u6778:${generateId()}`, ownerUserId: ownerId } })).id;
  orgNodeId = await makeNode(orgMemoryId, 'doomed');
  orgOtherNodeId = await makeNode(orgMemoryId, 'other');
  ownedNodeId = await makeNode(ownedMemoryId, 'doomed');
  ownedOtherNodeId = await makeNode(ownedMemoryId, 'other');
  liveMemoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'live', urn: `l6778:${generateId()}`, organizationId: orgId } })).id;
  liveNodeId = await makeNode(liveMemoryId, 'kept');
});

describe('#6778 canWriteToMemory refuses a soft-deleted memory to every caller', () => {
  for (const pair of pairs) {
    it(`${pair.who}: writes the memory while it is live, is refused once it is soft-deleted`, async () => {
      expect(await canWriteToMemory(db, pair.caller(), pair.memory(), EXPLICIT), 'live control').toBe(true);
      expect(await canWriteToMemory(db, pair.caller(), pair.memory()), 'live control, no explicit ref').toBe(true);
      await softDelete(pair.memory());
      expect(await canWriteToMemory(db, pair.caller(), pair.memory(), EXPLICIT)).toBe(false);
      expect(await canWriteToMemory(db, pair.caller(), pair.memory())).toBe(false);
    });
  }

  it('the bulk gate agrees with the single gate', async () => {
    expect([...await filterWritableMemoryIds(db, auth(adminId, ['ADMIN']), [orgMemoryId, liveMemoryId])].sort()).toEqual([orgMemoryId, liveMemoryId].sort());
    await softDelete(orgMemoryId);
    const writable = await filterWritableMemoryIds(db, auth(adminId, ['ADMIN']), [orgMemoryId, liveMemoryId]);
    expect([...writable]).toEqual([liveMemoryId]);
  });

  it('restoring the memory restores the write (the refusal is the tombstone, not a lasting state)', async () => {
    await softDelete(orgMemoryId);
    await db.memory.update({ where: { id: orgMemoryId }, data: { deletedAt: null } });
    expect(await canWriteToMemory(db, auth(adminId, ['ADMIN']), orgMemoryId, EXPLICIT)).toBe(true);
  });
});

describe('#6778 isMemoryHiddenFrom(write): a soft-deleted memory is hidden from every caller', () => {
  for (const pair of pairs) {
    it(`${pair.who}: not hidden while live, hidden once soft-deleted`, async () => {
      expect(await isMemoryHiddenFrom(pair.caller(), pair.memory(), 'write'), 'live control').toBe(false);
      await softDelete(pair.memory());
      expect(await isMemoryHiddenFrom(pair.caller(), pair.memory(), 'write')).toBe(true);
    });
  }
});

describe('#6778 amalit_create_edge by node id: a node of a soft-deleted memory answers as a node id that does not exist', () => {
  const run = (caller: AuthContext, sourceUrn: string, targetUrn: string) => addEdge({ sourceUrn, targetUrn, name: 'rel', auth: caller });

  for (const pair of pairs) {
    it(`${pair.who}: writes the edge while live; once the memory is deleted, byte-for-byte the missing-id answer and no edge`, async () => {
      const created = await run(pair.caller(), pair.source(), pair.target());
      expect(created, 'live control').not.toHaveProperty('error');
      expect(await db.edge.count({ where: { sourceId: pair.source() } })).toBe(1);
      await db.edge.deleteMany({ where: { sourceId: pair.source() } });

      await softDelete(pair.memory());
      const missing = await run(pair.caller(), generateId(), pair.target());
      expect(missing).toEqual({ error: 'Source node not found.' });
      expect(await run(pair.caller(), pair.source(), pair.target())).toEqual(missing);
      expect(await db.edge.count({ where: { sourceId: pair.source() } }), 'no edge written').toBe(0);
    });
  }

  it('a caller with no access gets the same answer (no oracle on whether the memory exists)', async () => {
    await softDelete(orgMemoryId);
    const stranger = auth(strangerId, ['READER']);
    expect(await run(stranger, orgNodeId, liveNodeId)).toEqual(await run(stranger, generateId(), liveNodeId));
  });
});
