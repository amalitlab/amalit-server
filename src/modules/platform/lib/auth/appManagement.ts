/**
 * "Whoever manages the App" for agent tasks (cor:agt:050:09) and their alarms
 * and availability (cor:agt:060:08, :09), as cor:acl:010:01 defines it since
 * Holger's ruling of 2026-10-10 (team chat #7790, re-routed in #7821; #1731):
 *
 *   - the App's user-owner;
 *   - any `owner`-role AppMember (#5978: of a user-owned App, or an org-owned App
 *     whose organization is live), with the same rights as `App.ownerUserId`
 *     ("a company may have turn-over and needs to maintain multiple owners");
 *   - a live ADMIN / OWNER of an org-owned App's org;
 *   - a platform ADMIN / OWNER: for an org-owned App except the acts that let them in
 *     ({@link PLATFORM_ADMIN_NOT_ON_ORG_APP}, #7044), for a USER-owned App only for the acts
 *     {@link PLATFORM_ADMIN_ACTS} admits (#1734).
 *
 * This replaces the strict reading (#1713, Rook's P1-1) that excluded the last
 * two arms. Its first reason is gone: `joinApp` never hands out `owner` since
 * #1714/#1718 (self-join is opt-in, and its role is never `owner`), so an
 * owner-role row is always granted by a manager, never self-granted. Its second
 * is overruled: platform admins may do everything except read personal and
 * private memories they don't own or hold a share for.
 *
 * Kept from the strict predicate: it is identity-scoped, so never under
 * impersonation, and a principal with no user (an App key) never manages.
 *
 * `ctx.roles` is read as given. The task writes pass the transaction context,
 * whose platform roles `withAuthorizedTx` re-reads from the user row, so a
 * stale token's role grants nothing.
 */

import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { log } from '../../../../shared/lib/log/index.js';
import { cachedManagerOrgRole } from '../../../auth/lib/auth/managerOrgRoles.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { sessionCredentialAppsReached } from './sessionCredentialReach.js';

/**
 * #1734 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, hrn:node:hadronmemory.com:specs:cor:acl:010:01): which acts of
 * managing an App a platform ADMIN / OWNER has through that role alone. On a USER-owned App this table is the whole answer
 * (the name was `PLATFORM_ADMIN_ON_PERSONAL_APP` until #7242); on an organization's App the role gives every act but those
 * of {@link PLATFORM_ADMIN_NOT_ON_ORG_APP}, so `AppManagerAct` is defined here for both. On a user-owned App they have no
 * membership: they administer the App, they do not read what is in it, run its machines, or let themselves in. Every other arm of {@link managesApp} ignores the act. A
 * door that names no act gives them nothing on a user-owned App, so a new door is closed until someone decides.
 */
const PLATFORM_ADMIN_ACTS = {
  /**
   * Members, listing and revoking App keys, settings, uninstalling an Agent, directing tasks (an assignment commands no
   * host); nothing that returns content.
   */
  manage: true,
  /**
   * Deleting, uninstalling or reinstalling the App itself (#6717, QMN = A, hrn:node:hadronmemory.com:specs:cor:dmo:050:21).
   * An act of its own because an owner-role AppMember, who manages the App, may not: ask it through
   * `requireAppLifecycleAccess`, never through {@link managesApp}, whose member arm would admit them.
   */
  'app-lifecycle': true,
  /** Taking a host out of the App: it revokes that host's keys, which `manage` may do one by one. */
  'host-remove': true,
  /** Minting or rotating an App key: the key is handed to the caller and reads what the App's owner may read. */
  'key-issue': false,
  /** Who reports to whom: the worker reported to may command its reports' host, so a line could hand the caller that. */
  'reporting-line': false,
  /** Commanding a host, or a door that causes a host command: those run on the owner's machine (#1734, QHX = B). */
  'host-command': false,
  /** Reading a run, or launching one, which acts with the owner's data and provider keys. */
  'run-read': false,
  'run-launch': false,
  /** A right that rests on reading the App's content: prompts, install-memory text, team notes, attaching a memory. */
  content: false,
  /**
   * Becoming a member of the App, or changing one's own role in it. `false` here and in {@link PLATFORM_ADMIN_NOT_ON_ORG_APP}
   * means "managed in one's own right": {@link appsManagedOnlyByPlatformRole} asks `managesAppBatch` for this act, and an App
   * the caller manages only by the platform role is one where the answer is `false`. Change what this act means and that
   * function changes with it (pinned in `platformAdminOrgApp7044.test.ts`).
   */
  'self-admission': false,
  /** Taking a worker's name, which opens its working memory. */
  'hold-worker': false,
  /** Giving or issuing a grant, or a key scope, which could admit the giver. */
  'grant-give': false,
  /** The App's secrets. */
  secret: false,
} as const satisfies Record<string, boolean>;

