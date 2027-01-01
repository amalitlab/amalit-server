/**
 * amalit-server#8922 (S2a) — the registry's columns on `users`. They are here because only `auth` writes `users`.
 * Storage only: no rule about when to set them.
 */
import type { Prisma, PrismaClient, User } from '../../../../generated/prisma/index.js';

type Db = PrismaClient | Prisma.TransactionClient;

export async function setUserIdentityId(db: Db, userId: string, identityId: string | null): Promise<void> {
  await db.user.update({ where: { id: userId }, data: { identityId } });
}

/** By identity id; answers how many rows changed. `null` clears the flag. */
export async function setUserRegistrySuspended(db: Db, identityId: string, at: Date | null): Promise<number> {
  const { count } = await db.user.updateMany({ where: { identityId }, data: { registrySuspendedAt: at } });
  return count;
}

/** Does any account here hold an identity id? (A server that claimed names before it could hear the feed.) */
export async function anyUserHoldsIdentity(db: Db): Promise<boolean> {
  return (await db.user.findFirst({ where: { identityId: { not: null } }, select: { id: true } })) !== null;
}

export function findUserByIdentityId(db: Db, identityId: string): Promise<User | null> {
  return db.user.findUnique({ where: { identityId } });
}
