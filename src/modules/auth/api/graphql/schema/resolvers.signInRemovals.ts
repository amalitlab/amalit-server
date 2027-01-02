/**
 * amalit-server#9907, slice A: the doors of "support removes a lost sign-in". The act is
 * `lib/signIns/signInRemoval.ts`; this file judges the caller and the input.
 *
 * - `requestSignInRemoval`: a platform administrator as a person on a fresh portal sign-in (`requireFreshPortalPerson`: no
 *   key, App, session, worker, run or impersonation; a sign-in at most ten minutes old), judged before the target is read; a
 *   non-administrator gets one FORBIDDEN whatever the account is. The role is judged again under the act's lock.
 * - `stopSignInRemoval`: the account's person as themselves, or a live platform administrator as themselves; no key, App,
 *   session, worker, run or impersonation, and no fresh sign-in (a stop only keeps access). The answer is the account's own
 *   view for both: no reason and no administrator.
 * - `mySignInRemovals`: the caller's own open requests, as a person as themselves.
 */
import { GraphQLError } from 'graphql';
import { findUnstorableText } from '../../../../../shared/lib/unstorableTextInput.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { requireFreshPortalPerson } from '../../../lib/auth/freshPortalSignIn.js';
import { refuseKeyOrApp, requirePersonAsThemselves } from '../../../lib/auth/personAsThemselves.js';
import { isPlatformAdmin } from '../../../lib/auth/platformRole.js';
import { resolveUserRef } from '../../../lib/entityRef/userRef.js';
import {
  readMySignInRemovals, requestSignInRemoval, SIGN_IN_REMOVAL_REASON_MAX, stopSignInRemoval,
  type RemovalTarget, type SignInRemovalAdminView, type SignInRemovalOwnView,
} from '../../../lib/signIns/signInRemoval.js';


const forbidden = () => new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
// PASSKEY (#10120): the account's passkeys, not a provider sign-in. The same door, the same callers.
const PUBLIC_NAME = { apple: 'APPLE', google: 'GOOGLE', github: 'GITHUB', passkey: 'PASSKEY' } as const satisfies Record<RemovalTarget, string>;
const FROM_PUBLIC: Record<string, RemovalTarget> = { APPLE: 'apple', GOOGLE: 'google', GITHUB: 'github', PASSKEY: 'passkey' };

/** The reason: trimmed, 1 to 1000 code points, and text the database can store. */
function removalReason(reason: string | null | undefined): string {
  const trimmed = (reason ?? '').trim();
  const length = [...trimmed].length;
  if (length < 1 || length > SIGN_IN_REMOVAL_REASON_MAX || findUnstorableText({ reason: trimmed }) !== null) {
    throw new GraphQLError(`A reason of 1-${SIGN_IN_REMOVAL_REASON_MAX} characters is required to remove a sign-in.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  return trimmed;
}

const ownOut = (v: SignInRemovalOwnView) => ({ ...v, provider: PUBLIC_NAME[v.provider] });
const adminOut = (v: SignInRemovalAdminView) => ({ ...v, provider: PUBLIC_NAME[v.provider] });

export const signInRemovalMutations = {
  requestSignInRemoval: async (
    _: unknown, args: { userRef: string; provider: string; reason: string }, ctx: AuthRequest,
  ) => {
    if (!ctx.userId) throw new GraphQLError('requestSignInRemoval requires an authenticated user', { extensions: { code: 'UNAUTHENTICATED' } });
    const actorUserId = await requireFreshPortalPerson(ctx);
    if (!isPlatformAdmin(ctx)) throw forbidden();
    const reason = removalReason(args.reason);
    const provider = FROM_PUBLIC[args.provider];
    if (!provider) throw new GraphQLError('Unknown sign-in provider.', { extensions: { code: 'BAD_USER_INPUT' } });
    const { id: targetUserId } = await resolveUserRef(ctx.db, args.userRef);
    return adminOut(await requestSignInRemoval(ctx.db, { actorUserId, targetUserId, provider, reason }));
  },

  stopSignInRemoval: async (_: unknown, args: { requestId: string }, ctx: AuthRequest) => {
    if (!ctx.userId) throw new GraphQLError('stopSignInRemoval requires an authenticated user', { extensions: { code: 'UNAUTHENTICATED' } });
    refuseKeyOrApp(ctx, forbidden);
    const callerUserId = await requirePersonAsThemselves(ctx, forbidden);
    return ownOut(await stopSignInRemoval(ctx.db, { requestId: args.requestId, callerUserId }));
  },
};

export const signInRemovalQueries = {
  mySignInRemovals: async (_: unknown, __: unknown, ctx: AuthRequest) => {
    refuseKeyOrApp(ctx, forbidden);
    const userId = await requirePersonAsThemselves(ctx, forbidden);
    return (await readMySignInRemovals(ctx.db, userId)).map(ownOut);
  },
};
