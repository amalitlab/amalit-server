/**
 * The memory half of an account merge's re-root (#695, #6161): the source's owned and promoted memories, live then dead,
 * move to the target's handle. `platform` then does the same for Agents and Apps and rewrites the node URNs that
 * schedules, webhooks and poll bindings store, from the old-to-new pairs returned here
 * (`platform/lib/mergeOwnerNamespacedUrns.ts`, which states the merge's rules). Runs in the merge transaction.
 */
import { Prisma } from '../../../generated/prisma/index.js';
import { mintLocalSlug } from './mintLocalSlug.js';
import { recordUrnRename } from './urnAlias.js';
import { memoryAliasedAmong } from './memorySlugProbes.js';
import { reclaimTombstonedMemory } from './memoryRemoval.js';
import { PendingEdgeCountRepairs } from './pendingEdgePromotion.js';
import { isSerializationFailure } from '../../../shared/lib/agentTasks/serializationFailure.js';
import { lockUserRootedMemories } from './userRootedMemories.js';
import type { UsersMerged } from '../../auth/lib/hooks/ownerRoot.js';

/**
 * #709: the Prisma codes a dead row's re-root may be refused with, leaving that row un-rooted: a unique violation
 * (P2002) or a failed constraint (P2004). Every other error aborts the merge.
 */
const REFUSABLE_CODES = new Set(['P2002', 'P2004']);

/** Strip the root (everything up to the first colon) off an owner URN. */
export function slugOf(urn: string): string {
  const colon = urn.indexOf(':');
  return colon >= 0 ? urn.slice(colon + 1) : urn;
}

/**
 * #709: re-root one DEAD row in its own savepoint, so a row refused by a data conflict keeps its address while the merge
 * goes on. Returns the new URN, or null for a refused row. `platform` uses it for dead Agents and Apps.
 */
export async function rerootDeadRow(
  tx: Prisma.TransactionClient,
  { newRoot, authorRoot }: { newRoot: string; authorRoot: string },
    entityType: 'MEMORY' | 'AGENT' | 'APP',
    row: { id: string; urn: string },
    isTaken: (urn: string) => Promise<boolean>,
    write: (newUrn: string) => Promise<unknown>,
): Promise<string | null> {
  const { urn: newUrn } = await mintLocalSlug({ root: newRoot, desiredSlug: slugOf(row.urn), authorRoot, isTaken });
  await tx.$executeRawUnsafe('SAVEPOINT merge_dead_reroot');
  try {
    await write(newUrn);
    await recordUrnRename(tx, { entityType, entityId: row.id, oldUrn: row.urn, newUrn });
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT merge_dead_reroot');
    return newUrn;
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError) || isSerializationFailure(e) || !REFUSABLE_CODES.has(e.code)) throw e;
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT merge_dead_reroot');
    console.warn(JSON.stringify({ event: 'merge.dead_reroot_refused', entityType, entityId: row.id, code: e.code }));
    return null;
  }
  }

