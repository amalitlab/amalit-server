import { personalOrgAgentLicenseBatch, personalOrgAgentOwnerEligibleBatch } from './auth/personalOrgAgentInstall.js';
import { orgAgentLicenseUsable } from './auth/orgAgentInstallLicense.js';
import { appInstallationWhere, listAppInstallationCandidates, listAppInstallations, loadUnfilteredAppInstallationPage, resolveAppInstallation, type InstallationDb } from './appInstallations.js';
/**
 * AppAgent convenience and license helpers. Installation membership includes
 * one-hop imports through appInstallations.ts. "Primary" remains the oldest
 * physical install: an audit-order convenience, never a membership test.
 */

import type { PrismaClient, Prisma } from '../../../generated/prisma/index.js';
import { isLifecycleActive, type LifecycleLike } from '@hadron-memory/access-control';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

/** Legacy null uses the read default; unknown persisted strings grant nothing. */
export function isGrantedAgentMemoryRole(role: string | null | undefined): boolean {
  const value = role ?? 'read';
  return value === 'read' || value === 'read-write';
}

type LicenceApp = { organizationId: string | null; ownerUserId: string | null };
type LicenceAgent = { id: string; organizationId: string | null; ownerUserId: string | null };

/** Resolve install licenses in bounded queries for a multi-Agent App fold. */
export async function activeAgentInstallLicenseIds(
  db: DbClient,
  app: LicenceApp,
  agents: LicenceAgent[],
): Promise<Set<string>> {
  return (await activeAgentInstallLicenseIdsAcross(db, [{ app, agents }]))[0];
}

/**
 * #3655 (Dorian P2-1 on #3681): {@link activeAgentInstallLicenseIds} for many Apps at once, one licensed-Agent set per
 * group in order. The organization, subscription, grant and #1148 licence reads run once for every group together, not
 * once per App; each group's decision is the single-App rule unchanged.
 */
export async function activeAgentInstallLicenseIdsAcross(
  db: DbClient,
  groups: Array<{ app: LicenceApp; agents: LicenceAgent[] }>,
): Promise<Array<Set<string>>> {
  const out = groups.map(() => new Set<string>());
  const live = groups.flatMap((group, i) => group.agents.length ? [{ ...group, i }] : []);
  if (live.length === 0) return out;
  // Soft deletion leaves Apps, Agents, and AppAgent joins behind. A retained
  // same-org join cannot license an install after its owning org is deleted.
  const orgIds = [...new Set(
    live.flatMap(({ app, agents }) => [app.organizationId, ...agents.map((agent) => agent.organizationId)])
      .filter((id): id is string => id != null),
  )];
  const liveOrgRows = orgIds.length
    ? await db.organization.findMany({
        where: { id: { in: orgIds }, deletedAt: null }, select: { id: true },
      })
    : [];
  const liveOrgs = new Set(liveOrgRows.map((row) => row.id));
  const orgDead = (agent: LicenceAgent) => agent.organizationId !== null && !liveOrgs.has(agent.organizationId);
  const now = new Date();

  // A personal App needs no subscription to its owner's own Agent. Every
  // other Agent is licensed by the App owner's live AgentSubscription.
  const personal = live.filter(({ app }) => app.organizationId == null && app.ownerUserId != null);
  const subscriptionPairs = personal.flatMap(({ app, agents }) => agents
    .filter((agent) => agent.ownerUserId !== app.ownerUserId)
    .map((agent) => ({ userId: app.ownerUserId!, agentId: agent.id })));
  const subscriptions = subscriptionPairs.length
    ? await db.agentSubscription.findMany({
        where: {
          userId: { in: [...new Set(subscriptionPairs.map((p) => p.userId))] },
          agentId: { in: [...new Set(subscriptionPairs.map((p) => p.agentId))] },
        },
      })
    : [];
  const activeSubscriptions = new Set(
    subscriptions.filter((row) => isLifecycleActive(row, now)).map((row) => `${row.userId}:${row.agentId}`),
  );
  const candidates = personal.flatMap(({ app, agents, i }) => agents
    .filter(agent => !orgDead(agent) &&
      (agent.ownerUserId === app.ownerUserId || activeSubscriptions.has(`${app.ownerUserId}:${agent.id}`)))
    .map(agent => ({ app, agentId: agent.id, i })));
  // #3655: one licence batch for every personal App's roster, not a check per Agent or per App.
  const holds = await personalOrgAgentLicenseBatch(db, candidates.map(({ app, agentId }) => ({ app, agentId })));
  candidates.forEach(({ agentId, i }, k) => { if (holds[k]) out[i].add(agentId); });

  // Same-org installations are implicit; foreign Agents need an org grant.
  const orgApps = live.filter(({ app }) => app.organizationId != null && liveOrgs.has(app.organizationId));
  const grantPairs = orgApps.flatMap(({ app, agents }) => agents
    .filter((agent) => agent.organizationId !== app.organizationId)
    .map((agent) => ({ orgId: app.organizationId!, agentId: agent.id })));
  const grants = grantPairs.length
    ? await db.agentOrgGrant.findMany({
        where: {
          orgId: { in: [...new Set(grantPairs.map((p) => p.orgId))] },
          agentId: { in: [...new Set(grantPairs.map((p) => p.agentId))] },
        },
      })
    : [];
  const activeGrants = new Set(
    grants.filter((row) => isLifecycleActive(row, now)).map((row) => `${row.orgId}:${row.agentId}`),
  );
  for (const { app, agents, i } of orgApps) {
    for (const agent of agents) {
      if (orgDead(agent)) continue;
      if (agent.organizationId === app.organizationId || activeGrants.has(`${app.organizationId}:${agent.id}`)) {
        out[i].add(agent.id);
      }
    }
  }
  return out;
}

