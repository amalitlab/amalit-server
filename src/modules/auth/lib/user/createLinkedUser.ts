/**
 * amalit-server#8933 (S8b, item 3.4): `auth`'s half of creating an account from a link, inside `fed`'s `completeLink` transaction. It
 * writes `users` and `principals`, which `auth` owns; `fed` decides when (the proof matched, no account has the id) and stores the receipt.
 *
 * - The principal for the receipt's name: a `released` one whose reason is `deletion` is taken over (made `active`, its reason and
 *   release time cleared in the same statement, Xan's condition 2 of #8933 8125171850, QAIL); otherwise one is minted, with no registry
 *   claim (the holder holds the name). A name held, or released for any other reason (a rename, a displacement, none: QAIV), refuses.
 * - The user: the receipt's handle and identity id, the proven sign-in attached, `roles: ['READER']`, no email (the link carries none).
 * - Its first sign-in is recorded, as a sign-up records it.
 */
import type { IdentityProvider, Prisma } from '../../../../generated/prisma/index.js';
import { HANDLE_TARGETS, isUniqueViolationOn } from '../../auth/userProvision.js';
import { mintPrincipal, RootNameTakenError } from '../principal/mintPrincipal.js';
import { recordSignIn } from '../signIns/records.js';

export type LinkedSignIn =
  | { provider: 'google'; accountId: string }
  | { provider: 'apple'; accountId: string }
  | { provider: 'github'; githubId: number };

/** The name is held here, or released for a reason that never gives it back. */
export class LinkedHandleTaken extends Error {
  constructor() {
    super('The name is not free on this server.');
    this.name = 'LinkedHandleTaken';
  }
}

const IDENTITY_PROVIDER: Record<LinkedSignIn['provider'], IdentityProvider> = { google: 'GOOGLE', apple: 'APPLE', github: 'GITHUB' };

/** The `users` filter for the account that holds this sign-in, a deleted one included (the columns are unique). */
export function signInHolderWhere(signIn: LinkedSignIn): Prisma.UserWhereInput {
  if (signIn.provider === 'github') return { githubId: signIn.githubId };
  return signIn.provider === 'google' ? { googleId: signIn.accountId } : { appleId: signIn.accountId };
}

/** Creates the account. Throws {@link LinkedHandleTaken} when the name cannot be had; the caller's transaction then rolls back. */
export async function createLinkedUserInTx(
  tx: Prisma.TransactionClient,
  input: { handle: string; identityId: string; signIn: LinkedSignIn },
): Promise<{ userId: string; principalId: string }> {
  const principalId = await takeOrMintPrincipal(tx, input.handle);
  const column = input.signIn.provider === 'github'
    ? { githubId: input.signIn.githubId }
    : input.signIn.provider === 'google' ? { googleId: input.signIn.accountId } : { appleId: input.signIn.accountId };
  let userId: string;
  try {
    ({ id: userId } = await tx.user.create({
      data: {
        ...column, handle: input.handle, identityId: input.identityId, identityProvider: IDENTITY_PROVIDER[input.signIn.provider],
        roles: ['READER'], principalId,
      },
      select: { id: true },
    }));
  } catch (error) {
    // A unique violation on the handle means S8a's step 8 was bypassed by a race (the issue's backstop note).
    if (isUniqueViolationOn(error, HANDLE_TARGETS)) throw new LinkedHandleTaken();
    throw error;
  }
  await recordSignIn(tx, { userId, provider: input.signIn.provider, via: 'signup' });
  return { userId, principalId };
}

async function takeOrMintPrincipal(tx: Prisma.TransactionClient, name: string): Promise<string> {
  const held = await tx.principal.findUnique({ where: { name }, select: { id: true, status: true, releaseReason: true } });
  if (held) {
    if (held.status !== 'released' || held.releaseReason !== 'deletion') throw new LinkedHandleTaken();
    const { count } = await tx.principal.updateMany({
      where: { id: held.id, status: 'released', releaseReason: 'deletion' },
      data: { status: 'active', releasedAt: null, releaseReason: null },
    });
    if (count !== 1) throw new LinkedHandleTaken();
    return held.id;
  }
  try {
    return (await mintPrincipal(tx, { kind: 'user', name })).id;
  } catch (error) {
    if (error instanceof RootNameTakenError) throw new LinkedHandleTaken();
    throw error;
  }
}
