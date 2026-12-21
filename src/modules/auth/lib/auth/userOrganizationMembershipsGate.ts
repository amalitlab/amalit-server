/**
 * #7504 (QSJ C, cor:dmo:040:03): the one decision behind `User.organizationMemberships` and
 * `User.organizationMembershipsWithheld`. The list is withheld (an empty list, flag true) from an App key or run, from a
 * caller who is not a person acting as themselves (a worker session, an admin acting as someone else), and from anyone
 * but the person and a platform admin. Nothing else counts: a deleted organization or an ended membership is left out of
 * a list that was SHOWN, and the flag stays false then.
 *
 * The answer is memoized per request context and User, so the list and the flag, both selected, decide once and cannot
 * disagree. (A context copy, such as a transaction's, decides on its own.)
 */
import type { AuthRequest } from './authRequest.js';
import { requirePersonAsThemselves } from './personAsThemselves.js';
import { isPlatformAdmin } from './platformRole.js';

const decided = new WeakMap<object, Map<string, Promise<boolean>>>();

async function decide(ctx: AuthRequest, userId: string): Promise<boolean> {
  if (ctx.appKeyId) return true;
  const refused = new Error('Unsupported principal');
  try {
    await requirePersonAsThemselves(ctx, () => refused);
  } catch (error) {
    if (error === refused) return true;
    throw error;
  }
  return ctx.userId !== userId && !isPlatformAdmin(ctx);
}

/** True when the memberships of `userId` are withheld from this caller. */
export function organizationMembershipsWithheld(ctx: AuthRequest, userId: string): Promise<boolean> {
  let perUser = decided.get(ctx);
  if (!perUser) decided.set(ctx, (perUser = new Map()));
  let answer = perUser.get(userId);
  if (!answer) perUser.set(userId, (answer = decide(ctx, userId)));
  return answer;
}