export type AppManagerAct = keyof typeof PLATFORM_ADMIN_ACTS;

/**
 * #7044 (QLY = A, hrn:node:hadronmemory.com:specs:cor:acl:010:01, "An admin never lets themselves in"): the acts the
 * platform role does NOT give on an ORGANIZATION's App, because each hands the caller access they did not have. Every
 * other act, and one left unnamed, it gives there. Taking a worker's name is refused too, but not here: an ordinary
 * participant of an organization's App may take one, so that asks participation, not management (`mayTakeWorkerOfApp`).
 */
const PLATFORM_ADMIN_NOT_ON_ORG_APP: ReadonlySet<AppManagerAct> = new Set<AppManagerAct>(['key-issue', 'self-admission']);

/**
 * The caller fields this predicate reads — a structural slice of the GraphQL Context. `workerCredential` is a worker
 * session's credential (#1880): with it, the caller manages only Apps of the owner of the credential's own App
 * ({@link credentialAppsReached}). The field is REQUIRED (#8140): a context built by hand from the caller's keeps it (a spread
 * does), and one that judges another person (a grant's issuer) sets it to `null` and says so where it is built, so a
 * context that silently drops the credential no longer compiles.
 */
export type AppManagerCaller = {
  db: Pick<PrismaClient, 'orgMember' | 'appMember' | 'workerSessionCredential' | 'app'>;
  userId?: string;
  impersonation?: unknown;
  roles?: readonly string[];
  clientId?: string | null;
  workerCredential: Readonly<{ id: string }> | null;
};

/** The caller fields the identity-only part of the predicate reads. */
type ManagerIdentity = Pick<AppManagerCaller, 'userId' | 'impersonation' | 'roles' | 'clientId'>;
/** A platform ADMIN / OWNER by the roles the caller carries. */
const holdsPlatformRole = (caller: Pick<AppManagerCaller, 'roles'>): boolean =>
  caller.roles?.includes('ADMIN') === true || caller.roles?.includes('OWNER') === true;

type ManagedApp = { id: string; organizationId: string | null; ownerUserId: string | null };

/**
 * The owner-role AppMember arm, in one place (#5978, #6007; hadron-internal#125, QABF = C; cor:dmo:050:12). On an
 * ORGANIZATION's App the role counts only while the App's owner is live AND its holder is a live member of that
 * organization ({@link LIVE_ORG_MEMBERSHIP}, the meaning the org-admin arm already carries): the organization not
 * soft-deleted (#5978), the person's own `OrgMember` row not deleted. A USER-owned App has no organization, so its
 * owner-role members count as before. The AppMember row is never read alone: a row whose holder is not a member (older
 * than the write-time check in `ensureAppMember`, or one a departure did not reach) authorizes nothing, and a rejoin
 * brings back no role the departure delete (`endDepartedMemberGrants`) removed. Read from the App row in the same
 * query, never from the caller's projection. Reversible: restoring the organization, or joining it, restores the
 * management of a row that is still there. Every reader of the role goes through one of the two forms below, so
 * {@link managesApp}, {@link managesAppBatch}, the manager list, the install-memory listing, the question-log gate and
 * the account-login candidates cannot drift.
 */
const liveAppOwnerOf = (holder: Prisma.OrgMemberWhereInput): Prisma.AppWhereInput => ({
  OR: [{ ownerUserId: { not: null } }, { organization: { deletedAt: null, members: { some: { ...holder, ...LIVE_ORG_MEMBERSHIP } } } }],
});

