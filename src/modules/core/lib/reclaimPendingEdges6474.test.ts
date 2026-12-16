/**
 * #6474 — reclaiming a tombstoned memory removes the PendingEdges in OTHER memories aimed at its nodes.
 *
 * `PendingEdge.targetId` is no foreign key, so the row cascade of the reclaim's hard delete never reaches a row aimed
 * at one of the reclaimed memory's nodes. Such a row can never be promoted (it names the old node's id, and a new
 * memory at the address has new ids), yet it kept its source memory's `pendingEdgeCount` up for good. A reclaim now
 * does what a node hard delete does (#449): both node-keyed forms go inside the reclaim's transaction, the loc-keyed
 * row stays (it waits for an ADDRESS), and the source memories are reconciled after commit.
 */
import '../../../composition/hooks.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../shared/lib/id.js';
import { pendingEdgeStableTargetKey, PendingEdgeCountRepairs, reconcilePendingEdgeCount } from './pendingEdgePromotion.js';
import { reclaimTombstonedMemory } from './memoryRemoval.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

let org: { id: string; urn: string };
let admin: { id: string };
/** The tombstoned memory the reclaim removes. */
let dead: { id: string; urn: string };
/** The memory the pending rows' SOURCE lives in: its count must be reconciled. */
let sourceMem: { id: string; urn: string };

const ctx = (): Context => ({ db, roles: ['ADMIN'], userId: admin.id }) as Context;

async function memory(name: string) {
  return db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${name}`, name, class: 'knowledge' },
    select: { id: true, urn: true },
  });
}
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
  org = await db.organization.create({ data: { id: generateId(), name: 'rc-org', urn: 'rc-org' } });
  admin = await db.user.create({ data: { githubId: 64740, githubUsername: 'rc-admin', handle: 'rc-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  dead = await memory('reclaimed');
  sourceMem = await memory('source-mem');
});

const tombstone = () => db.memory.update({ where: { id: dead.id }, data: { deletedAt: new Date() } });

describe('#6474 — a tombstone reclaim removes the PendingEdges aimed at the reclaimed nodes', () => {
  it('reclaimTombstonedMemory: both node-keyed forms go in the transaction, the loc-keyed row stays', async () => {
    const target = await node(dead.id, 'pas:010');
    const rows = await pendingAimedAt(target);
    expect(await sourceCount()).toBe(3);
    await tombstone();

    const repairs = new PendingEdgeCountRepairs();
    expect(await db.$transaction((tx) => reclaimTombstonedMemory(tx, dead.id, [null], repairs))).toBe(true);
    expect(await db.memory.findUnique({ where: { id: dead.id } })).toBeNull();
    expect(await remainingTargets(), 'node-keyed pending rows aimed at the reclaimed nodes survived').toEqual([rows.loc]);
    expect(repairs.memoryIds).toEqual([sourceMem.id]);

    await repairs.run(db);
    expect(await sourceCount(), 'the source memory still counts the removed rows').toBe(1);
  });

  it('a refused reclaim (a live memory) removes nothing and repairs nothing', async () => {
    const target = await node(dead.id, 'pas:020');
    const rows = await pendingAimedAt(target);

    const repairs = new PendingEdgeCountRepairs();
    expect(await db.$transaction((tx) => reclaimTombstonedMemory(tx, dead.id, [null], repairs))).toBe(false);
    expect(await remainingTargets()).toEqual(Object.values(rows).sort());
    expect(repairs.memoryIds).toEqual([]);
  });

  it('GraphQL createMemory reclaiming a tombstoned URN: rows removed and the source count reconciled', async () => {
    const target = await node(dead.id, 'pas:030');
    const rows = await pendingAimedAt(target);
    await tombstone();

    const created = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'reclaimed', slug: 'reclaimed' } as never, ctx());
    expect(created.urn).toBe(dead.urn);
    expect(await remainingTargets(), 'node-keyed pending rows aimed at the reclaimed nodes survived').toEqual([rows.loc]);
    expect(await sourceCount(), 'the source memory still counts the removed rows').toBe(1);
  });
});
