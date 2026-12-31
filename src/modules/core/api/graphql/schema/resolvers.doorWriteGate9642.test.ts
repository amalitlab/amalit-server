/**
 * #9642 (BLIND F4 on amalit-server#9712): `writeNodeCore`'s `doorWriteGate` stands in for the memory write gate only for the question door,
 * and only for the one write that door judged. Any other use is a server fault, thrown before the gate it would replace runs: a door
 * other than the question door, a door that also conceals, or a target (memory, loc, node) other than this write's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/memoryOnly/resolvers.js';
import { writeNodeCore } from './resolvers.mutation.node.js';

let memoryId: string;
let otherMemoryId: string;
let ownerId: string;
const ctx = (): Context => ({ workerCredential: null, db, roles: [], userId: ownerId, clientId: `user:${ownerId}` });
const fields = (loc: string) => ({
  memoryId, loc, name: 'q', nodeType: 'info', content: 'c', description: null, contentType: null, alias: null, tags: [],
  llmModel: null, aiAgent: null, isLink: false, objectType: null, edges: [],
});

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'gate-org', urn: 'gate9642.test' } });
  ownerId = (await db.user.create({ data: { id: generateId(), githubId: 96420, githubUsername: 'gate-owner' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: ownerId, role: 'OWNER' } });
  memoryId = (await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'gate-a' }, ctx())).id;
  otherMemoryId = (await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'gate-b' }, ctx())).id;
});

describe('#9642 doorWriteGate: the question door\'s alone, for the write it judged', () => {
  const gate = (target: { memoryId: string; loc: string; nodeId?: string }) => {
    const authorize = vi.fn(async () => undefined);
    return { authorize, doorWriteGate: { kind: 'question' as const, target, authorize } };
  };
  const base = { ownerLimit: 'count-only' as const, sizeCeiling: 'skip' as const, authoring: { kind: 'platform' as const, record: 'question' as const } };

  it('the matching create passes through the door\'s own gate (the control)', async () => {
    const g = gate({ memoryId, loc: 'questions' });
    await writeNodeCore(fields('questions') as never, ctx(), 'create', { ...base, ownsKind: 'question', doorWriteGate: g.doorWriteGate } as never);
    expect(g.authorize).toHaveBeenCalled();
  });

  for (const [name, target, loc] of [
    ['another memory', () => ({ memoryId: otherMemoryId, loc: 'questions' }), 'questions'],
    ['another loc', () => ({ memoryId, loc: 'questions' }), 'elsewhere'],
    ['a node id on a create', () => ({ memoryId, loc: 'questions', nodeId: generateId() }), 'questions'],
  ] as const) {
    it(`a target naming ${name} is a server fault, and the door's gate never runs`, async () => {
      const g = gate(target());
      await expect(writeNodeCore(fields(loc) as never, ctx(), 'create', { ...base, ownsKind: 'question', doorWriteGate: g.doorWriteGate } as never))
        .rejects.toThrow(/doorWriteGate names another write/);
      expect(g.authorize).not.toHaveBeenCalled();
      expect(await db.node.count({ where: { memoryId: { in: [memoryId, otherMemoryId] } } })).toBe(0);
    });
  }

  it('an update must name its node, and the very node it updates', async () => {
    const node = await writeNodeCore(fields('questions') as never, ctx(), 'create', base as never) as { id: string };
    const other = await writeNodeCore(fields('other') as never, ctx(), 'create', base as never) as { id: string };
    for (const target of [{ memoryId, loc: 'questions' }, { memoryId, loc: 'questions', nodeId: other.id }]) {
      const g = gate(target);
      await expect(writeNodeCore({ ...fields('questions'), content: 'changed' } as never, ctx(), 'update',
        { ...base, ownsKind: 'question', targetNodeId: node.id, doorWriteGate: g.doorWriteGate } as never)).rejects.toThrow(/doorWriteGate names another write/);
      expect(g.authorize).not.toHaveBeenCalled();
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).content).toBe('c');
  });

  it('another door, or a door that conceals, cannot lend it', async () => {
    for (const extra of [{}, { ownsKind: 'chat' }, { ownsKind: 'question', concealUnreadable: { entity: 'memory', ref: memoryId } }]) {
      const g = gate({ memoryId, loc: 'questions' });
      await expect(writeNodeCore(fields('questions') as never, ctx(), 'create', { ...base, ...extra, doorWriteGate: g.doorWriteGate } as never))
        .rejects.toThrow(/question door's alone/);
      expect(g.authorize).not.toHaveBeenCalled();
    }
  });
});
