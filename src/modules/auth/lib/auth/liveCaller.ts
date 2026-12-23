// The caller as the database knows them NOW — #1748 cycle 1 (Diego P2-1, P2-2, P2-6).
//
// A request's `ctx.roles` come from the credential presented, which can be older
// than a demotion. Anything that expands what a caller may see or stamp beyond
// "their own" (a manager reads every worker's wakes; a manager's post is
// budget-exempt for good) reloads the platform roles from the user row first, as
// `withAuthorizedTx` does for writes, and drops the request's memoized access
// decisions. An impersonated caller has no platform roles by design.
//
// #6153: moved here from `team/lib/tickers/` (it reads only the caller: the user row and the request's own
// fields), so that `specs` and `team` both reach it by an import of a module below them. Generic over the context
// it is given, like `withoutRequestCaches`: a caller that holds `core`'s larger `Context` gets that context back.

import type { Prisma } from '../../../../generated/prisma/index.js';
import { carriesNoPlatformRole } from './platformRole.js';
import { type AuthRequestBase, type TxContext, type WithoutRequestCaches, withoutRequestCaches } from './authRequest.js';

/**
 * The caller with live roles and no memoized decisions, or null when the user is gone. #7659: given `tx` the result is a
 * {@link TxContext} (its `db` is that transaction); without it, a context with the request's own client.
 */
export async function liveCaller<C extends AuthRequestBase>(ctx: C, tx: Prisma.TransactionClient): Promise<TxContext<C> | null>;
export async function liveCaller<C extends AuthRequestBase>(ctx: C): Promise<WithoutRequestCaches<C> | null>;
export async function liveCaller<C extends AuthRequestBase>(ctx: C, tx?: Prisma.TransactionClient): Promise<WithoutRequestCaches<C> | TxContext<C> | null> {
  const base: WithoutRequestCaches<C> | TxContext<C> = tx ? withoutRequestCaches(ctx, tx) : withoutRequestCaches(ctx);
  if (!ctx.userId) return base;
  const user = await base.db.user.findUnique({ where: { id: ctx.userId }, select: { roles: true, deletedAt: true } });
  if (!user || user.deletedAt) return null;
  return { ...base, roles: carriesNoPlatformRole(ctx) ? [] : user.roles };
}