export async function mergeMemoryOwnerUrns(
  tx: Prisma.TransactionClient,
  { sourceUserId, targetUserId, targetHandle, sourceHandle }: UsersMerged,
): Promise<Array<readonly [string, string]>> {
  // #697 v2: user-owned roots are the BARE handle — no `@` sigil (the principal
  // pool makes handle/org names disjoint). Existing rows are already bare (the
  // Task A backfill dropped the sigil); creation mints bare too.
  const newRoot = targetHandle;
  const authorRoot = sourceHandle ?? newRoot;
  // #5667 (hrn:node:hadronmemory.com:specs:cor:urn:030:01 rule 2, D-2026-11-30-R9 arm A): every target address below is
  // DERIVED from the source's slug, so it skips an address a URN alias row still forwards, in the live loops and the
  // dead-row probes alike; the merge mints past it (`-<author>`) and never refuses (cor:api:010:02). #5657's
  // `memoryAliasedAmong`, so the merge and the creation doors agree on what an alias holds: nothing once its row is gone.
  const forwardedMemory = async (u: string) => (await memoryAliasedAmong(tx, [u])).length > 0;

  // ── Memories ─────────────────────────────────────────────────────────────
  // Re-root each live owned memory, re-minting on a live collision, and record
  // old→new so the entry_node_urn rewrite below is precise even under a re-mint.
  const owned = await tx.memory.findMany({
    where: { ownerUserId: sourceUserId, deletedAt: null },
    select: { id: true, urn: true },
  });
  // #5683 (D-2026-12-01-R3): the source's promoted private memories rooted under its handle follow the survivor too.
  // They are organization-owned: the root moves, the owner stays null (`user_id` follows in the generic re-point).
  const promoted = await lockUserRootedMemories(tx, sourceUserId, sourceHandle?.toLowerCase() ?? null);
  const promotedIds = new Set(promoted.map((p) => p.id));
  const mems = [...owned.map((m) => ({ ...m, promoted: false })),
    ...promoted.filter((p) => p.deletedAt === null).map((p) => ({ id: p.id, urn: p.urn, promoted: true }))];
  const memRemap: Array<readonly [string, string]> = [];
  for (const m of mems) {
    const { urn: newUrn } = await mintLocalSlug({
      root: newRoot,
      desiredSlug: slugOf(m.urn),
      authorRoot,
      // A tombstone neither merged account owns is a holder too (hadron-internal#75): it is never reclaimed, so mint past it.
      isTaken: async (u) =>
        Boolean(await tx.memory.findFirst({
          where: { urn: u, OR: [{ deletedAt: null }, { userId: { notIn: [sourceUserId, targetUserId] } }] },
          select: { id: true },
        })) || forwardedMemory(u),
    });
    // Reclaim ONLY a soft-deleted holder sitting at this EXACT target URN. The
    // `memories_urn_key` unique spans tombstones (not partial on deleted_at), so
    // a dead row here would abort the re-root — but scoping the delete to the
    // one claimed URN never touches an unrelated tombstoned resource elsewhere
    // in the target's namespace (mint already routed past every live holder).
    // #1468 — through the shared reclaim, refused for a stamped corpus still
    // holding a spec.
    const dead = await tx.memory.findFirst({ where: { urn: newUrn, deletedAt: { not: null } }, select: { id: true } });
    // #6474: the reclaim removes the pending rows aimed at the tombstone's nodes in this transaction. Their source
    // memories' counts are left to the pending-edge promotion sweep (`reconcileAllPendingEdgeCounts`, every 30 s): this
    // runs inside auth's merge transaction through the `usersMerged` hook, which has no after-commit stage to run
    // `repairs.run()` from, and reconciling other memories' rows here would take them mid-transaction (#449).
    if (dead) await reclaimTombstonedMemory(tx, dead.id, [sourceUserId, targetUserId], new PendingEdgeCountRepairs());
    await tx.memory.update({
      where: { id: m.id },
      // Record the pre-merge URN so old `@source:slug` references still resolve
      // through the #697 alias map after the re-root.
      data: m.promoted ? { urn: newUrn } : { urn: newUrn, ownerUserId: targetUserId, legacyUrn: m.urn },
    });
    // #1079 (PR #1080 review, Copilot P2) — a merge RE-ROOTS a urn, which is a
    // rename by any other name, so it owes an alias. `legacyUrn` alone is not
    // enough for two reasons: it is a single column, so a second merge
    // overwrites the first source's urn and that published URN 404s forever;
    // and node/edge refs reach the alias map rather than that column, so
    // without this a merge stranded every published node URN under a re-rooted
    // memory.
    await recordUrnRename(tx, {
      entityType: 'MEMORY',
      entityId: m.id,
      oldUrn: m.urn,
      newUrn,
    });
    memRemap.push([m.urn, newUrn]);
  }

  // ── Dead rows (#709) ─────────────────────────────────────────────────────
  // Holger's triage, "Build now" (gate issuecomment-7081773933): the source's DEAD owned rows (soft-deleted memories
  // and agents; soft-deleted and/or uninstalled Apps) are re-rooted too, so no `source:` row is left owned by the
  // target. A re-root is a rename and owes its alias (hrn:node:hadronmemory.com:specs:cor:urn:030:01), exactly as above;
  // the aliased dead row stays dead (cor:urn:030:02). AFTER every live loop, so a live row is never re-minted around a
  // dead one. Minted around EVERY holder, dead or live (and, for Apps, uninstalled too: so no two Apps share a URN and
  // an old reference stays unambiguous), and never reclaimed: a merge always completes in its one transaction
  // (cor:api:010:02), and a reclaim would delete an unrelated tombstone (with a node cascade) or refuse a stamped
  // corpus. Each row is its own savepoint: if its re-root or alias write is refused by a DATA CONFLICT (a unique or
  // constraint violation, `REFUSABLE_CODES`), that row keeps its URN (no rename without its alias), one
  // `merge.dead_reroot_refused` line names it, and the merge goes on. Anything else (a serialization failure, a
  // foreign-key or missing-row error, which mean a bug or a race the caller must retry) aborts the merge.
  // The one savepoint name is reused because the rows are re-rooted strictly one after another, each released or rolled
  // back before the next; `mintLocalSlug` runs before it on purpose: it only reads (`isTaken`), so it needs no rollback.
  // #5667: a dead row is minted past a forwarded address too.
  const anyMemoryAt = async (u: string) => Boolean(await tx.memory.findFirst({ where: { urn: u }, select: { id: true } })) || forwardedMemory(u);

  const deadMems = await tx.memory.findMany({
    where: { ownerUserId: sourceUserId, deletedAt: { not: null } }, select: { id: true, urn: true }, orderBy: { id: 'asc' },
  });
  // #5683: a dead promoted memory is re-rooted like a dead owned one, and stays organization-owned.
  const deadPromoted = promoted.filter((p) => p.deletedAt !== null).map((p) => ({ id: p.id, urn: p.urn }));
  for (const m of [...deadMems, ...deadPromoted]) {
    const newUrn = await rerootDeadRow(tx, { newRoot, authorRoot }, 'MEMORY', m, anyMemoryAt, (urn) =>
      tx.memory.update({ where: { id: m.id }, data: promotedIds.has(m.id) ? { urn } : { urn, ownerUserId: targetUserId, legacyUrn: m.urn } }));
    // The durable node-URN rewrite below covers a re-rooted dead memory exactly as a live one.
    if (newUrn) memRemap.push([m.urn, newUrn]);
  }
  // Move ownership of any REMAINING owned rows (a dead row whose re-root was refused above) so nothing dangles on the
  // tombstoned source user.
  await tx.memory.updateMany({ where: { ownerUserId: sourceUserId }, data: { ownerUserId: targetUserId } });
  return memRemap;
}