/** The same cross-org install license used by the App access fold. */
export async function hasActiveAgentInstallLicense(
  db: DbClient,
  app: { organizationId: string | null; ownerUserId: string | null },
  agent: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  return (await activeAgentInstallLicenseIds(db, app, [agent])).has(agent.id);
}

/** Resolve one Agent's live licenses across candidate Apps in bounded queries. */
export async function activeAppInstallLicenseIdsForAgent(
  db: DbClient,
  agentId: string,
  appIds: string[],
): Promise<Set<string>> {
  return (await activeAppInstallLicenseIdsForAgents(db, [agentId], appIds)).get(agentId)!;
}

/** #3464 slice B: why an install is not usable; null where it is usable. Precedence: the order of this union. */
export type AppInstallUnusableReason =
  | 'APP_UNINSTALLED'
  | 'OWNER_NOT_ELIGIBLE'
  | 'LICENSE_MISSING'
  | 'LICENSE_REVOKED'
  | 'LICENSE_EXPIRED'
  | 'LICENSE_NOT_YET_ACTIVE';

/**
 * A grant or subscription row, read as `isLifecycleActive` reads it: null exactly when the row is active. The answer to "active"
 * is `isLifecycleActive`'s own, so the two cannot drift (#7728 F7); only the reason a row is not active is spelled here, in the
 * order revoked, expired, not yet active. A row that expires at `now` is expired, as there.
 */
export function lifecycleReason(row: LifecycleLike | null | undefined, now: Date): AppInstallUnusableReason | null {
  if (!row) return 'LICENSE_MISSING';
  if (isLifecycleActive(row, now)) return null;
  if (row.revokedAt !== null) return 'LICENSE_REVOKED';
  if (row.expiresAt !== null && row.expiresAt <= now) return 'LICENSE_EXPIRED';
  return 'LICENSE_NOT_YET_ACTIVE';
}

/**
 * #3464 Q2 and Q1: the one definition of a usable install, for many Agents at once, answered as a reason: per Agent, per App of
 * `appIds` where it is installed (a physical row, or a derived one), `null` when the install is installed, licensed and live and
 * otherwise the first reason that holds (APP_UNINSTALLED, OWNER_NOT_ELIGIBLE, LICENSE_MISSING, LICENSE_REVOKED, LICENSE_EXPIRED,
 * LICENSE_NOT_YET_ACTIVE). An install that has no entry (a deleted App, a deleted organization's App, a deleted Agent or an Agent
 * of a deleted organization) is not listed anywhere. `usable` is `reason === null` by construction, so no caller spells the rule
 * twice. The licence is the App holder's own, never an importer's. A physical row in the Agent's own organization needs no grant.
 */
