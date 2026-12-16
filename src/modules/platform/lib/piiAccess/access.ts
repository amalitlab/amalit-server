/**
 * #6321: who may use an App's personal-data access record. Three standings, each decided from the credential alone:
 *
 * - {@link requireSettingsManager}: whoever manages the App, as a person (writes the list, names the reviewers);
 * - {@link requireLogReader}: that manager, or a reviewer the managers named who is STILL eligible (reads the log);
 * - {@link requireRecorder}: a worker session of the App, or a participant acting as themself (appends, reads the list).
 *
 * A worker session never holds the first two, not even its manager's: the workers are what the record watches, and one that
 * could shorten the list or read the log could hide from it. Every refusal is the one "App not found." a missing App gets.
 */
import { GraphQLError } from 'graphql';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { requirePersonAsThemselves } from '../../../auth/lib/auth/personAsThemselves.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { isAppRefResolutionFailure } from '../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { resolveAppRef } from '../entityRef/appRef.js';
import { isAppParticipant } from '../auth/appParticipantRead.js';
import { appManager, loadLiveApp } from '../secrets/access.js';
import { loadSessionBinding } from '../sessionBinding.js';
import { appPrincipalMayWriteSession } from '../sessionOwnership.js';

export type PiiApp = NonNullable<Awaited<ReturnType<typeof loadLiveApp>>>;
/** The stored actor: a worker with the session it was judged by, or a person. Never both. */
export type PiiActor = { workerId: string; sessionId: string } | { actorUserId: string };

export const appNotFound = () => new GraphQLError('App not found.', { extensions: { code: 'APP_NOT_FOUND' } });

/** The App id a reference names; a reference that names nothing gets the same refusal as an App out of reach. */
export async function piiAppId(ctx: Context, ref: string): Promise<string> {
  try {
    return (await resolveAppRef(ctx.db, ref)).id;
  } catch (e) {
    if (isAppRefResolutionFailure(e)) throw appNotFound();
    throw e;
  }
}

export async function requireSettingsManager(ctx: Context, appId: string): Promise<{ app: PiiApp; userId: string }> {
  const userId = await requirePersonAsThemselves(ctx, appNotFound);
  const app = await appManager(ctx, appId);
  if (!app) throw appNotFound();
  return { app, userId };
}

/** The given people who may review this App now: live members of its live organization, or a person-owned App's owner. */
export async function eligibleReviewers(db: Pick<Context['db'], 'orgMember' | 'user'>, app: PiiApp, userIds: readonly string[]): Promise<Set<string>> {
  if (app.organizationId === null) {
    const owner = userIds.filter((id) => id === app.ownerUserId);
    return new Set((await db.user.findMany({ where: { id: { in: owner }, deletedAt: null }, select: { id: true } })).map((u) => u.id));
  }
  const members = await db.orgMember.findMany({
    where: { organizationId: app.organizationId, userId: { in: [...userIds] }, user: { deletedAt: null }, ...LIVE_ORG_MEMBERSHIP },
    select: { userId: true },
  });
  return new Set(members.map((m) => m.userId));
}

export async function requireLogReader(ctx: Context, appId: string): Promise<PiiApp> {
  const userId = await requirePersonAsThemselves(ctx, appNotFound);
  const managed = await appManager(ctx, appId);
  if (managed) return managed;
  const app = ctx.appKeyId ? null : await loadLiveApp(ctx, appId);
  if (!app) throw appNotFound();
  const named = await ctx.db.appSecurityReviewer.findUnique({ where: { appId_userId: { appId, userId } }, select: { userId: true } });
  // Being named is not enough: the row outlives a membership, and a revoked membership must not authorize.
  if (!named || !(await eligibleReviewers(ctx.db, app, [userId])).has(userId)) throw appNotFound();
  return app;
}

/**
 * The App and the actor a record is stored under. `namedSession` is the entry's session; without one, the request's own
 * bound session counts. A session must be open, the caller's, and a live worker's of this App; then the WORKER is the actor,
 * not the person holding it. With no worker session the actor is the person, as themself.
 */
export async function requireRecorder(ctx: Context, appId: string, namedSession?: string | null): Promise<{ app: PiiApp; actor: PiiActor }> {
  if (ctx.impersonation || ctx.sessionBindingRefused || isRunPrincipal(ctx)) throw appNotFound();
  if (namedSession && ctx.sessionId && namedSession !== ctx.sessionId) throw appNotFound();
  const app = await loadLiveApp(ctx, appId);
  if (!app) throw appNotFound();
  if (ctx.userId) {
    if (ctx.appKeyId || !(await isAppParticipant(ctx, app))) throw appNotFound();
  } else if (ctx.appId !== app.id) throw appNotFound();

  const sessionId = namedSession ?? ctx.sessionId;
  const worker = sessionId ? await workerOfSession(ctx, app.id, sessionId) : null;
  if (worker && sessionId) return { app, actor: { workerId: worker, sessionId } };
  // A NAMED session that is no worker's of this App is refused, never read as "no session".
  if (namedSession) throw appNotFound();
  return { app, actor: { actorUserId: await requirePersonAsThemselves(ctx, appNotFound) } };
}

/** The live worker of this App behind the caller's own open session, or null. */
async function workerOfSession(ctx: Context, appId: string, sessionId: string): Promise<string | null> {
  const { binding } = await loadSessionBinding(ctx.db, ctx, sessionId);
  if (!binding?.actor.workerId) return null;
  const session = await ctx.db.session.findUnique({
    where: { id: sessionId },
    select: { appId: true, userId: true, launchOperationId: true, worker: { select: { id: true, appId: true, retiredAt: true } } },
  });
  if (!session?.worker || session.worker.appId !== appId || session.worker.retiredAt) return null;
  // An App key owns every unlaunched session of its App for binding; it may speak only for the ones no person is behind.
  if (!ctx.userId && !(await appPrincipalMayWriteSession(ctx.db, ctx, session))) return null;
  return session.worker.id;
}