/**
 * The owner-role rows OF ONE PERSON that count (for `managesApp`, the batch, a listing of one caller's Apps). Spread
 * into an `appMember` `where`, or into `members: { some: … }` of an App. Its conditions sit in `AND`, so a caller's own
 * `app` filter never replaces them.
 */
export const ownerRoleOfPerson = (userId: string): Prisma.AppMemberWhereInput => ({
  role: 'owner',
  userId,
  AND: [{ app: liveAppOwnerOf({ userId }) }],
});

/**
 * The owner-role rows OF ONE APP that count (the manager list, the login candidates): on an organization's App the holder
 * must be a live member of that organization. `app` is the row the caller already has, and its claims are checked against
 * the App row in the same query. It fails closed: only a user-owner id on it lifts the membership condition, and a row
 * naming neither owner admits nobody.
 */
export const ownerRolesOfApp = (app: { id: string; organizationId: string | null; ownerUserId: string | null }): Prisma.AppMemberWhereInput => {
  const scope: Prisma.AppMemberWhereInput[] =
    typeof app.ownerUserId === 'string'
      ? [{ app: { ownerUserId: app.ownerUserId } }]
      : typeof app.organizationId === 'string'
        ? [
            { app: { organizationId: app.organizationId, organization: { deletedAt: null } } },
            { user: { memberships: { some: { organizationId: app.organizationId, ...LIVE_ORG_MEMBERSHIP } } } },
          ]
        : [{ userId: { in: [] } }];
  return { appId: app.id, role: 'owner', AND: scope };
};

/**
 * #1734: does the platform role alone give this caller this act on a USER-owned App? Acting as themselves only: never
 * under impersonation, as an App key (no user) or as a run. The one place that arm is decided: {@link managesApp} asks
 * it, and so does the App gate of the doors on the tenant gate (`requireAppManageAccess`, `requireAppLifecycleAccess`).
 */
export function platformAdminManagesPersonalApp(
  caller: ManagerIdentity, app: Pick<ManagedApp, 'ownerUserId'>, act: AppManagerAct | undefined,
): boolean {
  if (app.ownerUserId === null || act === undefined || !PLATFORM_ADMIN_ACTS[act]) return false;
  if (!caller.userId || caller.impersonation || isRunPrincipal(caller)) return false;
  return holdsPlatformRole(caller);
}

/**
 * #1734, #7044: the Apps among `apps` that the platform role is this caller's ONLY claim to manage. There they may not
 * make themselves a member, by any door: `ensureAppMember` (their own role included), `joinApp` (`App.selfJoin` reads this
 * too, but from the roles the request carries where `joinApp` reads the live ones, so a token older than a role change can make
 * the two disagree: `joinApp`'s answer decides), and the owner row `createApp` gives its creator. They choose which Agents stay
 * installed, and the oldest one left decides whether an App is open, so joining an open App admits themselves as well.
 * Empty for anyone without the platform role. Pass a transaction context to decide on live roles and memberships.
 */
export async function appsManagedOnlyByPlatformRole(ctx: AppManagerCaller, apps: readonly ManagedApp[]): Promise<ReadonlySet<string>> {
  if (!ctx.userId || ctx.impersonation || !holdsPlatformRole(ctx)) return new Set();
  const ownRight = await managesAppBatch(ctx, apps, 'self-admission');
  return new Set(apps.filter((app) => !ownRight.get(app.id)).map((app) => app.id));
}

/** {@link appsManagedOnlyByPlatformRole} for one App. */
export async function managesOnlyByPlatformRole(ctx: AppManagerCaller, app: ManagedApp): Promise<boolean> {
  return (await appsManagedOnlyByPlatformRole(ctx, [app])).has(app.id);
}

/**
 * hadron-internal#162, #192 (hrn:node:hadronmemory.com:specs:cor:dmo:050:13): the signing rule of `bootprompt.compile.approve`
 * (`APP_MANAGER_OWN_RIGHT`) for one App: the caller manages it ({@link managesApp}, act `grant-give`) and not by a platform role
 * alone. The one predicate the issuer gate (issuers.ts) and the grant's use-time recheck (bootPromptGrant.ts) both ask.
 */
