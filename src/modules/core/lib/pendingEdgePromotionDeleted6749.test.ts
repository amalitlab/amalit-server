/** #6749: `promotePendingEdgeForTarget` takes the derived address from a soft-deleted edge, and still refuses a live edge of another relationship. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { promotePendingEdgeForTarget } from './pendingEdgePromotion.js';

beforeEach(async () => { await cleanDb(db); });

async function pair() {
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'promo-org', graphName: 'edge/promo6749' });
  const node = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: graph.id, loc, name: loc } });
  const [source, target, other] = await Promise.all([node('root'), node('leaf'), node('elsewhere')]);
  const pending = await db.pendingEdge.create({ data: { id: generateId(), sourceId: source.id, targetId: target.id, name: 'r', description: '' } });
  return { graph, source, target, other, pending };
}

describe('#6749 promotePendingEdgeForTarget and a deleted edge on the derived loc', () => {
  it('moves the deleted edge to its archived loc and creates the live edge at the derived loc', async () => {
    const { graph, source, target, other, pending } = await pair();
    const stray = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: source.id, targetId: other.id, loc: 'root:r:leaf', name: 'r', deletedAt: new Date() } });
    await promotePendingEdgeForTarget(pending.id, target.id, { db, scheduleFastRetry: false });
    const rows = await db.edge.findMany({ where: { memoryId: graph.id } });
    expect(rows.filter((e) => e.deletedAt === null).map((e) => [e.loc, e.sourceId, e.targetId])).toEqual([['root:r:leaf', source.id, target.id]]);
    expect(rows.find((e) => e.id === stray.id)).toMatchObject({ loc: `root:r:leaf__deleted-${stray.id}` });
    expect(await db.pendingEdge.findUnique({ where: { id: pending.id } })).toBeNull();
  });

  it('still refuses a live edge of another relationship on the address, and keeps the parked edge', async () => {
    const { graph, source, target, other, pending } = await pair();
    const squatter = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: source.id, targetId: other.id, loc: 'root:r:leaf', name: 'r' } });
    await expect(promotePendingEdgeForTarget(pending.id, target.id, { db, scheduleFastRetry: false })).rejects.toThrow(/already occupied/);
    expect(await db.edge.findMany({ where: { memoryId: graph.id } })).toMatchObject([{ id: squatter.id, loc: 'root:r:leaf', deletedAt: null }]);
    expect(await db.pendingEdge.findUnique({ where: { id: pending.id } })).not.toBeNull();
  });
});
