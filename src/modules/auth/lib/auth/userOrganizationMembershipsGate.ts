/**
 * #7504 (QSJ C, cor:dmo:040:03): the one decision behind `User.organizationMemberships` and
 * `User.organizationMembershipsWithheld`. The list is withheld (an empty list, flag true) from an App key or run, from a
 * caller who is not a person acting as themselves (a worker session, an admin acting as someone else), and from anyone
 * but the person and a platform admin. Nothing else counts: a deleted organization or an ended membership is left out of
 * a list that was SHOWN, and the flag stays false then.
 *
 * It has two halves (#7557). What KIND of caller this is does not depend on the User asked about and may read the
 * session row, so it is decided once per request context and remembered. WHOSE memberships are asked for is compared on
 * every call and never remembered, so two Users on one context cannot share an answer.
 *
 * What the memo assumes: the caller's kind is fixed before the first resolver runs. A change that set the session
 * binding, `sessionBindingRefused`, the published actor or the impersonation on a context already asked about would be
 * answered from before the change; give such a caller a new context instead. A context copy (a transaction's) decides on
 * its own. A failed session read is remembered too: every ask of that request fails with the same error, none is
 * answered "shown".
 *
 * That error is thrown on, never read as an answer. Both fields are non-null, so GraphQL nulls the whole `User` (and its
 * parent, where the User is non-null) and reports the error. This is intended: a caller whose kind could not be decided
 * is told neither the list nor whether it was withheld.
 */
import type { AuthRequest } from './authRequest.js';
import { requirePersonAsThemselves } from './personAsThemselves.js';
import { isPlatformAdmin } from './platformRole.js';

const callerKindBarred = new WeakMap<object, Promise<boolean>>();

/**
 * The first test of the caller kind, shared with `Organization.members` (hadron-internal#200): an App key, or a caller with
 * no user (a run with none, an App's credential). Such a caller reads no person's record.
 */
export function isKeyOrUserlessCaller(ctx: Pick<AuthRequest, 'userId' | 'appKeyId'>): boolean {
  return !!ctx.appKeyId || !ctx.userId;
}

/** True for a caller who may read nobody's memberships, their own included: an App key, or not a person as themselves. */
async function decideCallerKindBarred(ctx: AuthRequest): Promise<boolean> {
  if (isKeyOrUserlessCaller(ctx)) return true;
  const refused = new Error('Unsupported principal');
  try {
    await requirePersonAsThemselves(ctx, () => refused);
  } catch (error) {
    if (error === refused) return true;
    throw error;
  }
  return false;
}

/** True when the memberships of `userId` are withheld from this caller. */
export async function areOrganizationMembershipsWithheld(ctx: AuthRequest, userId: string): Promise<boolean> {
  let barred = callerKindBarred.get(ctx);
  if (!barred) callerKindBarred.set(ctx, (barred = decideCallerKindBarred(ctx)));
  return (await barred) || (ctx.userId !== userId && !isPlatformAdmin(ctx));
}
