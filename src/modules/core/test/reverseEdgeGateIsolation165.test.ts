/**
 * hadron-internal#165 (SEC F1, SEC F2): each surface's gate on an EARLIER link (`edgeMemoriesReadable`) decides on its own.
 * `edgeQueries.edge` calls the same function inside its module, so replacing the export changes only the ask about the
 * earlier link, never the read of the reverse link that is named. Mutant: a surface's call returns true (or is dropped): the
 * "refuses" pin of that surface goes red. Only a call that removed the earlier link lets this gate decide: a link that is
 * still live is also judged by the duplicate rule, with the real gate, before the advice is named.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { graphqlReverseEdgeWarnings } from '../api/graphql/schema/resolvers.mutation.node.js';
import { mcpReverseEdgeWarnings } from '../mcp/edgeWriters.js';
import type { WrittenLink } from '../lib/reverseEdgeWarning.js';

type Memories = { edge: string; source: string; target: string };
const gate = vi.hoisted(() => ({ calls: [] as Memories[], answer: null as null | boolean }));
vi.mock('../api/graphql/schema/resolvers.query.edge.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/graphql/schema/resolvers.query.edge.js')>();
  return {
    ...original,
    edgeMemoriesReadable: async (ctx: Parameters<typeof original.edgeMemoriesReadable>[0], memories: Memories) => {
      gate.calls.push(memories);
      return gate.answer ?? original.edgeMemoriesReadable(ctx, memories);
    },
  };
});

let userId: string;
let memoryId: string;
let heldMemoryId: string;
let aId: string;
let bId: string;
let written: WrittenLink;

const memory = async (orgId: string, name: string) => (await db.memory.create({ data: { id: generateId(), name, urn: `g165-${generateId()}.example:${name}`, class: 'knowledge', organizationId: orgId } })).id;
const nodeIn = async (memId: string, loc: string) => (await db.node.create({ data: { id: generateId(), memoryId: memId, loc, name: loc } })).id;

beforeEach(async () => {
  await cleanDb(db);
  gate.calls.length = 0;
  gate.answer = null;
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'g165', urn: `g165-${generateId().slice(-8)}` } })).id;
  userId = (await db.user.create({ data: { id: generateId(), handle: `g165-${generateId().slice(-8)}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
  memoryId = await memory(orgId, 'main');
  heldMemoryId = await memory(orgId, 'held');
  aId = await nodeIn(memoryId, 'n:a');
  bId = await nodeIn(memoryId, 'n:b');
  // The reverse link a→b, which the advice names; the earlier link b→a the node held is gone (the call replaced it).
  await db.edge.create({ data: { id: generateId(), memoryId, sourceId: aId, targetId: bId, loc: 'n:a:r:n:b', name: 'r' } });
  written = { sourceId: bId, targetId: aId, name: 'r', memoryId, loc: 'n:b:r:n:a', heldIn: [heldMemoryId] };
});

const ctx = (): Context => ({ workerCredential: null, db, roles: [], userId, clientId: `user:${userId}` } as Context);
const auth = () => ({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}` }) as never;
const surfaces: Array<[string, (links: WrittenLink[]) => Promise<Array<{ code: string }>>]> = [
  ['GraphQL (SEC F2)', (links) => graphqlReverseEdgeWarnings(ctx(), links)],
  ['MCP (SEC F1)', (links) => mcpReverseEdgeWarnings(auth(), links)],
];

describe.each(surfaces)('hadron-internal#165 %s asks its edge-memory gate about the earlier link', (_label, advise) => {
  it('refused: the link is new, so the reverse link is advised; the gate was asked about the held memory', async () => {
    gate.answer = false;
    expect((await advise([written])).map(w => w.code)).toEqual(['edge.create.reverse-exists']);
    expect(gate.calls).toContainEqual({ edge: heldMemoryId, source: memoryId, target: memoryId });
  });

  it('admitted: the link is not new, so no advice', async () => {
    gate.answer = true;
    expect(await advise([written])).toEqual([]);
  });
});