export async function managesAppInOwnRight(ctx: AppManagerCaller, app: ManagedApp): Promise<boolean> {
  return (await managesApp(ctx, app, 'grant-give')) && !(await managesOnlyByPlatformRole(ctx, app));
}

/**
 * The decision a caller's identity and the App's ownership class settle without
 * a query: a boolean, or the lookups still needed (`orgId` is the org whose
 * ADMIN/OWNER arm to ask, null when the App has none; the owner-role arm is
 * always asked). One fold shared by {@link managesApp} and
 * {@link managesAppBatch}, so the two cannot drift.
 */
function planManagesApp(caller: ManagerIdentity, app: ManagedApp, act: AppManagerAct | undefined): boolean | { orgId: string | null } {
  if (!caller.userId || caller.impersonation) return false;
  // Branch on the ownership CLASS first (findings:org-xor-owner-null-comparison-bypass).
  if (app.ownerUserId !== null && caller.userId === app.ownerUserId) return true;
  if (platformRoleManagesApp(caller, app, act)) return true;
  return { orgId: app.ownerUserId === null ? app.organizationId : null };
}

/**
 * The platform-role arm of {@link planManagesApp}, one function so `App.viewerManageSources` (#8697, {@link appManageFactsBatch})
 * asks the very test the gate does: on an ORGANIZATION's App every act but {@link PLATFORM_ADMIN_NOT_ON_ORG_APP}, on a USER-owned
 * one only {@link platformAdminManagesPersonalApp}'s table. The caller's identity (a user, no impersonation) is the fold's to check first.
 */
function platformRoleManagesApp(caller: ManagerIdentity, app: ManagedApp, act: AppManagerAct | undefined): boolean {
  if (app.ownerUserId === null && app.organizationId !== null) {
    return holdsPlatformRole(caller) && !(act !== undefined && PLATFORM_ADMIN_NOT_ON_ORG_APP.has(act));
  }
  return platformAdminManagesPersonalApp(caller, app, act);
}

/**
 * hadron-internal#190 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, QWK A): the Apps of `apps` a caller with a worker
 * session's credential may manage at all: those of the organization (or person) that owns the credential's own App,
 * whatever its holder manages. Every App for any other caller. Asked by {@link managesApp} and {@link managesAppBatch}
 * after the identity fold and before any membership read, so every door that asks them, and every door added later,
 * is bounded without a check of its own. It only takes away: an App it keeps is still judged by the arms below.
 * The credential's row is read on every call (`sessionCredentialAppsReached`), never memoized on the caller, so a
 * credential caller costs one more read per {@link managesApp} call: judge many Apps with {@link managesAppBatch}, which
 * reads it once. A row that is gone reaches no App, its own included.
 */
async function credentialAppsReached<A extends ManagedApp>(ctx: AppManagerCaller, apps: readonly A[]): Promise<readonly A[]> {
  if (!ctx.workerCredential || apps.length === 0) return apps;
  return sessionCredentialAppsReached(ctx.db, ctx.workerCredential.id, apps);
}

/**
 * Does the caller manage this App (cor:acl:010:01, #7790)? Pass a transaction
 * client in `ctx.db` to evaluate under the caller's transaction (#1713 review,
 * Diego P2-A); the task writes also hold the caller's AppMember row FOR SHARE
 * there, so a demotion can't commit between this check and the write.
 * `act` names what the caller is about to do; it decides only how far a platform admin's role reaches (#1734, #7044).
 * A worker session's credential manages only Apps of its own App's owner ({@link credentialAppsReached}).
 */