export async function appInstallVerdictsForAgents(
  db: DbClient,
  agentIds: readonly string[],
  appIds: string[],
): Promise<Map<string, Map<string, AppInstallUnusableReason | null>>> {
  const verdicts = new Map(agentIds.map((id) => [id, new Map<string, AppInstallUnusableReason | null>()]));
  if (appIds.length === 0 || agentIds.length === 0) return verdicts;
  const page = await loadUnfilteredAppInstallationPage(db, appIds, false, agentIds.length === 1 ? agentIds[0] : undefined);
  const rows = page.installations.filter((row) => verdicts.has(row.agentId) && row.agent.deletedAt === null);
  if (rows.length === 0) return verdicts;
  const byId = new Map(page.apps.map((app) => [app.id, app]));
  const installs = rows.flatMap((row) => {
    const app = byId.get(row.appId);
    return app ? [{ ...row, app }] : [];
  });
  const orgIds = [...new Set(
    installs.flatMap((row) => [row.agent.organizationId, row.app.organizationId])
      .filter((id): id is string => id !== null),
  )];
  const orgRows = orgIds.length
    ? await db.organization.findMany({ where: { id: { in: orgIds }, deletedAt: null }, select: { id: true } })
    : [];
  const liveOrgs = new Set(orgRows.map((row) => row.id));
  const usableAgent = installs.filter((row) => row.agent.organizationId === null || liveOrgs.has(row.agent.organizationId));

  const orgInstalls = usableAgent.filter((row) => row.app.organizationId !== null);
  const personalInstalls = usableAgent.filter((row) => row.app.organizationId === null && row.app.ownerUserId !== null);
  const [grants, subscriptions] = await Promise.all([
    orgInstalls.length
      ? db.agentOrgGrant.findMany({ where: {
          agentId: { in: [...new Set(orgInstalls.map((row) => row.agentId))] },
          orgId: { in: [...new Set(orgInstalls.map((row) => row.app.organizationId!))] },
        } })
      : [],
    personalInstalls.length
      ? db.agentSubscription.findMany({ where: {
          agentId: { in: [...new Set(personalInstalls.map((row) => row.agentId))] },
          userId: { in: [...new Set(personalInstalls.map((row) => row.app.ownerUserId!))] },
        } })
      : [],
  ]);
  const grantOf = new Map(grants.map((row) => [`${row.orgId}:${row.agentId}`, row]));
  const subscriptionOf = new Map(subscriptions.map((row) => [`${row.userId}:${row.agentId}`, row]));
  const now = new Date();
  const set = (agentId: string, appId: string, reason: AppInstallUnusableReason | null) => verdicts.get(agentId)!.set(appId, reason);
  for (const { appId, agentId, agent, app, installationKind } of orgInstalls) {
    if (app.deletedAt || !liveOrgs.has(app.organizationId!)) continue;
    if (app.uninstalledAt) { set(agentId, appId, 'APP_UNINSTALLED'); continue; }
    const grant = grantOf.get(`${app.organizationId}:${agentId}`);
    const sameOrg = app.organizationId === agent.organizationId;
    // cor:dmo:050:07 is silent on an install already there: the owning organization's own physical row stays usable after
    // that organization revokes its own grant. A derived install is judged by the grant that exists, as the derived readers do.
    if (installationKind === 'ROW' && sameOrg) set(agentId, appId, null);
    else if (grant) set(agentId, appId, lifecycleReason(grant, now));
    else set(agentId, appId, sameOrg ? null : 'LICENSE_MISSING');
  }
  const personal = personalInstalls.filter(({ app }) => !app.deletedAt);
  const eligible = await personalOrgAgentOwnerEligibleBatch(db, personal.map(({ app, agentId }) => ({ app, agentId })));
  personal.forEach(({ appId, agentId, agent, app }, i) => {
    if (app.uninstalledAt) set(agentId, appId, 'APP_UNINSTALLED');
    else if (!eligible[i]) set(agentId, appId, 'OWNER_NOT_ELIGIBLE');
    else if (app.ownerUserId === agent.ownerUserId) set(agentId, appId, null);
    else set(agentId, appId, lifecycleReason(subscriptionOf.get(`${app.ownerUserId}:${agentId}`), now));
  });
  return verdicts;
}

/**
 * #3464 Q2: per Agent, the Apps of `appIds` where it is usable: the entries of {@link appInstallVerdictsForAgents} with no
 * reason. The licence is the App holder's own, never an importer's.
 */
export async function activeAppInstallLicenseIdsForAgents(
  db: DbClient,
  agentIds: readonly string[],
  appIds: string[],
): Promise<Map<string, Set<string>>> {
  const licensed = new Map(agentIds.map((id) => [id, new Set<string>()]));
  for (const [agentId, apps] of await appInstallVerdictsForAgents(db, agentIds, appIds)) {
    for (const [appId, reason] of apps) if (reason === null) licensed.get(agentId)!.add(appId);
  }
  return licensed;
}

/**
 * #3464 Q2: `Agent.appCount` for many Agents: the usable installs only. The candidates come from
 * {@link listAppInstallationCandidates}; {@link activeAppInstallLicenseIdsForAgents} decides each.
 */
