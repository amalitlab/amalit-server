import type { MemoryShare, Prisma } from '../../../generated/prisma/index.js';

/**
 * #9130 (cor:cht:010:02, QAKP "creating"): copy one share of a retired memory onto a new memory, on the old terms: the
 * grantor, the role, the end time and who created it. The end time is copied as it stands, so a share that had ended stays
 * ended (the read side judges it, memoryShareEnd.ts). Nothing is copied when the new memory already has a row for that
 * grantee; the caller has refused differing terms before it writes. Returns whether a row was written.
 */
export async function copyMemoryShareOnto(
  tx: Pick<Prisma.TransactionClient, 'memoryShare'>,
  from: Pick<MemoryShare, 'granteeId' | 'grantorId' | 'role' | 'endsAt' | 'createdAt' | 'createdBy'>,
  memoryId: string,
): Promise<boolean> {
  const there = await tx.memoryShare.findUnique({ where: { memoryId_granteeId: { memoryId, granteeId: from.granteeId } } });
  if (there) return false;
  await tx.memoryShare.create({
    data: { memoryId, granteeId: from.granteeId, grantorId: from.grantorId, role: from.role, endsAt: from.endsAt, createdAt: from.createdAt, createdBy: from.createdBy },
  });
  return true;
}
