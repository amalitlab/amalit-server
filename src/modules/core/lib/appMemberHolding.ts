import type { Prisma } from '../../../generated/prisma/index.js';

/** Serialize offline group promotion against every canonical first-use path. */
export async function lockAppMemberHoldingUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('app-member-holding-user'), hashtext(${userId}))`;
}

/** Serialize canonical provisioning by App/user; callers retain their authority fences. */
export async function lockAppMemberHolding(tx: Prisma.TransactionClient, appId: string, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('app-member-holding'), hashtext(${JSON.stringify([appId, userId])}))`;
}

/** The row of a canonical App member holding (cor:cht:010:02): `memories` is `core`'s table, so `core` writes it; the caller (`platform`) decides who gets one. */
export async function insertAppMemberHolding(tx: Prisma.TransactionClient, data: Prisma.MemoryUncheckedCreateInput) {
  return tx.memory.create({ data: { ...data, appMemberHolding: true } });
}
