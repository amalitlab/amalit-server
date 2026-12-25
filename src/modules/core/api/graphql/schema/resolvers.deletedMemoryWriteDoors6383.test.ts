/**
 * #6383, acceptance 2 at the door (amended 2026-12-15, Vera): for the memory's owner, and for a caller with no access,
 * a node-addressed door answers a node of a SOFT-DELETED memory exactly as it answers a node that does not exist (same
 * code and message). A soft-deleted memory's nodes stay addressable by id (`resolveNodeRef` filters only the node's own
 * `deletedAt`; `deleteMemory` tombstones only the Memory row), so the door reaches the write gate with that memory.
 *
 *  - `updateNodeData`: the gate wrapped in `concealUnreadableNodeDenial`. Before #6383 the owner was admitted by the
 *    gate and refused later by the write core, with a different answer (MEMORY_NOT_FOUND), so this door told the owner
 *    the memory was gone. With the gate's `memoryWriteForbidden()` the wrapper conceals it as the door's not-found.
 *  - `createEdge`: checks the source memory's readability itself before the gate; a soft-deleted memory is readable by
 *    nobody, so it already answered as a missing source, and still does.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from './resolvers.helpers.js';
import { nodeMutations } from './resolvers.mutation.node.js';

const asUser = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

/** A door's refusal in a comparable shape: its code and message (or OK when it did not refuse). */
async function doorAnswer(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return 'OK';
  } catch (e) {
    const err = e as { extensions?: { code?: unknown }; code?: unknown; message: string };
    return { code: err.extensions?.code ?? err.code ?? null, message: err.message };
  }
}

let ownerId: string;
let strangerId: string;
let deadMemoryId: string;
let deadNodeId: string;
let liveNodeId: string;

const user = async (handle: string) =>
  (await db.user.create({ data: { id: generateId(), githubId: Math.floor(Math.random() * 1e9), githubUsername: `${handle}-${generateId()}`, roles: ['READER'] } })).id;
const memory = async (ownerUserId: string) =>
  (await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'm', urn: `d6383:${generateId()}`, ownerUserId } })).id;
const node = async (memoryId: string, loc: string) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x' } as never })).id;

beforeEach(async () => {
  await cleanDb(db);
  ownerId = await user('owner');
  strangerId = await user('stranger');
  deadMemoryId = await memory(ownerId);
  deadNodeId = await node(deadMemoryId, 'doomed');
  liveNodeId = await node(await memory(ownerId), 'kept');
});

const softDeleteMemory = () => db.memory.update({ where: { id: deadMemoryId }, data: { deletedAt: new Date() } });

describe('#6383 updateNodeData (a concealing door): a node of a soft-deleted memory answers as a missing node', () => {
  const update = (userId: string, nodeRef: string) => () =>
    nodeMutations.updateNodeData(null, { nodeRef, data: { k: 1 } }, asUser(userId));

  it('the owner is admitted while the memory is live', async () => {
    expect(await doorAnswer(update(ownerId, deadNodeId))).toBe('OK');
  });

  for (const [who, id] of [['the owner', () => ownerId], ['a caller with no access', () => strangerId]] as const) {
    it(`${who}: the same code and message as a node id that does not exist`, async () => {
      await softDeleteMemory();
      const missing = await doorAnswer(update(id(), generateId()));
      expect(missing).toMatchObject({ code: 'NODE_NOT_FOUND' });
      expect(await doorAnswer(update(id(), deadNodeId))).toEqual(missing);
      expect((await db.node.findUniqueOrThrow({ where: { id: deadNodeId } })).data, 'nothing written').toBeNull();
    });
  }
});

describe('#6383 createEdge (checks readability itself): a source in a soft-deleted memory answers as a missing source', () => {
  const create = (userId: string, sourceRef: string) => () =>
    nodeMutations.createEdge(null, { sourceRef, targetRef: liveNodeId, name: 'rel' }, asUser(userId));

  for (const [who, id] of [['the owner', () => ownerId], ['a caller with no access', () => strangerId]] as const) {
    it(`${who}: the same code and message as a source id that does not exist`, async () => {
      await softDeleteMemory();
      const missing = await doorAnswer(create(id(), generateId()));
      expect(missing).toMatchObject({ code: 'NODE_NOT_FOUND' });
      expect(await doorAnswer(create(id(), deadNodeId))).toEqual(missing);
      expect(await db.edge.count({ where: { sourceId: deadNodeId } }), 'no edge written').toBe(0);
    });
  }
});
