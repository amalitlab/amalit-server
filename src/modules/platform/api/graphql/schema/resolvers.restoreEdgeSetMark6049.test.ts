/**
 * hadron-server#6049: an Agent system-memory restore (`restoreRevision`) rewrites the memory's edges, so it advances the
 * edge-set freshness marker of each node whose outgoing edges it rewrites (cor:dmo:060:04: "a different record", but it
 * still changes the edge set).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
let context: Context;
let agentId: string;
let memoryId: string;
let revisionLoc: string;

const markAt = async (loc: string): Promise<number | null> => {
  const row = await db.node.findFirstOrThrow({ where: { memoryId, loc, deletedAt: null } });
  return (resolvers as any).Node.edgeSetSeq(row, {}, context);
};

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Restore marks', urn: 'restore-6049.example' } });
  const user = await db.user.create({ data: { handle: 'restore-6049-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  context = { db, userId: user.id, roles: ['ADMIN'] };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Restore marks', visibility: 'PERSONAL' }, context);
  agentId = agent.id;
  memoryId = agent.systemMemoryId!;
  const source = await db.node.create({ data: { id: generateId(), memoryId, loc: 'alpha', name: 'Alpha', nodeType: 'system', content: 'alpha' } });
  const target = await db.node.create({ data: { id: generateId(), memoryId, loc: 'beta', name: 'Beta', nodeType: 'system', content: 'beta' } });
  await db.edge.create({ data: { id: generateId(), memoryId, loc: 'alpha:link:beta', name: 'link', sourceId: source.id, targetId: target.id } });
  revisionLoc = (await M.createRevision({}, { agentRef: agentId, description: 'with the edge' }, context)).revisionLoc;
  await db.edge.deleteMany({ where: { memoryId, loc: 'alpha:link:beta' } });
});

describe('#6049 a system-memory restore advances the marker', () => {
  it('of the node whose outgoing edge it puts back', async () => {
    const before = (await markAt('alpha'))!;
    await M.restoreRevision({}, { agentRef: agentId, revisionLoc }, context);
    const restored = await db.edge.findMany({ where: { memoryId, loc: 'alpha:link:beta', deletedAt: null }, include: { source: true } });
    expect(restored).toHaveLength(1);
    expect(await markAt('alpha')).toBeGreaterThan(before);
    // The live node now at alpha carries the restored edge, so its marker is the one a reader compares.
    expect(restored[0].source.loc).toBe('alpha');
  }, 30_000);
});