export async function countUsableAppInstallations(
  db: DbClient,
  agentIds: readonly string[],
): Promise<Map<string, number>> {
  // One Agent takes the one-statement form; an Agent installed nowhere then costs nothing more.
  const candidates = agentIds.length === 1
    ? new Map([[agentIds[0]!, new Set((await db.app.findMany({
        where: { ...appInstallationWhere(agentIds[0]!), deletedAt: null }, select: { id: true },
      })).map((app) => app.id))]])
    : await listAppInstallationCandidates(db, agentIds);
  const appIds = [...new Set([...candidates.values()].flatMap((set) => [...set]))];
  const usable = await activeAppInstallLicenseIdsForAgents(db, [...agentIds], appIds);
  return new Map([...usable].map(([id, set]) => [id, set.size]));
}

/** Preserve these readers' physical-row membership contract. New DERIVED
 * entries additionally require the App holder's license, never the importer's.
 * Readers that already required licenses for ROW must retain that stricter gate. */
export async function listAppInstallationsWithDerivedLicense(db: DbClient, appId: string) {
  return listAppInstallations(db, appId);
}

/** A retained AppAgent pointer is authority only while its install is live. */
export async function isAgentInstalledAndLicensed(
  db: DbClient,
  appId: string,
  agentId: string,
): Promise<boolean> {
  const install = await resolveAppInstallation(db, appId, agentId);
  if (!install) return false;
  const app = await db.app.findUnique({where:{id:appId},select:{organizationId:true,ownerUserId:true,deletedAt:true,uninstalledAt:true}});
  if (!app || app.deletedAt || app.uninstalledAt) return false;
  if (!(await hasActiveAgentInstallLicense(db, app, install.agent))) return false;
  if (install.installationKind==='DERIVED' && app.organizationId && install.agent.organizationId===app.organizationId) {
    const grant=await db.agentOrgGrant.findUnique({where:{orgId_agentId:{orgId:app.organizationId,agentId}}});
    return orgAgentLicenseUsable(app.organizationId,install.agent.organizationId,grant);
  }
  return true;
}

/** Existing operation doors used ROW membership. Keep that contract; only
 * newly derived entries add the App-holder license check. Existing licensed
 * memory readers continue using isAgentInstalledAndLicensed directly. */
export async function isAgentInstalledForAppOperation(db: DbClient, appId: string, agentId: string): Promise<boolean> {
  const install=await resolveAppInstallation(db,appId,agentId);
  if(!install)return false;
  return install.installationKind==='ROW' || isAgentInstalledAndLicensed(db,appId,agentId);
}

/**
 * #8875 (#6382 W2, QAFU = a): the App's main Agent, `apps.main_agent_id`, named once (backfill, createApp, the first install
 * into an App with no Agent, `setAppMainAgent`) and cleared when it is uninstalled; then null, with no successor picked. What
 * `App.agent`, `App.agentId` and `App.installedAgentUrn` answer. Not an installation-membership test, and not the Agent that
 * governs member capacity or self-join: that is {@link getOldestInstalledAgentId} (QAGN = a).
 */
export async function getPrimaryAgentId(
  db: Pick<PrismaClient, 'app'>,
  appId: string,
): Promise<string | null> {
  const row = await db.app.findUnique({ where: { id: appId }, select: { mainAgentId: true } });
  return row?.mainAgentId ?? null;
}

/**
 * #8875 (QAGN = a, Holger 2026-12-26): the Agent whose installation policy governs member capacity (`maxMembers`, the orphan
 * check in `ensureAppMember`): the oldest installation row, ties broken on the Agent id. It does not follow the main Agent, so
 * uninstalling the main Agent closes no door while another Agent stays installed. Before #8875 this was `getPrimaryAgentId`.
 */
export async function getOldestInstalledAgentId(
  db: Pick<PrismaClient, 'appAgent'>,
  appId: string,
): Promise<string | null> {
  const row = await db.appAgent.findFirst({
    where: { appId },
    orderBy: [{ createdAt: 'asc' }, { agentId: 'asc' }],
    select: { agentId: true },
  });
  return row?.agentId ?? null;
}

export async function getPrimaryAgent<
  TInclude extends Prisma.AgentInclude | undefined = undefined,
>(
  db: PrismaClient,
  appId: string,
  args?: { include?: TInclude },
): Promise<Prisma.AgentGetPayload<{ include: TInclude }> | null> {
  const agentId = await getPrimaryAgentId(db, appId);
  if (agentId === null) return null;
  // Cast through unknown because the conditional include shape isn't
  // narrowed by Prisma's overloads when `include` is optional/undefined.
  return (await db.agent.findUnique({
    where: { id: agentId },
    include: args?.include,
  })) as Prisma.AgentGetPayload<{ include: TInclude }> | null;
}

/**
 * Check whether a specific Agent is installed in an App. Fast PK lookup.
 */
export async function isAgentInstalled(
  db: InstallationDb,
  appId: string,
  agentId: string,
): Promise<boolean> {
  return (await resolveAppInstallation(db, appId, agentId)) !== null;
}
