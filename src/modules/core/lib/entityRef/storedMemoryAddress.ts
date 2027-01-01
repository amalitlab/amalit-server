/**
 * amalit-server#9897 (slice A; rule cor:urn:030:01, cor:urn:030:02): the memory a STORED memory address names, for the code that follows an
 * address it keeps (a run's pages and its `writeTo`, an include in an automation, the entry of a run): the address written before an organization,
 * memory, Agent or App was renamed still names it, through the alias map, as the shared alias rules have it.
 *
 * The rules, none of them new:
 *  - a LIVE memory at the address wins: an alias is consulted only where no live memory holds it (a soft-deleted holder is no claimant);
 *  - the alias arm is {@link findMemoryByAliasedUrn}, the arm `resolveNodeRef` and `resolveEdgeRef` use for the memory part of a node address,
 *    with the same two spellings, and the same liveness before ambiguity; an ambiguous address names nothing (null, as an unavailable include);
 *  - AN ALIAS GIVES NO ACCESS. This returns identity and the owner columns and nothing else: the caller runs its own owner, encryption, read and write
 *    checks on the memory returned, the one the address leads to, exactly as it does for a live address. A database fault propagates.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { normalizeUrnForLookup, legacyMemoryUrnToCanonical } from '../../../../shared/lib/urn.js';
import { findMemoryByAliasedUrn } from '../urnAlias.js';

export type StoredMemoryAddressDb = Pick<PrismaClient, 'memory' | 'urnAlias'>;

const SELECT = { id: true, urn: true, isEncrypted: true, organizationId: true, ownerUserId: true } as const;

/** Raised by the ambiguity callback below and caught in the same function: never leaves it. */
class AmbiguousStoredAddress extends Error {}

export async function memoryAtStoredAddress(db: StoredMemoryAddressDb, memoryUrn: string) {
  const normalized = normalizeUrnForLookup(memoryUrn);
  const spellings = [normalized, legacyMemoryUrnToCanonical(normalized)];
  const live = await db.memory.findFirst({
    where: { OR: spellings.map((urn) => ({ urn })), deletedAt: null },
    select: SELECT,
  });
  if (live) return live;
  let aliased: { id: string } | null;
  try {
    aliased = await findMemoryByAliasedUrn(db, spellings, () => { throw new AmbiguousStoredAddress(); });
  } catch (error) {
    if (error instanceof AmbiguousStoredAddress) return null;
    throw error;
  }
  if (!aliased) return null;
  return db.memory.findFirst({ where: { id: aliased.id, deletedAt: null }, select: SELECT });
}
