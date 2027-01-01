import type { MemoryShareRole, Prisma } from '../../../generated/prisma/index.js';

type Tx = Pick<Prisma.TransactionClient, 'memoryShare'>;

/**
 * #9130 (cor:cht:010:02, QAKP "creating" and QANW): set one share of a memory split off an old memory: the row for the grantee on
 * `memoryId` takes these terms (created when it is not there). The end time is kept as it stands; the read side judges it
 * (memoryShareEnd.ts). The caller has decided the terms (the narrower of every old memory that lands there).
 */
export async function setMemoryShare(
  tx: Tx,
  memoryId: string,
  terms: { granteeId: string; grantorId: string; role: MemoryShareRole; endsAt: Date | null; createdAt: Date; createdBy: string | null },
): Promise<void> {
  const key = { memoryId_granteeId: { memoryId, granteeId: terms.granteeId } };
  const there = await tx.memoryShare.findUnique({ where: key });
  if (there) {
    if (there.role === terms.role && (there.endsAt?.getTime() ?? null) === (terms.endsAt?.getTime() ?? null)) return;
    await tx.memoryShare.update({ where: key, data: { role: terms.role, endsAt: terms.endsAt } });
    return;
  }
  await tx.memoryShare.create({ data: { memoryId, ...terms } });
}

/** Remove the grantee's share of `memoryId`, when there is one. */
export async function removeMemoryShare(tx: Tx, memoryId: string, granteeId: string): Promise<void> {
  await tx.memoryShare.deleteMany({ where: { memoryId, granteeId } });
}
