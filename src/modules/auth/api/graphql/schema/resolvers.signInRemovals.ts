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
 * - `openSignInRemovalsPage` (#10154): support's list of the open requests, oldest first: a platform administrator as a person as
 *   themselves, the callers `stopSignInRemoval` admits as an administrator (no key, App, session, worker, run or impersonation),
 *   judged before anything is read; anyone else gets one FORBIDDEN. Not on MCP.
 */
import { GraphQLError } from 'graphql';
import { listPageArgs } from '../../../../../shared/lib/listPage.js';
import { findUnstorableText } from '../../../../../shared/lib/unstorableTextInput.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { requireFreshPortalPerson } from '../../../lib/auth/freshPortalSignIn.js';
import { refuseKeyOrApp, requirePersonAsThemselves } from '../../../lib/auth/personAsThemselves.js';
import { isPlatformAdmin } from '../../../lib/auth/platformRole.js';
import { resolveUserRef } from '../../../lib/entityRef/userRef.js';
import {
  readMySignInRemovals, readOpenSignInRemovals, requestSignInRemoval, SIGN_IN_REMOVAL_REASON_MAX, stopSignInRemoval,
  type SignInRemovalAdminView, type SignInRemovalOwnView,
} from '../../../lib/signIns/signInRemoval.js';
import type { LinkProvider } from '../../../lib/signIns/records.js';

const forbidden = () => new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
const PUBLIC_NAME = { apple: 'APPLE', google: 'GOOGLE', github: 'GITHUB' } as const satisfies Record<LinkProvider, string>;
const FROM_PUBLIC: Record<string, LinkProvider> = { APPLE: 'apple', GOOGLE: 'google', GITHUB: 'github' };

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

  openSignInRemovalsPage: async (_: unknown, args: { first?: number | null; after?: string | null; offset?: number | null }, ctx: AuthRequest) => {
    if (!ctx.userId) throw new GraphQLError('openSignInRemovalsPage requires an authenticated user', { extensions: { code: 'UNAUTHENTICATED' } });
    refuseKeyOrApp(ctx, forbidden);
    const callerUserId = await requirePersonAsThemselves(ctx, forbidden);
    // The caller is judged before the page arguments, so a person who is no administrator gets FORBIDDEN whatever they send.
    // The role is judged again, on the account's row, under the read's own transaction (`readOpenSignInRemovals`).
    if (!isPlatformAdmin(ctx)) throw forbidden();
    const window = listPageArgs(args, 'openSignInRemovals', 'createdAt-asc-id-asc');
    const page = await readOpenSignInRemovals(ctx.db, { callerUserId, window });
    return { ...page, items: page.items.map((i) => ({ ...adminOut(i), notice: i.notice, noticeSentAt: i.noticeSentAt, waitingPastDate: i.waitingPastDate })) };
  },
};
