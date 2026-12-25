/**
 * memoryEdges lists only edges whose far end the caller may also read: the same rule Edge.target applies (#781, see
 * resolvers.edgeEndpointGate.test.ts). An edge row carries the raw id of its target node, so a row whose target sits in
 * a memory the caller cannot read is left out, and `total` counts only the rows that are returned.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { memoryQueries } from './resolvers.query.memory.js';
import type { Context } from './resolvers.helpers.js';

const memoryEdges = (args: Record<string, unknown>, c: Context) => (memoryQueries as any).memoryEdges(null, args, c);
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let reader: { id: string }; // member of org A only
let both: { id: string }; // member of org A and org B
let memA: { id: string };
let memB: { id: string }; // org B, ORGANIZATION visibility: reader cannot read it
let memBPublic: { id: string }; // org B, PUBLIC knowledge: reader can read it
let a1: { id: string };
let a2: { id: string };
let b1: { id: string };
let p1: { id: string };

async function edge(loc: string, sourceId: string, targetId: string) {
  return db.edge.create({ data: { id: generateId(), memoryId: memA.id, loc, name: loc, sourceId, targetId } as any });
}

beforeEach(async () => {
  vi.stubEnv('GRAPH_VIEW_DISABLED', 'false');
  await cleanDb(db);
  const orgA = await db.organization.create({ data: { id: generateId(), name: 'meA', urn: `meA-${Date.now()}` } });
  const orgB = await db.organization.create({ data: { id: generateId(), name: 'meB', urn: `meB-${Date.now()}` } });
  reader = await db.user.create({ data: { id: generateId(), githubId: 93101, githubUsername: 'me-reader' } });
  both = await db.user.create({ data: { id: generateId(), githubId: 93102, githubUsername: 'me-both' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgA.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgA.id, userId: both.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgB.id, userId: both.id, role: 'READER' } });
  memA = await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:a`, name: 'a', class: 'knowledge', visibility: 'ORGANIZATION' } });
  memB = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:b`, name: 'b', class: 'knowledge', visibility: 'ORGANIZATION' } });
  memBPublic = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:p`, name: 'p', class: 'knowledge', visibility: 'PUBLIC' } });
  a1 = await createDbNode(db, { loc: 'a1', memoryId: memA.id });
  a2 = await createDbNode(db, { loc: 'a2', memoryId: memA.id });
  b1 = await createDbNode(db, { loc: 'b1', memoryId: memB.id });
  p1 = await createDbNode(db, { loc: 'p1', memoryId: memBPublic.id });
  await edge('e.same', a1.id, a2.id);
  await edge('e.cross', a1.id, b1.id);
  await edge('e.public', a1.id, p1.id);
});

afterEach(() => vi.unstubAllEnvs());

describe('memoryEdges: the far end of an edge must be readable by the caller', () => {
  it('leaves out an edge whose target memory the caller cannot read, and total matches', async () => {
    const page = await memoryEdges({ memoryRef: memA.id }, ctx(reader.id));
    expect(page.edges.map((e: any) => e.loc)).toEqual(['e.public', 'e.same']);
    expect(page.total).toBe(2);
    expect(page.total).toBe(page.edges.length);
    expect(page.edges.map((e: any) => e.targetId)).not.toContain(b1.id);
  });

  it('keeps every edge for a caller who can read both memories (control)', async () => {
    const page = await memoryEdges({ memoryRef: memA.id }, ctx(both.id));
    expect(page.edges.map((e: any) => e.loc)).toEqual(['e.cross', 'e.public', 'e.same']);
    expect(page.total).toBe(3);
  });

  it('pages over the rows that are returned: offset and limit never count a left-out row', async () => {
    const p1st = await memoryEdges({ memoryRef: memA.id, limit: 1, offset: 0 }, ctx(reader.id));
    const p2nd = await memoryEdges({ memoryRef: memA.id, limit: 1, offset: 1 }, ctx(reader.id));
    const p3rd = await memoryEdges({ memoryRef: memA.id, limit: 1, offset: 2 }, ctx(reader.id));
    expect([...p1st.edges, ...p2nd.edges].map((e: any) => e.loc)).toEqual(['e.public', 'e.same']);
    expect(p3rd.edges).toEqual([]);
    expect([p1st.total, p2nd.total, p3rd.total]).toEqual([2, 2, 2]);
  });

  it('still answers the empty page for a memory the caller cannot read', async () => {
    expect(await memoryEdges({ memoryRef: memB.id }, ctx(reader.id))).toEqual({ edges: [], total: 0 });
  });
});
