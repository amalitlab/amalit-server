/** #3982: Holger model A (gate 6816791184), qualifying cor:api:140:01/:02 for updateApp only. */
import { GraphQLError } from 'graphql';
import { AppNotFoundError, AmbiguousLegacyUrnError } from '../../../../../shared/lib/entityRef/errors.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { isAppParticipant } from '../../../lib/auth/appParticipantRead.js';
import { requireAppManageAccess } from './appManageAccess.js';
import { locateForDelete, type DeleteTarget } from './appInstallState.js';
import { mayReadAppTasks } from './appAccessGate.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

type App = Extract<DeleteTarget, { kind: 'app' }>['app'];
type ReachedApp = { id: string; organizationId: string | null; ownerUserId: string | null };

/** Return management admission, catching only the shared gate's typed denial; infrastructure faults propagate. */
async function mayManage(ctx: Context, app: ReachedApp): Promise<boolean> {
  try {
    await requireAppManageAccess(ctx, app, 'ADMIN');
    return true;
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions.code === 'FORBIDDEN' && e.message === 'Forbidden') return false;
    throw e;
  }
}

/**
 * Shared person participation (also on retained rows), or the existing live key/run-grant read gate. No write authority. An App
 * of a deleted organization is not reached this way (`isAppParticipant` requires the organization live).
 */
async function mayReach(ctx: Context, app: ReachedApp): Promise<boolean> {
  return ctx.userId ? isAppParticipant(ctx, app) : mayReadAppTasks(ctx, app.id);
}

/**
 * The reach half of `updateApp`'s partition (cor:api:140:02): the caller manages the App or takes part in it (a live key or run
 * grant without a person). The self-service App doors (`removeAppMember` on oneself, `detachMemoryFromApp` by `appRef`,
 * `joinApp`; revision 10, QAAQ A and QAAR A) ask it before any anchor or lock, and answer a caller it refuses as they answer a
 * ref that names no App. Reads only; infrastructure faults propagate.
 */
/** Whether the App's owner, its organization or its person, is live: an App whose owner is gone admits no self-service act. */
export async function appOwnerLive(
  db: Context['db'], app: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  return app.organizationId
    ? (await db.organization.findFirst({ where: { id: app.organizationId, deletedAt: null }, select: { id: true } })) !== null
    : (await db.user.findFirst({ where: { id: app.ownerUserId ?? '', deletedAt: null }, select: { id: true } })) !== null;
}

export async function callerReachesApp(ctx: Context, app: ReachedApp): Promise<boolean> {
  return (await mayManage(ctx, app)) || mayReach(ctx, app);
}

/**
 * Locate without disclosing, then partition reach from authority. Preserve current management authority; disclose
 * ambiguity only to a manager of EVERY live claimant. A partial reader learns only their existing reach, never a
 * claimant's identity. State/input checks belong to the caller AFTER this admission, with #3980's locked checks intact.
 */
export async function requireUpdateAppTarget(ctx: Context, ref: string): Promise<App> {
  const target = await locateForDelete(ctx, ref);
  if (target.kind === 'none') throw new AppNotFoundError(ref);
  if (target.kind === 'ambiguous') {
    let allManage = target.candidates.length > 0;
    let anyReach = false;
    for (const app of target.candidates) {
      const manages = await mayManage(ctx, app);
      allManage = allManage && manages;
      // Do not short-circuit later claimants: their read/DB failures must still propagate.
      const reaches = manages || await mayReach(ctx, app);
      anyReach = anyReach || reaches;
    }
    if (allManage) throw new AmbiguousLegacyUrnError(ref);
    if (anyReach) throw authorizationDenied();
    throw new AppNotFoundError(ref);
  }
  if (await mayManage(ctx, target.app)) return target.app;
  if (await mayReach(ctx, target.app)) throw authorizationDenied();
  throw new AppNotFoundError(ref);
}
