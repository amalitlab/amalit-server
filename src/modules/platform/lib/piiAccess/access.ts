/**
 * #6321: who may use an App's personal-data access record. Four standings, each decided from the credential alone:
 *
 * - {@link requireSettingsManager}: whoever manages the App, as a person (writes the list, names the reviewers);
 * - {@link requireLogReader}: that manager, or a reviewer the managers named who is STILL eligible (reads a live App's log);
 * - {@link requireRecordReader}: that reader while the App is live; once it is deleted or uninstalled, its organization's
 *   admins or the person who owns it, and nobody else (#6737);
 * - {@link requireRecorder}: a worker session of the App, or a participant acting as themself (appends, reads the list).
 *
 * A worker session never holds the first three, not even its manager's: the workers are what the record watches, and one that
 * could shorten the list or read the log could hide from it. Every refusal is the one "App not found." a missing App gets.
 */
import { GraphQLError } from 'graphql';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { requirePersonAsThemselves } from '../../../auth/lib/auth/personAsThemselves.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { isAppRefResolutionFailure } from '../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { isId } from '../../../../shared/lib/entityRef/shape.js';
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

export async function requireSettingsManager(ctx: ContextBase, appId: string): Promise<{ app: PiiApp; userId: string }> {
  const userId = await requirePersonAsThemselves(ctx, appNotFound);
  const app = await appManager(ctx, appId);
  if (!app) throw appNotFound();
  return { app, userId };
}

/**
 * The given people who may review this App now: live members of its live organization, or, for an App a person owns, its
 * owner and the App's own members (#6737). An organization's App never takes someone for being a member of the App alone.
 */
export async function eligibleReviewers(db: Pick<Context['db'], 'orgMember' | 'user'>, app: PiiApp, userIds: readonly string[]): Promise<Set<string>> {
  if (app.organizationId === null) {
    const people = await db.user.findMany({
      where: { id: { in: [...userIds] }, deletedAt: null, OR: [{ id: app.ownerUserId ?? '' }, { appMemberships: { some: { appId: app.id } } }] },
      select: { id: true },
    });
    return new Set(people.map((u) => u.id));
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

/** The organizations among `organizationId` (or all) this person administers now. The platform role counts for nothing here. */
export async function administeredOrgIds(db: Pick<Context['db'], 'orgMember'>, userId: string, organizationId?: string): Promise<string[]> {
  const rows = await db.orgMember.findMany({
    where: { userId, ...(organizationId === undefined ? {} : { organizationId }), role: { in: ['ADMIN', 'OWNER'] }, ...LIVE_ORG_MEMBERSHIP },
    select: { organizationId: true },
  });
  return rows.map((r) => r.organizationId);
}

/**
 * Who owned an App that is no longer live: as stored at its deletion (the App's own row may be gone), or, while it is only
 * uninstalled, its current owner. Null for a live or unknown App, and for one deleted before owners were stored.
 */
async function endedAppOwner(db: Context['db'], appId: string): Promise<{ organizationId: string | null; ownerUserId: string | null } | null> {
  const select = { organizationId: true, ownerUserId: true };
  return await db.piiAccessAppOwner.findUnique({ where: { appId }, select })
    ?? db.app.findFirst({ where: { id: appId, deletedAt: null, uninstalledAt: { not: null } }, select });
}

/**
 * The id of the App whose record the caller may read (#6737). A live App keeps {@link requireLogReader}. A deleted or
 * uninstalled one is reached by its id only: `resolveAppRef` finds neither by URN, whose handle may name another App by now.
 * Two may read it: a live ADMIN or OWNER of its organization, at this moment, or the person who owns it. A platform admin, a
 * former manager and a named reviewer are refused, so `requireOrgRole` and `managesApp`, which admit a platform admin, are
 * not the gate here.
 */
export async function requireRecordReader(ctx: Context, ref: string): Promise<string> {
  const userId = await requirePersonAsThemselves(ctx, appNotFound);
  const appId = isId(ref) ? ref : await piiAppId(ctx, ref);
  if (await loadLiveApp(ctx, appId)) return (await requireLogReader(ctx, appId)).id;
  // Asked again here: an App named by its URN can end between that lookup and the live check.
  const owner = ctx.appKeyId || !isId(ref) ? null : await endedAppOwner(ctx.db, appId);
  if (!owner) throw appNotFound();
  const reads = owner.organizationId === null
    ? owner.ownerUserId === userId
    : (await administeredOrgIds(ctx.db, userId, owner.organizationId)).length > 0;
  if (!reads) throw appNotFound();
  return appId;
}

/**
 * The App and the actor a record is stored under. `namedSession` is the entry's session; without one, the request's own
 * bound session counts. A session must be open, the caller's, and a live worker's of this App; then the WORKER is the actor,
 * not the person holding it. With no worker session the actor is the person, as themself.
 */
export async function requireRecorder(ctx: ContextBase, appId: string, namedSession?: string | null): Promise<{ app: PiiApp; actor: PiiActor }> {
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
async function workerOfSession(ctx: ContextBase, appId: string, sessionId: string): Promise<string | null> {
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