export async function managesApp(ctx: AppManagerCaller, app: ManagedApp, act?: AppManagerAct): Promise<boolean> {
  const plan = planManagesApp(ctx, app, act);
  if (plan === false) return false;
  if ((await credentialAppsReached(ctx, [app])).length === 0) return false;
  if (plan === true) return true;
  if (plan.orgId !== null) {
    const admin = await ctx.db.orgMember.findFirst({
      where: {
        organizationId: plan.orgId,
        userId: ctx.userId!,
        ...LIVE_ORG_MEMBERSHIP,
        role: { in: ['ADMIN', 'OWNER'] },
      },
      select: { userId: true },
    });
    if (admin) return true;
  }
  const owner = await ctx.db.appMember.findFirst({
    where: { appId: app.id, ...ownerRoleOfPerson(ctx.userId!) },
    select: { userId: true },
  });
  return owner !== null;
}

/**
 * The one pass over the memberships behind {@link managesAppBatch} and {@link appManageFactsBatch}: the same
 * {@link planManagesApp} fold, with the two membership lookups batched into one query each. `everyArm` also reads the rows
 * of an App the identity alone already settles, so that every claim on it can be named (#8772); without it they are not read.
 */
async function managerRows(
  ctx: AppManagerCaller, apps: readonly ManagedApp[], act: AppManagerAct | undefined, everyArm: boolean,
): Promise<{ verdict: Map<string, boolean>; adminRole: Map<string, string>; ownedApps: Set<string> }> {
  const verdict = new Map<string, boolean>();
  const pending: Array<{ app: ManagedApp; orgId: string | null; settled: boolean }> = [];
  // The credential's bound, as in managesApp: one read of its row for the whole batch.
  const reached = new Set((await credentialAppsReached(ctx, apps)).map((app) => app.id));
  for (const app of apps) {
    const plan = reached.has(app.id) && planManagesApp(ctx, app, act);
    if (plan === false || (plan === true && !everyArm)) verdict.set(app.id, plan);
    // The org arm to ask is the plan's own; only an App the identity settles (read for its names) has none in its plan.
    else pending.push({ app, orgId: plan !== true ? plan.orgId : app.ownerUserId === null ? app.organizationId : null, settled: plan === true });
  }
  if (pending.length === 0) return { verdict, adminRole: new Map(), ownedApps: new Set() };
  const orgIds = [...new Set(pending.flatMap((p) => (p.orgId !== null ? [p.orgId] : [])))];
  const [admins, owners] = await Promise.all([
    orgIds.length === 0
      ? Promise.resolve([] as Array<{ organizationId: string; role: string }>)
      : ctx.db.orgMember.findMany({
          where: { organizationId: { in: orgIds }, userId: ctx.userId!, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] } },
          select: { organizationId: true, role: true },
        }),
    ctx.db.appMember.findMany({
      where: { appId: { in: pending.map((p) => p.app.id) }, ...ownerRoleOfPerson(ctx.userId!) },
      select: { appId: true },
    }),
  ]);
  const adminRole = new Map(admins.map((a) => [a.organizationId, a.role]));
  const ownedApps = new Set(owners.map((o) => o.appId));
  for (const { app, orgId, settled } of pending) {
    verdict.set(app.id, settled || (orgId !== null && adminRole.has(orgId)) || ownedApps.has(app.id));
  }
  return { verdict, adminRole, ownedApps };
}

/**
 * {@link managesApp} for many Apps at once (#2109, `App.viewerManages`): the
 * same {@link planManagesApp} fold, with the two membership lookups batched into
 * one query each instead of one pair per App. Read-only, for a read-time fact;
 * the write paths keep {@link managesApp} and their held anchors.
 */
export async function managesAppBatch(ctx: AppManagerCaller, apps: readonly ManagedApp[], act?: AppManagerAct): Promise<Map<string, boolean>> {
  return (await managerRows(ctx, apps, act, false)).verdict;
}

/**
 * #8697: one reason the caller manages an App: the claims {@link managesApp} counts, each named once. `owner` is the App's
 * user-owner, `platform-role` a platform ADMIN / OWNER (`role` is the one held), `org-role` a live ADMIN / OWNER of the App's
 * organization (`organizationId`, the role held), `app-member` an owner-role AppMember of a live owner. They are the caller's OWN
 * claims: nothing here names another member.
 */
export type AppManageSource =
  | { kind: 'owner'; role: 'owner' }
  | { kind: 'platform-role'; role: 'ADMIN' | 'OWNER' }
  | { kind: 'org-role'; role: string; organizationId: string }
  | { kind: 'app-member'; role: 'owner' };

