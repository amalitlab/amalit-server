/**
 * amalit-server#9061 (hrn:node:hadronmemory.com:specs:cor:aut:030:01, cor:aut:040:09): connecting a provider sign-in
 * to an account, and removing one. Both spend one fresh sign-in of that account, made in the acting browser, and both
 * run under the user's authority anchor, so what they judge cannot change before they write.
 *
 * These functions do not decide WHO is asking: a door calls them only for the signed-in person acting as themselves.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { lockAuthorityAnchors } from '../auth/authorityAnchors.js';
import { consumeFreshSignIn } from '../passkeys/freshSignIn.js';
import { connectedVia, forgetSignIns, recordSignIn, type LinkProvider } from './records.js';
import { anotherWayIn, connectedProviders } from './waysIn.js';

export type SignInLinkRefusal =
  | 'FRESH_SIGN_IN_REQUIRED'
  | 'NOT_CONNECTED'
  | 'LAST_WAY_IN'
  | 'ALREADY_CONNECTED'
  | 'PROVIDER_ACCOUNT_TAKEN';
export type SignInLinkResult = { ok: true } | { refused: SignInLinkRefusal };
const refused = (reason: SignInLinkRefusal): SignInLinkResult => ({ refused: reason });

async function lockedUser(tx: Prisma.TransactionClient, userId: string) {
  await lockAuthorityAnchors(tx, [{ kind: 'user', id: userId }], 'exclusive');
  return tx.user.findFirst({ where: { id: userId, deletedAt: null } });
}

/**
 * Connect the provider account `subject` (its `sub`, from a verified ID token) to `userId`. A provider account another
 * account holds is refused by the column's unique index alone, so a lost race and a plain conflict are one path with
 * one answer, which names no account. GitHub waits for amalit-server#9058.
 */
export async function connectSignIn(
  db: PrismaClient,
  input: { userId: string; provider: Exclude<LinkProvider, 'github'>; subject: string; browserNonceHash: string },
): Promise<SignInLinkResult> {
  const column = input.provider === 'apple' ? 'appleId' : 'googleId';
  try {
    return await db.$transaction(async (tx) => {
      const user = await lockedUser(tx, input.userId);
      if (!user) return refused('FRESH_SIGN_IN_REQUIRED');
      if (user[column] !== null && user[column] !== input.subject) return refused('ALREADY_CONNECTED');
      const fresh = await consumeFreshSignIn(tx, {
        browserNonceHash: input.browserNonceHash, actingUserId: user.id, purpose: `connect:${input.provider}`,
        noProviderSignIn: connectedProviders(user).length === 0,
      });
      if (!fresh) return refused('FRESH_SIGN_IN_REQUIRED');
      if (user[column] === input.subject) return { ok: true };
      // The email address and identityProvider (which provider created the account) are never touched.
      await tx.user.update({ where: { id: user.id }, data: { [column]: input.subject } });
      await recordSignIn(tx, {
        userId: user.id, provider: input.provider, via: await connectedVia(tx, { userId: user.id, method: fresh.method }),
      });
      return { ok: true };
    });
  } catch (err) {
    if ((err as { code?: unknown }).code === 'P2002') return refused('PROVIDER_ACCOUNT_TAKEN');
    throw err;
  }
}

/** Remove a provider sign-in while another way in remains. Every refusal is judged before anything is written. */
export async function disconnectSignIn(
  db: PrismaClient,
  input: { userId: string; provider: LinkProvider; browserNonceHash: string },
): Promise<SignInLinkResult> {
  return db.$transaction(async (tx) => {
    const user = await lockedUser(tx, input.userId);
    if (!user) return refused('FRESH_SIGN_IN_REQUIRED');
    if (!connectedProviders(user).includes(input.provider)) return refused('NOT_CONNECTED');
    if (!anotherWayIn(user, input.provider)) return refused('LAST_WAY_IN');
    // The account has a provider sign-in, so an emailed link never counts here.
    const fresh = await consumeFreshSignIn(tx, {
      browserNonceHash: input.browserNonceHash, actingUserId: user.id, purpose: `disconnect:${input.provider}`,
    });
    if (!fresh) return refused('FRESH_SIGN_IN_REQUIRED');
    const data = input.provider === 'apple' ? { appleId: null }
      : input.provider === 'google' ? { googleId: null }
        : { githubId: null, githubUsername: null };
    await tx.user.update({ where: { id: user.id }, data });
    await forgetSignIns(tx, user.id, [input.provider]);
    return { ok: true };
  });
}
