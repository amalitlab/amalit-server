/**
 * amalit-server#9061 (hrn:node:hadronmemory.com:specs:cor:aut:030:01, cor:aut:040:09): connecting a provider sign-in
 * to an account, and removing one. Both spend one fresh sign-in of that account, made in the acting browser, and both
 * run under the user's authority anchor, so what they judge cannot change before they write.
 *
 * These functions do not decide WHO is asking: a door calls them only for the signed-in person acting as themselves.
 */
import { isSuspendedHere } from '../registry/credentialSuspension.js';
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { lockAuthorityAnchors } from '../auth/authorityAnchors.js';
import { consumeFreshSignIn, type FreshSignInMethod } from '../passkeys/freshSignIn.js';
import { connectedVia, forgetSignIns, recordSignIn, type LinkProvider } from './records.js';
import { connectedSignIns, strongSignIns } from './strongSignIns.js';
import { anotherWayIn } from './waysIn.js';

export type SignInLinkRefusal =
  | 'FRESH_SIGN_IN_REQUIRED'
  | 'NOT_CONNECTED'
  | 'LAST_WAY_IN'
  | 'ALREADY_CONNECTED'
  | 'PROVIDER_ACCOUNT_TAKEN';
export type SignInLinkResult = { ok: true } | { refused: SignInLinkRefusal };
const refused = (reason: SignInLinkRefusal): SignInLinkResult => ({ refused: reason });

/**
 * The account, locked: its authority anchor, then its row FOR UPDATE, then the read. #9145: the row lock makes the
 * judgement wait for any write already holding the row (a merge into this account) and read what it committed, so
 * ALREADY_CONNECTED is judged on the merged row and nothing the merge wrote is overwritten. Lock order: anchor, then
 * the user row, as every account-control path takes them.
 */
async function lockedUser(tx: Prisma.TransactionClient, userId: string) {
  await lockAuthorityAnchors(tx, [{ kind: 'user', id: userId }], 'exclusive');
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findFirst({ where: { id: userId, deletedAt: null } });
  // amalit-server#9738: a person suspended here (or by the registry, where that blocks) changes no sign-in of theirs.
  return isSuspendedHere(user) ? null : user;
}

const sha256Hex = (v: string) => createHash('sha256').update(v).digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;

/** A started connection waits this long for its callback and confirmation. */
export const LINK_LEG_TTL_SECONDS = 15 * 60;
const LINK_LEG_RETENTION_HOURS = 24;

export type ConnectProvider = LinkProvider;
const COLUMN = { apple: 'appleId', google: 'googleId' } as const;

/**
 * The columns that attach a provider account. GitHub's subject is `<numeric id>:<login>`: the id identifies the account
 * (amalit-server#9058) and the login is a label another row may still hold. As a sign-in does, take it over from a row
 * that no longer needs it; a live row with no id yet is claimed by that login, so the GitHub account is that row's.
 * Null: the provider account is taken.
 */
async function providerColumns(
  tx: Prisma.TransactionClient, userId: string, provider: ConnectProvider, subject: string,
): Promise<Prisma.UserUpdateInput | null> {
  if (provider !== 'github') return { [COLUMN[provider]]: subject };
  const githubId = Number(subject.slice(0, subject.indexOf(':')));
  const githubUsername = subject.slice(subject.indexOf(':') + 1);
  const [holder] = await tx.$queryRaw<Array<{ id: string; github_id: number | null; deleted_at: Date | null }>>`
    SELECT id, github_id, deleted_at FROM users WHERE github_username = ${githubUsername} AND id <> ${userId} FOR UPDATE`;
  if (holder) {
    if (holder.github_id === null && holder.deleted_at === null) return null;
    await tx.user.update({ where: { id: holder.id }, data: { githubUsername: null } });
  }
  return { githubId, githubUsername };
}

/**
 * Start connecting: spend the fresh sign-in of `userId` made in `browserNonceHash`, and open a leg bound to
 * `legBrowserNonceHash`, the cookie issued for the provider round trip.
 */