/**
 * #8697 (`App.viewerManageSources`): WHY the caller manages each of `apps`, for the act `manage` that `App.viewerManages` asks,
 * with that verdict itself. Never a second gate: both come from one {@link managerRows} pass (the identity fold, the worker
 * credential's bound, every arm; #8772), so a source is named only for an App the fold admits, and an App it refuses has `[]`.
 * Each arm is named with the gate's own pieces ({@link platformRoleManagesApp} and the rows the verdict was decided on).
 * An App the fold admits and no arm names (a drift between the two) answers `[]` and is logged. Strongest first: owner,
 * platform role, org role, owner-role membership. Read-only; two membership queries for all of `apps`.
 */
export async function appManageFactsBatch(
  ctx: AppManagerCaller, apps: readonly ManagedApp[],
): Promise<{ verdict: Map<string, boolean>; sources: Map<string, AppManageSource[]> }> {
  const out = new Map<string, AppManageSource[]>(apps.map((app) => [app.id, []]));
  const { verdict, adminRole, ownedApps } = await managerRows(ctx, apps, 'manage', true);
  for (const app of apps) {
    if (!verdict.get(app.id)) continue;
    const userId = ctx.userId!; // a manager has a user (planManagesApp)
    const sources = out.get(app.id)!;
    if (app.ownerUserId !== null && app.ownerUserId === userId) sources.push({ kind: 'owner', role: 'owner' });
    if (platformRoleManagesApp(ctx, app, 'manage')) sources.push({ kind: 'platform-role', role: ctx.roles?.includes('OWNER') ? 'OWNER' : 'ADMIN' });
    const orgRole = app.ownerUserId === null && app.organizationId !== null ? adminRole.get(app.organizationId) : undefined;
    if (orgRole !== undefined) sources.push({ kind: 'org-role', role: orgRole, organizationId: app.organizationId! });
    if (ownedApps.has(app.id)) sources.push({ kind: 'app-member', role: 'owner' });
    // Degrades to [] and is logged, never thrown: a throw would fail every App of the same-tick batch through a non-null
    // field (#8716 review). A drift of the RULES is what the all-callers sweep in the #8697 test catches.
    if (sources.length === 0) {
      log.warn({ event: 'app.manage_sources_unnamed', appId: app.id, userId }, 'an App is managed and no source names why');
    }
  }
  return { verdict, sources: out };
}

/**
 * #2045 (R23, cor:agt:040:11, :12) — does the caller manage this AGENT? The
 * Agent-side twin of {@link managesApp}, shared by the boot-prompt pointer
 * writer and S9's Agent compile so the two cannot drift:
 *
 *   - a user-owned Agent: its owner, or a platform ADMIN / OWNER (cor:dmo:050:13,
 *     "for any Agent, platform admins", #2206 / #1787; unlike an App, a rogue
 *     personal Agent must be reachable to shut down);
 *   - an org-owned Agent: a live ADMIN / OWNER of its org, or a platform
 *     ADMIN / OWNER (#7790, managesApp's org branch).
 *
 * The arms are getManagedSystemMemoryIds' manager arm plus managesApp's
 * platform arm. There is no member arm: an Agent has no members. Identity-scoped,
 * so never under impersonation, and a principal with no user never manages.
 * Pass a transaction client in `ctx.db` to decide under held anchors.
 */
export async function managesAgent(
  ctx: Pick<AppManagerCaller, 'userId' | 'impersonation' | 'roles'> & { db: Pick<PrismaClient, 'orgMember'> },
  agent: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation) return false;
  // Branch on the ownership CLASS first (findings:org-xor-owner-null-comparison-bypass).
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) {
    if (agent.ownerUserId !== null || agent.organizationId !== null) return true;
  }
  return managesAgentDefinition(ctx, agent);
}

