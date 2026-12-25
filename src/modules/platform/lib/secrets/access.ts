/** Shared App-secret reach and management gates (#3997, #3999; cor:sec:020:02). */
import { Prisma } from '../../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from '../auth/appParticipantRead.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { managesApp, managesAppBatch } from '../auth/appManagement.js';
import { sessionCredentialAppsReached } from '../auth/sessionCredentialReach.js';
import { authorizationDenied } from '../../../auth/lib/auth/authorizationDenied.js';
type AppSecretRow = { id: string; organizationId: string | null; ownerUserId: string | null };

/**
 * A live App: not deleted, not uninstalled, and its organization, when it has one, not deleted (cor:sec:020:02). The one
 * statement of that rule for App secrets, in its two spellings (#4567): this filter and {@link liveAppSql}.
 */
const LIVE_APP: Prisma.AppWhereInput = {
  deletedAt: null, uninstalledAt: null, OR: [{ organizationId: null }, { organization: { deletedAt: null } }],
};

/** {@link LIVE_APP} over the apps table aliased `alias`. `alias` is interpolated: pass a literal, never input. */
export function liveAppSql(alias: string): Prisma.Sql {
  const a = Prisma.raw(`"${alias.replace(/"/g, '')}"`);
  return Prisma.sql`(${a}.deleted_at IS NULL AND ${a}.uninstalled_at IS NULL AND (${a}.organization_id IS NULL
    OR EXISTS (SELECT 1 FROM organizations live_org WHERE live_org.id = ${a}.organization_id AND live_org.deleted_at IS NULL)))`;
}

/** The App when it is live ({@link LIVE_APP}); null otherwise. */
export async function loadLiveApp(ctx: ContextBase, appId: string): Promise<AppSecretRow | null> {
  return ctx.db.app.findFirst({ where: { id: appId, ...LIVE_APP }, select: { id: true, organizationId: true, ownerUserId: true } });
}

/**
 * The caller as a MEMBER of a live App (cor:sec:020:02): a person acting as themselves who participates in the App. An
 * App key (no user), an impersonated session and a run are not members and see and change nothing. Returns the App row,
 * or null. A bound worker session is its driving person's session, so it passes when that person is a member.
 */
export async function appMember(ctx: ContextBase, appId: string): Promise<AppSecretRow | null> {
  if (!ctx.userId || ctx.appKeyId || ctx.impersonation || isRunPrincipal(ctx)) return null;
  const app = await loadLiveApp(ctx, appId);
  if (!app) return null;
  return (await isAppParticipant(ctx, app)) ? app : null;
}

export async function requireAppMember(ctx: ContextBase, appId: string): Promise<AppSecretRow> {
  const app = await appMember(ctx, appId);
  if (!app) throw authorizationDenied();
  return app;
}

/**
 * Whoever manages the live App, as a person acting as themselves (cor:dmo:050:12). A worker session's credential manages
 * only Apps of its own App's owner, whatever its holder manages (#7970, QWK A): another owner's App is as no App.
 */
export async function appManager(ctx: ContextBase, appId: string): Promise<AppSecretRow | null> {
  if (!ctx.userId || ctx.appKeyId || ctx.impersonation || isRunPrincipal(ctx)) return null;
  const app = await loadLiveApp(ctx, appId);
  if (!app || (await credentialBound(ctx, [app])).length === 0) return null;
  return (await managesApp(ctx, app, 'secret')) ? app : null;
}

/** #7970: the Apps of `apps` the caller's worker session credential reaches; all of them for a caller without one. */
async function credentialBound<A extends AppSecretRow>(ctx: ContextBase, apps: A[]): Promise<A[]> {
  return ctx.workerCredential ? sessionCredentialAppsReached(ctx.db, ctx.workerCredential.id, apps) : apps;
}

/**
 * {@link appManager} for many Apps at once, judged per App: the live App rows the caller manages (#4567; the rows, for a
 * caller that reads them next, #7312). For a read; a write keeps {@link appManager} under its held anchors.
 */
export async function managedApps(ctx: ContextBase, appIds: string[]): Promise<AppSecretRow[]> {
  if (!ctx.userId || ctx.appKeyId || ctx.impersonation || isRunPrincipal(ctx)) return [];
  const apps = await credentialBound(ctx, await ctx.db.app.findMany({ where: { id: { in: appIds }, ...LIVE_APP }, select: { id: true, organizationId: true, ownerUserId: true } }));
  const manages = await managesAppBatch(ctx, apps, 'secret');
  return apps.filter((app) => manages.get(app.id) === true);
}

/** {@link managedApps}, as the ids. */
export async function appsManaged(ctx: ContextBase, appIds: string[]): Promise<Set<string>> {
  return new Set((await managedApps(ctx, appIds)).map((app) => app.id));
}

/** The authority anchors an App secret write depends on: the App, and its organization when it has one. */
export function appAnchors(app: AppSecretRow) {
  return [
    { kind: 'app' as const, id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
  ];
}

