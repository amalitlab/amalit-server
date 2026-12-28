/**
 * amalit-server#9067 (cor:aut:030:01, 'Strong sign-ins'; QAJV = creating, QAJX = as-email): for the passkey steps (removing a
 * passkey, ending a first passkey's waiting period) a provider sign-in is accepted only when it is STRONG: the sign-in the
 * account was created with, or one added after a fresh strong one. One added only by an emailed link, through a matching email
 * address, by a merge, or with the help of any of those, and an older sign-in that is not the one that made the account, is
 * not. The predicate is S1's `isStrongSignIn` (`strongSignIns.ts`), read through `strongSignIns`; nothing here decides what is
 * strong, it only asks.
 *
 * The refusal is one typed code with one fixed text that names no provider and no account (a person with no strong sign-in
 * still has a passkey they hold, or support).
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { strongSignIns, type SignInProvider } from './strongSignIns.js';

export const SIGN_IN_NOT_STRONG = 'SIGN_IN_NOT_STRONG';
export const SIGN_IN_NOT_STRONG_TEXT =
  "This sign-in can't be used for this step. Use a passkey you already hold to continue, or contact support.";

/** What a passkey step answers when the fresh sign-in is a provider's that is not strong. */
export interface NotStrong { notStrong: true }
export const NOT_STRONG: NotStrong = { notStrong: true };
export const isNotStrong = (v: unknown): v is NotStrong => typeof v === 'object' && v !== null && (v as NotStrong).notStrong === true;

/**
 * The provider sign-ins of `userId` that are strong for a passkey step. Stricter than S1's `strongSignIns` in one place, the
 * reading `connectedVia` already takes for what is stored for good: a sign-in with no record (or 'unknown') is strong only
 * through `identityProvider`, and a past merge may have filled that in (the account was the target of one whose source had
 * the same value, or none any more: erased). Such a sign-in still signs in but approves no passkey step. Empty for an
 * account with none, an email-only one included.
 */
export async function strongProviders(db: Prisma.TransactionClient | PrismaClient, userId: string): Promise<SignInProvider[]> {
  const user = await db.user.findFirst({ where: { id: userId, deletedAt: null } });
  if (!user) return [];
  const strong = await strongSignIns(db, user);
  if (strong.length === 0) return strong;
  const records = await db.providerSignInRecord.findMany({ where: { userId }, select: { provider: true, addedVia: true } });
  const unrecorded = strong.filter((p) => {
    const via = records.find((r) => r.provider === p)?.addedVia;
    return via === undefined || via === 'unknown';
  });
  if (unrecorded.length === 0) return strong;
  const merged = await db.userMerge.findFirst({
    where: { targetUserId: userId, source: { OR: [{ identityProvider: user.identityProvider }, { identityProvider: null }] } },
    select: { sourceUserId: true },
  });
  return merged ? strong.filter((p) => !unrecorded.includes(p)) : strong;
}

/** Whether a fresh sign-in by `method` is strong: an emailed link never is, a provider only if it is among the strong ones. */
export async function isStrongMethod(db: Prisma.TransactionClient | PrismaClient, userId: string, method: string): Promise<boolean> {
  if (method === 'email') return false;
  return (await strongProviders(db, userId)).includes(method as SignInProvider);
}