/**
 * #6715 (QMT A, QMX A; cor:dmo:050:13): does the caller manage this Agent's INSTRUCTIONS (its system memory, and the
 * boot prompt set or approved there)? {@link managesAgent} without its platform arm: the owner of a user-owned Agent,
 * a live ADMIN / OWNER of an org-owned Agent's organization. A platform ADMIN / OWNER, by that role, neither reads nor
 * writes an Agent's instructions, whoever owns it; {@link managesAgent} keeps the arm for the doors that shut an Agent
 * down. The same arms as `getManagedSystemMemoryIds`, so the boot-prompt doors and the memory write gate agree.
 * Identity-scoped: never under impersonation, never a principal with no user.
 */
export async function managesAgentDefinition(
  ctx: Pick<AppManagerCaller, 'userId' | 'impersonation' | 'roles'> & { db: Pick<PrismaClient, 'orgMember'> },
  agent: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation) return false;
  if (agent.ownerUserId !== null) return ctx.userId === agent.ownerUserId;
  if (agent.organizationId === null) return false;
  const cached = cachedManagerOrgRole(ctx, agent.organizationId);
  if (cached !== undefined) return cached === 'ADMIN' || cached === 'OWNER';
  const admin = await ctx.db.orgMember.findFirst({
    where: {
      organizationId: agent.organizationId,
      userId: ctx.userId,
      ...LIVE_ORG_MEMBERSHIP,
      role: { in: ['ADMIN', 'OWNER'] },
    },
    select: { userId: true },
  });
  return admin !== null;
}

/**
 * The people who manage this App, as a LIST, nearest first (#1761, cor:agt:050:25;
 * cor:dmo:050:12). The same arms as {@link managesApp}, so a root task's alarm
 * chain and the acknowledgement gate cannot drift apart:
 *
 *   1. the App's user-owner;
 *   2. every `owner`-role AppMember, by user id, while the App's owner is live and, on an org App, the holder is a live
 *      member of the organization (#6007, hadron-internal#125, ownerRolesOfApp);
 *   3. for an org-owned App, every live ADMIN / OWNER of its org, by user id.
 *
 * Deliberately NOT the platform-admin arm: `managesApp` admits a platform ADMIN
 * as a caller, but enumerating every platform admin into every App's alarm
 * chain would wake people who have no part in the App. Deleted users are left
 * out; each person appears once, at their nearest position. Pass a transaction
 * client to read under the caller's transaction.
 */
export async function appManagerUserIds(
  db: Pick<PrismaClient, 'orgMember' | 'appMember'>,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<string[]> {
  const out: string[] = [];
  if (app.ownerUserId) out.push(app.ownerUserId);
  const owners = await db.appMember.findMany({
    // #6007: the same live-owner condition as managesApp (hadron-internal#125: and a live member), so the alarm chain and the acknowledgement gate cannot drift.
    where: { ...ownerRolesOfApp(app), user: { deletedAt: null } },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  });
  out.push(...owners.map((o) => o.userId));
  if (app.ownerUserId === null && app.organizationId !== null) {
    const admins = await db.orgMember.findMany({
      where: {
        organizationId: app.organizationId,
        ...LIVE_ORG_MEMBERSHIP,
        role: { in: ['ADMIN', 'OWNER'] },
        user: { deletedAt: null },
      },
      select: { userId: true },
      orderBy: { userId: 'asc' },
    });
    out.push(...admins.map((a) => a.userId));
  }
  return [...new Set(out)];
}

/** Hold deciding manager memberships (#3307); worker writes call after assignment locks, before worker rows. A role change
 * (ensureAppMember's GraphQL door) holds the authority anchors shared, so this row lock is what orders it against the caller's
 * decision; the doors that delete the row (leaveApp, removeAppMember, an org departure, a merge, an erasure) take an exclusive
 * anchor first (#8365). Guards a null `userId` and a null organization itself. */
export async function lockAppManagerMemberships(tx: Prisma.TransactionClient, userId: string | undefined, app: ManagedApp): Promise<void> {
  if (!userId) return;
  await tx.$queryRaw`SELECT user_id FROM app_members WHERE app_id = ${app.id} AND user_id = ${userId} FOR SHARE`;
  if (app.organizationId) await tx.$queryRaw`SELECT user_id FROM org_members WHERE organization_id = ${app.organizationId} AND user_id = ${userId} FOR SHARE`;
}
