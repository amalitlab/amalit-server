/**
 * #6474, gate amendment condition (2) (issuecomment-7755559575; Xan's close check 7761907816): the account-merge
 * re-root, the ninth reclaim caller, removes the PendingEdges aimed at a reclaimed tombstone's nodes INSIDE its
 * transaction, and the pending-edge sweep reconciles the source memory's `pendingEdgeCount`.
 *
 * `mergeOwnerNamespacedUrns` runs inside auth's `mergeUsers` transaction through the `usersMerged` hook, which has no
 * after-commit stage, so it cannot run its `PendingEdgeCountRepairs` (#6824 tracks that stage). Until then the count
 * waits for `runPendingEdgePromotionSweep` (`reconcileAllPendingEdgeCounts`, every 30 s): a bounded lag with no row
 * behind it.
 */
import '../../../composition/hooks.js';
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { mergeUsers } from '../../auth/test/mergeConsent.js';
import { pendingEdgeStableTargetKey, reconcilePendingEdgeCount } from '../../core/lib/pendingEdgePromotion.js';
import { runPendingEdgePromotionSweep } from '../../core/jobs/promotePendingEdges.js';
import { mergeOwnerNamespacedUrns } from './mergeOwnerNamespacedUrns.js';

const S = 'merge-src-6474', T = 'merge-tgt-6474';
let source: { id: string };
let target: { id: string };
/** The target's tombstone at `T:notes`: the re-root of the source's live `S:notes` reclaims it. */
let tomb: string;
/** The source's live memory that the merge re-roots onto `T:notes`. */
let moved: string;
/** A third memory, holding the pending rows' SOURCE node: its count is the one the sweep must reconcile. */
let other: string;
/** The three pending rows from `other`, aimed at the tombstone's node: raw id, stable key, and loc. */
let rows: { raw: string; stable: string; loc: string };

const remainingTargets = async (client: Pick<typeof db, 'pendingEdge'> = db) =>
  (await client.pendingEdge.findMany({ select: { targetId: true } })).map((p) => p.targetId).sort();
const otherCount = async () => (await db.memory.findUniqueOrThrow({ where: { id: other } })).pendingEdgeCount;

beforeEach(async () => {
  await cleanDb(db);
  source = await db.user.create({ data: { id: generateId(), handle: S, roles: ['READER'] } });
  target = await db.user.create({ data: { id: generateId(), handle: T, roles: ['READER'] } });
  const owned = (userId: string, urn: string, deleted = false) => db.memory.create({ data: {
    id: generateId(), name: 'Notes', urn, ownerUserId: userId, class: 'personal', userId,
    ...(deleted ? { deletedAt: new Date() } : {}),
  } });
  moved = (await owned(source.id, `${S}:notes`)).id;
  tomb = (await owned(target.id, `${T}:notes`, true)).id;
  other = (await owned(target.id, `${T}:other`)).id;

  const aimed = await db.node.create({ data: { id: generateId(), memoryId: tomb, loc: 'pas:010', name: 'Aimed at' } });
  const from = await db.node.create({ data: { id: generateId(), memoryId: other, loc: 'src', name: 'Source' } });
  rows = { raw: aimed.id, stable: pendingEdgeStableTargetKey(aimed.id), loc: aimed.loc };
  for (const targetId of Object.values(rows)) {
    await db.pendingEdge.create({ data: { id: generateId(), sourceId: from.id, targetId, name: 'cites' } });
  }
  await reconcilePendingEdgeCount(db, other);
  expect(await otherCount()).toBe(3);
});

describe('#6474 — the account-merge re-root removes pending rows aimed at a reclaimed tombstone', () => {
  it('mergeUsers: the node-keyed rows go with the reclaim, and the sweep reconciles the source count', async () => {
    await mergeUsers(db, { sourceUserId: source.id, targetUserId: target.id });

    expect((await db.memory.findUniqueOrThrow({ where: { id: moved } })).urn, 'the re-root did not take the tombstone\'s URN').toBe(`${T}:notes`);
    expect(await db.memory.findUnique({ where: { id: tomb } }), 'the tombstone was not reclaimed').toBeNull();
    expect(await remainingTargets(), 'node-keyed pending rows aimed at the reclaimed node survived the merge').toEqual([rows.loc]);
    // The documented lag (amendment, #6824): no after-commit stage on `usersMerged`, so the count still counts the rows.
    expect(await otherCount()).toBe(3);

    await runPendingEdgePromotionSweep(db);
    expect(await otherCount(), 'the sweep did not reconcile the source memory\'s count').toBe(1);
  });

  it('the removal is inside the merge transaction: visible in it, undone with it', async () => {
    const rollback = new Error('roll the merge back (test)');
    await expect(db.$transaction(async (tx) => {
      await mergeOwnerNamespacedUrns(tx, { sourceUserId: source.id, targetUserId: target.id, targetHandle: T, sourceHandle: S });
      expect(await remainingTargets(tx), 'the rows were not removed inside the merge transaction').toEqual([rows.loc]);
      throw rollback;
    })).rejects.toBe(rollback);

    expect(await db.memory.findUnique({ where: { id: tomb } }), 'the rolled-back merge still removed the tombstone').not.toBeNull();
    expect(await remainingTargets(), 'the rolled-back merge still removed the pending rows').toEqual(Object.values(rows).sort());
    expect(await otherCount()).toBe(3);
  });
});