export async function beginConnect(
  db: PrismaClient,
  input: { userId: string; provider: ConnectProvider; browserNonceHash: string; legBrowserNonceHash: string },
): Promise<SignInLinkResult> {
  if (!HEX64.test(input.legBrowserNonceHash)) return refused('FRESH_SIGN_IN_REQUIRED');
  await db.$executeRaw`DELETE FROM provider_link_legs
    WHERE created_at < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - make_interval(hours => ${LINK_LEG_RETENTION_HOURS}::int)`;
  return db.$transaction(async (tx) => {
    const user = await lockedUser(tx, input.userId);
    if (!user) return refused('FRESH_SIGN_IN_REQUIRED');
    if (connectedSignIns(user).includes(input.provider)) return refused('ALREADY_CONNECTED');
    const fresh = await consumeFreshSignIn(tx, {
      browserNonceHash: input.browserNonceHash, actingUserId: user.id, purpose: `connect:${input.provider}`,
      strong: await strongSignIns(tx, user),
    });
    if (!fresh) return refused('FRESH_SIGN_IN_REQUIRED');
    await tx.$executeRaw`INSERT INTO provider_link_legs (id, user_id, provider, method, browser_nonce_hash, expires_at)
      VALUES (${generateId()}, ${user.id}, ${input.provider}, ${fresh.method}, ${input.legBrowserNonceHash},
              (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + make_interval(secs => ${LINK_LEG_TTL_SECONDS}))`;
    return { ok: true };
  });
}

/**
 * The provider's callback. Attaches nothing: it notes which provider account came back on the leg this browser
 * started. `NOT_A_LINK` means the browser binding belongs to no connection (a passkey ceremony's sign-in). `refused`
 * means it does and this callback cannot be used, so it must never be read as a fresh sign-in instead. On success the
 * returned secret goes only into a cookie of the browser that finished the round trip.
 */
export async function recordConnectCallback(
  db: PrismaClient,
  input: { legBrowserNonceHash: string; provider: ConnectProvider; subject: string },
): Promise<'NOT_A_LINK' | 'refused' | { legSecret: string; userId: string }> {
  const leg = await db.providerLinkLeg.findUnique({ where: { browserNonceHash: input.legBrowserNonceHash } });
  if (!leg) return 'NOT_A_LINK';
  if (leg.provider !== input.provider) return 'refused';
  const legSecret = randomBytes(32).toString('base64url');
  const rows = await db.$executeRaw`UPDATE provider_link_legs SET subject = ${input.subject}, leg_hash = ${sha256Hex(legSecret)}
    WHERE id = ${leg.id} AND subject IS NULL AND expires_at > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
  return rows === 1 ? { legSecret, userId: leg.userId } : 'refused';
}

/**
 * The person's confirmation, from the browser that started AND finished the round trip: attach the provider account. A
 * provider account another account holds is refused by the column's unique index alone, so a lost race and a plain
 * conflict are one path with one answer, which names no account.
 */
export async function finishConnect(
  db: PrismaClient,
  input: { legSecret: string; legBrowserNonceHash: string; provider: ConnectProvider },
): Promise<SignInLinkResult> {
  const where = { legHash: sha256Hex(input.legSecret), browserNonceHash: input.legBrowserNonceHash, provider: input.provider };
  const found = await db.providerLinkLeg.findFirst({ where, select: { id: true, userId: true } });
  if (!found) return refused('FRESH_SIGN_IN_REQUIRED');
  try {
    return await db.$transaction(async (tx) => {
      const user = await lockedUser(tx, found.userId);
      const [leg] = await tx.$queryRaw<Array<{ subject: string; method: FreshSignInMethod }>>`
        SELECT subject, method FROM provider_link_legs
         WHERE id = ${found.id} AND attached_at IS NULL AND expires_at > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
         FOR UPDATE`;
      if (!user || !leg) return refused('FRESH_SIGN_IN_REQUIRED');
      if (connectedSignIns(user).includes(input.provider)) return refused('ALREADY_CONNECTED');
      const data = await providerColumns(tx, user.id, input.provider, leg.subject);
      if (!data) return refused('PROVIDER_ACCOUNT_TAKEN');
      // The email address and identityProvider (which provider created the account) are never touched.
      await tx.user.update({ where: { id: user.id }, data });
      await recordSignIn(tx, {
        userId: user.id, provider: input.provider, via: await connectedVia(tx, { userId: user.id, method: leg.method }),
      });
      await tx.$executeRaw`UPDATE provider_link_legs SET attached_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE id = ${found.id}`;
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
    if (!connectedSignIns(user).includes(input.provider)) return refused('NOT_CONNECTED');
    if (!anotherWayIn(user, input.provider)) return refused('LAST_WAY_IN');
    const fresh = await consumeFreshSignIn(tx, {
      browserNonceHash: input.browserNonceHash, actingUserId: user.id, purpose: `disconnect:${input.provider}`,
      strong: await strongSignIns(tx, user),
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
