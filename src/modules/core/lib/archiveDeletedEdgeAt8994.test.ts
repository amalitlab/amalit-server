/**
 * amalit-server#8994 (item 2, from #8956/#6749; cor:int:010:01, cor:dmo:010:04): `archiveDeletedEdgeAt` on its own, not only through the
 * sync and the promotion. A soft-deleted edge holding the address moves to its archived loc and stays deleted; no occupant and a live
 * occupant leave everything as it is; the update is guarded on the row still being deleted; another memory's edge is never touched.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { archiveDeletedEdgeAt } from './edgeLocLookup.js';
import { archivedTombstoneLoc } from './tombstoneArchive.js';

async function fixture() {
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'archive-edge-org', graphName: 'archive/edge8994' });
  const source = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'root', name: 'root' } });
  const target = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'leaf', name: 'leaf' } });
  const edge = (loc: string, deletedAt: Date | null, memoryId = graph.id) =>
    db.edge.create({ data: { id: generateId(), memoryId, sourceId: source.id, targetId: target.id, loc, name: 'r', deletedAt } });
  const row = (id: string) => db.edge.findUniqueOrThrow({ where: { id } });
  return { graph, source, target, edge, row };
}

describe('archiveDeletedEdgeAt (#8994)', () => {
  beforeEach(async () => {
    await cleanDb(db);
  });

  it('no occupant: nothing is written', async () => {
    const { graph } = await fixture();
    await expect(archiveDeletedEdgeAt(db, graph.id, 'root:r:leaf')).resolves.toBeUndefined();
    expect(await db.edge.count()).toBe(0);
  });

  it('a live occupant is left exactly as it is (the caller\'s own check refuses it)', async () => {
    const { graph, edge, row } = await fixture();
    const live = await edge('root:r:leaf', null);
    await archiveDeletedEdgeAt(db, graph.id, 'root:r:leaf');
    expect(await row(live.id)).toEqual(live);
  });

  it('a soft-deleted occupant moves to its archived loc and stays deleted; the address is free for the live edge', async () => {
    const { graph, edge, row } = await fixture();
    const gone = await edge('root:r:leaf', new Date());
    await archiveDeletedEdgeAt(db, graph.id, 'root:r:leaf');
    expect(await row(gone.id)).toMatchObject({ loc: archivedTombstoneLoc('root:r:leaf', gone.id), deletedAt: gone.deletedAt });
    expect(await db.edge.findUnique({ where: { loc_memoryId: { loc: 'root:r:leaf', memoryId: graph.id } } })).toBeNull();
    const fresh = await edge('root:r:leaf', null);
    expect(fresh.loc).toBe('root:r:leaf');
  });

  it('called again once the address is free, it changes nothing (the archived row is not at the address)', async () => {
    const { graph, edge, row } = await fixture();
    const gone = await edge('root:r:leaf', new Date());
    await archiveDeletedEdgeAt(db, graph.id, 'root:r:leaf');
    const after = await row(gone.id);
    await archiveDeletedEdgeAt(db, graph.id, 'root:r:leaf');
    expect(await row(gone.id)).toEqual(after);
  });

  it('the update is guarded: an occupant read as deleted that is live when the update runs is not moved', async () => {
    const { graph, edge, row } = await fixture();
    const live = await edge('root:r:leaf', null);
    // The occupant read says "deleted" (a read that went stale: the row was restored in between); the row itself is live.
    // A hand-built client fake, cast through `unknown`: it mirrors `archiveDeletedEdgeAt` only for the two calls the helper
    // makes today, `edge.findUnique` and `edge.updateMany`. If the helper's calls change, update this fake with it; the
    // throwing Proxy makes any other `edge` call fail loudly rather than let the fake silently diverge (#9048).
    const stale = {
      edge: new Proxy({
        findUnique: async () => ({ id: live.id, deletedAt: new Date() }),
        updateMany: db.edge.updateMany.bind(db.edge),
      } as Record<string, unknown>, {
        get: (target, method) => {
          if (method in target) return target[method as string];
          throw new Error(`the stale-read fake mirrors only findUnique and updateMany; archiveDeletedEdgeAt now calls edge.${String(method)}`);
        },
      }),
    } as unknown as Parameters<typeof archiveDeletedEdgeAt>[0];
    await expect(archiveDeletedEdgeAt(stale, graph.id, 'root:r:leaf')).resolves.toBeUndefined();
    expect(await row(live.id)).toEqual(live);
  });

  it('only the address in this memory: a deleted edge at the same loc in another memory is untouched', async () => {
    const { graph, edge, row } = await fixture();
    const other = (await createDbOrgAndGraph(db, { orgName: 'archive-edge-org-2', graphName: 'archive/edge8994b' })).graph;
    const there = await edge('root:r:leaf', new Date(), other.id);
    await archiveDeletedEdgeAt(db, graph.id, 'root:r:leaf');
    expect(await row(there.id)).toEqual(there);
  });
});
