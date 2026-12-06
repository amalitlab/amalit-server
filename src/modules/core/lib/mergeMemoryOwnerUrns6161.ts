/** Core memory half of a user merge (#6161); returns exact remaps for platform-owned node references. */
import { Prisma } from '../../../generated/prisma/index.js';
import { mintLocalSlug } from './mintLocalSlug.js';
import { recordUrnRename } from './urnAlias.js';
import { normalizeUrnForLookup } from '../../../shared/lib/urn.js';
import { reclaimOwnerRootMemory } from './ownerRootSafety6161.js';
import { isSerializationFailure } from '../../../shared/lib/agentTasks/serializationFailure.js';
import { lockUserRootedMemories } from './userRootedMemories.js';
import type { UsersMerged } from '../../auth/lib/hooks/ownerRoot.js';

const REFUSABLE_CODES = new Set(['P2002', 'P2004']);
function slugOf(urn: string): string { const colon = urn.indexOf(':'); return colon >= 0 ? urn.slice(colon + 1) : urn; }

export async function mergeMemoryOwnerUrns(tx: Prisma.TransactionClient, { sourceUserId, targetUserId, targetHandle, sourceHandle }: UsersMerged): Promise<Array<readonly [string, string]>> {
  const newRoot = targetHandle;
  const authorRoot = sourceHandle ?? newRoot;
  const forwardedMemory = async (urn: string) => {
    const aliases = await tx.urnAlias.findMany({ where: { entityType: 'MEMORY', urn: normalizeUrnForLookup(urn) }, select: { entityId: true } });
    if (!aliases.length) return false;
    return (await tx.memory.count({ where: { id: { in: aliases.map(a => a.entityId) } } })) > 0;
  };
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
    if (dead) await reclaimOwnerRootMemory(tx, dead.id, [sourceUserId, targetUserId]);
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
  const rerootDead = async (
    entityType: 'MEMORY' | 'AGENT' | 'APP',
    row: { id: string; urn: string },
    isTaken: (urn: string) => Promise<boolean>,
    write: (newUrn: string) => Promise<unknown>,
  ): Promise<string | null> => {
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
  };
  // #5667: a dead row is minted past a forwarded address too.
  const anyMemoryAt = async (u: string) => Boolean(await tx.memory.findFirst({ where: { urn: u }, select: { id: true } })) || forwardedMemory(u);
  const deadMems = await tx.memory.findMany({
    where: { ownerUserId: sourceUserId, deletedAt: { not: null } }, select: { id: true, urn: true }, orderBy: { id: 'asc' },
  });
  // #5683: a dead promoted memory is re-rooted like a dead owned one, and stays organization-owned.
  const deadPromoted = promoted.filter((p) => p.deletedAt !== null).map((p) => ({ id: p.id, urn: p.urn }));
  for (const m of [...deadMems, ...deadPromoted]) {
    const newUrn = await rerootDead('MEMORY', m, anyMemoryAt, (urn) =>
      tx.memory.update({ where: { id: m.id }, data: promotedIds.has(m.id) ? { urn } : { urn, ownerUserId: targetUserId, legacyUrn: m.urn } }));
    // The durable node-URN rewrite below covers a re-rooted dead memory exactly as a live one.
    if (newUrn) memRemap.push([m.urn, newUrn]);
  }
  await tx.memory.updateMany({ where: { ownerUserId: sourceUserId }, data: { ownerUserId: targetUserId } });
  return memRemap;
}
