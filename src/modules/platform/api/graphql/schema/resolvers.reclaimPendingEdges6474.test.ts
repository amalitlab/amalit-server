/**
 * #6474 — the platform reclaim doors remove the PendingEdges in OTHER memories aimed at the reclaimed memory's nodes,
 * and reconcile the source memories' `pendingEdgeCount` after commit, as a node hard delete does (#449).
 *
 * The core pins (`core/lib/reclaimPendingEdges6474.test.ts`) drive the shared helper and `createMemory`. These drive two
 * platform doors through GraphQL: `createAgent` reclaiming a tombstoned system-memory URN, and the #5839 purge.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { pendingEdgeStableTargetKey, reconcilePendingEdgeCount } from '../../../../core/lib/pendingEdgePromotion.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

let org: { id: string; urn: string };
let orgAdmin: Context;
let platformAdmin: Context;
let sourceMem: { id: string };

const node = (memoryId: string, loc: string) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc } });

/** Three pending rows from a node of `sourceMem`: raw id, stable key, and loc-keyed at `target.loc`. */
async function pendingAimedAt(target: { id: string; loc: string }) {
  const source = await node(sourceMem.id, `src-${generateId().slice(0, 8)}`);
  const rows = { raw: target.id, stable: pendingEdgeStableTargetKey(target.id), loc: target.loc };
  for (const targetId of Object.values(rows)) {
    await db.pendingEdge.create({ data: { id: generateId(), sourceId: source.id, targetId, name: 'cites' } });
  }
  await reconcilePendingEdgeCount(db, sourceMem.id);
  return rows;
}

const remainingTargets = async () =>
  (await db.pendingEdge.findMany({ select: { targetId: true } })).map((p) => p.targetId).sort();
const sourceCount = async () =>
  (await db.memory.findUniqueOrThrow({ where: { id: sourceMem.id } })).pendingEdgeCount;

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(-6).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `rc6474-${s}.example` }, select: { id: true, urn: true } });
  const owner = await db.user.create({ data: { id: generateId(), name: 'owner', handle: `own-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  orgAdmin = { db, userId: owner.id, roles: ['READER'], organizationId: org.id } as unknown as Context;
  const admin = await db.user.create({ data: { id: generateId(), name: 'pa', handle: `pa-${s}`, roles: ['ADMIN'] } });
  platformAdmin = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
  sourceMem = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:source-mem`, name: 'source-mem', class: 'knowledge' },
    select: { id: true },
  });
});

describe('#6474 — platform reclaim doors', () => {
  it('purgeDeletedAgents: the purged system memory takes the rows aimed at its nodes, and the source count follows', async () => {
    const agent = await M.createAgent({}, { name: 'Doomed', orgRef: org.urn }, orgAdmin);
    const row = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
    const target = await node(row.systemMemoryId!, 'pas:010');
    const rows = await pendingAimedAt(target);
    await M.deleteAgent({}, { ref: agent.id }, orgAdmin);

    const report = await M.purgeDeletedAgents({}, { input: { refs: [agent.id], apply: true } }, platformAdmin);
    expect(report.applied).toBe(true);
    expect(await db.memory.findUnique({ where: { id: row.systemMemoryId! } })).toBeNull();
    expect(await remainingTargets(), 'node-keyed pending rows aimed at the purged nodes survived').toEqual([rows.loc]);
    expect(await sourceCount(), 'the source memory still counts the removed rows').toBe(1);
  });

  it('createAgent reclaiming a tombstoned system-memory URN: rows removed and the source count reconciled', async () => {
    const stale = await db.memory.create({
      data: {
        id: generateId(), organizationId: org.id, urn: `${org.urn}:stale-agent-system`, name: 'Stale System',
        class: 'system', acceptsUploads: false,
      },
    });
    const target = await node(stale.id, 'pas:020');
    const rows = await pendingAimedAt(target);
    await db.memory.update({ where: { id: stale.id }, data: { deletedAt: new Date() } });

    const agent = await M.createAgent({}, { name: 'Stale Agent', slug: 'stale-agent', orgRef: org.urn }, orgAdmin);
    const created = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
    expect(created.urn).toBe(`${org.urn}:stale-agent`);
    expect(await db.memory.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await remainingTargets(), 'node-keyed pending rows aimed at the reclaimed nodes survived').toEqual([rows.loc]);
    expect(await sourceCount(), 'the source memory still counts the removed rows').toBe(1);
  });
});
