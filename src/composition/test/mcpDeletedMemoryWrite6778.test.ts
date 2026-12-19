/**
 * #6778 (cor:dmo:010:04, ruling 0195): the MCP write gate refuses a SOFT-DELETED memory before every arm, whoever the
 * caller is, and the node-id door of `hadron_create_edge` answers a node of such a memory exactly as it answers a node id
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

let orgId: string;
let adminId: string; // platform ADMIN
let ownerId: string; // owns the user-owned memory
let orgAdminId: string; // org ADMIN member, no platform role
let strangerId: string;
let orgMemoryId: string;
let ownedMemoryId: string;
let orgNodeId: string;
let ownedNodeId: string;
let liveNodeId: string;

const auth = (userId: string, roles: string[]): AuthContext => ({ userId, roles, clientId: `user:${userId}` }) as AuthContext;
const callers = (): Array<[string, AuthContext]> => [
  ['a platform ADMIN', auth(adminId, ['ADMIN'])],
  ['the memory owner', auth(ownerId, ['READER'])],
  ['an org ADMIN member', auth(orgAdminId, ['READER'])],
];

const user = async (handle: string, roles: ('ADMIN' | 'READER')[]) =>
  (await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e9), githubUsername: `${handle}-${generateId()}`, roles } })).id;
const node = async (memoryId: string, loc: string) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x' } as never })).id;
const softDelete = (id: string) => db.memory.update({ where: { id }, data: { deletedAt: new Date() } });

beforeEach(async () => {
  await cleanDb(db);
  adminId = await user('padmin', ['ADMIN']);
  ownerId = await user('owner', ['READER']);
  orgAdminId = await user('orgadmin', ['READER']);
  strangerId = await user('stranger', ['READER']);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'o6778', urn: `o6778-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdminId, role: 'ADMIN' } });
  orgMemoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'org', urn: `o6778:${generateId()}`, organizationId: orgId } })).id;
  ownedMemoryId = (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'own', urn: `u6778:${generateId()}`, ownerUserId: ownerId } })).id;
  orgNodeId = await node(orgMemoryId, 'doomed');
  ownedNodeId = await node(ownedMemoryId, 'doomed');
  liveNodeId = await node((await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'live', urn: `l6778:${generateId()}`, organizationId: orgId } })).id, 'kept');
});

describe('#6778 canWriteToMemory refuses a soft-deleted memory to every caller', () => {
  it('admits each caller while the memory is live (the pin is not vacuous)', async () => {
    expect(await canWriteToMemory(db, auth(adminId, ['ADMIN']), orgMemoryId, EXPLICIT)).toBe(true);
    expect(await canWriteToMemory(db, auth(orgAdminId, ['READER']), orgMemoryId, EXPLICIT)).toBe(true);
    expect(await canWriteToMemory(db, auth(ownerId, ['READER']), ownedMemoryId, EXPLICIT)).toBe(true);
  });

  for (const [who, caller] of callers()) {
    it(`${who}: refused on an org memory and on a user-owned memory once soft-deleted`, async () => {
      await softDelete(orgMemoryId);
      await softDelete(ownedMemoryId);
      expect(await canWriteToMemory(db, caller, orgMemoryId, EXPLICIT)).toBe(false);
      expect(await canWriteToMemory(db, caller, ownedMemoryId, EXPLICIT)).toBe(false);
      expect(await canWriteToMemory(db, caller, orgMemoryId)).toBe(false);
    });
  }

  it('the bulk gate agrees with the single gate', async () => {
    const liveMemoryId = (await db.node.findUniqueOrThrow({ where: { id: liveNodeId } })).memoryId;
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
  for (const [who, caller] of callers()) {
    it(`${who}`, async () => {
      await softDelete(orgMemoryId);
      await softDelete(ownedMemoryId);
      expect(await isMemoryHiddenFrom(caller, orgMemoryId, 'write')).toBe(true);
      expect(await isMemoryHiddenFrom(caller, ownedMemoryId, 'write')).toBe(true);
    });
  }
});

describe('#6778 hadron_create_edge by node id: a node of a soft-deleted memory answers as a node id that does not exist', () => {
  const run = (caller: AuthContext, sourceUrn: string) => addEdge({ sourceUrn, targetUrn: liveNodeId, name: 'rel', auth: caller });

  for (const [who, caller] of callers()) {
    it(`${who}: byte-for-byte the missing-id answer, and no edge written`, async () => {
      await softDelete(orgMemoryId);
      await softDelete(ownedMemoryId);
      const missing = await run(caller, generateId());
      expect(missing).toEqual({ error: 'Source node not found.' });
      expect(await run(caller, orgNodeId)).toEqual(missing);
      expect(await run(caller, ownedNodeId)).toEqual(missing);
      expect(await db.edge.count({ where: { sourceId: { in: [orgNodeId, ownedNodeId] } } }), 'no edge written').toBe(0);
    });
  }

  it('a caller with no access gets the same answer (no oracle on whether the memory exists)', async () => {
    await softDelete(orgMemoryId);
    const stranger = auth(strangerId, ['READER']);
    expect(await run(stranger, orgNodeId)).toEqual(await run(stranger, generateId()));
  });

  it('control: the same call on the live memory writes the edge', async () => {
    const result = await run(auth(adminId, ['ADMIN']), orgNodeId);
    expect(result).not.toHaveProperty('error');
    expect(await db.edge.count({ where: { sourceId: orgNodeId } })).toBe(1);
  });
});
