/**
 * Resolver helpers for installing an Agent into an App and removing it again.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and Agents and their installations are `platform`'s.
 */
import { requireAppManageAccess } from './appManageAccess.js';
import { AGENT_INCLUDE, type Context, refArgNotFoundError, requireOwnerOrOrgRole, requireReadableAgent, resolveRequiredRefArg, type ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveReadableAgentRef } from '../../../lib/auth/readableAgentRef.js';
import { type Agent, Prisma } from '../../../../../generated/prisma/index.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { GraphQLError } from 'graphql';
import { type InstallGrantRequestsReport, collectInstallGrantReport, emptyInstallGrantReport, newlyDerivedImports, writeInstallGrantRequests } from '../../../lib/grants/installRequests.js';
import { currentAgentOrgMember } from '../../../lib/auth/personalOrgAgentInstall.js';
import { endGrantsOfAgentsNoLongerInstalled, importedPairsOfParent } from '../../../lib/grants/agentInstallDeparture.js';
import { ensureAgentOrgGrant } from '../../../controller/operations/ensureAgentOrgGrant.js';
import { ensureAgentSubscription } from '../../../controller/operations/ensureAgentSubscription.js';
import { requireSubscriptionNotRevoked } from '../../../lib/auth/revokedAgentSubscription.js';
import { ensureInstallRegisterRows, removeRegisterRowsForUninstall } from '../../../lib/registerInstall.js';
import { lockAppAgentCustomization, lockAppInstallation, readInstallBootPrompt, resolveAppInstallation } from '../../../lib/appInstallations.js';
import { planOrgAgentInstallGrant } from '../../../lib/auth/orgAgentInstallLicense.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import type { DbClient } from '../../../../../shared/integrations/db/dbClient.js';
import { endRetiredWorkersGrants, reconcileInstallWorkers } from '../../../lib/installWorkers.js';
import { lockAppReportsTo } from '../../../lib/workerReportsTo.js';
import { lockAppTickers, lockStopFence } from '../../../lib/workerWriteNeeds.js';

/** #4142 (S6 chunk F) — the collapsed single-ref agent form (revokeAgentSubscription's pair is gone). */
export const resolveRequiredAgentRef = (
  db: DbClient,
  ref?: string | null,
): Promise<string> =>
  resolveRequiredRefArg(db, (d, r) => resolveAgentRef(d, r), { ref, label: 'agent' });

/** #1148: one widened personal-install predicate; read concealment still comes from the canonical Agent gate. */
export async function requirePersonalAppAgentInstall(
  ctx: ContextBase,
  agent: Pick<Agent, 'id' | 'visibility' | 'deletedAt' | 'organizationId' | 'ownerUserId'> | null,
  ref: string,
  ownerUserId: string | null,
): Promise<void> {
  await requireReadableAgent(ctx, agent, ref);
  if (ownerUserId && agent && (agent.visibility === 'PUBLIC'
    || (agent.ownerUserId !== null && agent.ownerUserId === ownerUserId)
    || (agent.visibility === 'ORGANIZATION' && agent.organizationId
      && await currentAgentOrgMember(ctx.db, ownerUserId, agent.organizationId)))) return;
  throw new GraphQLError('A personal App may install only an Agent its owner qualifies for.', {
    extensions: { code: 'ORGANIZATION_MISMATCH' },
  });
}

/**
 * #1944 — {@link resolveReadableAgentRef} for the `agentRef` argument: an
 * Agent the caller can't read answers with that helper's own not-found
 * envelope (`refArgNotFoundError`), exactly as an absent one does there.
 * #4142 (S6 chunk F): the deprecated `agentId` alias dropped, so this takes
 * the collapsed single-ref form (`resolveRequiredAgentRef`'s blank-ref
 * refusal included).
 */
export async function resolveReadableAgentRefArg(
  ctx: ContextBase,
  ref?: string | null,
): Promise<Agent> {
  const chosen = ref?.trim();
  const id = await resolveRequiredAgentRef(ctx.db, chosen);
  try {
    return await resolveReadableAgentRef(ctx, id);
  } catch (e) {
    if (!(e instanceof AgentNotFoundError)) throw e;
    throw refArgNotFoundError('agent', chosen!);
  }
}

// ─── 023-app-shape US1 — install/uninstall Agent core logic ────────────
//
// Shared by both the canonical mutations (`installAgentIntoApp` /
// `uninstallAgentFromApp`, returning Payload types) and the deprecated
// pre-023 mutations (`addAgentToApp` / `removeAgentFromApp`, returning
// `App`). Keeping the logic in one place prevents drift between the two
// surfaces.

export class DuplicateAppAgentError extends GraphQLError {
  constructor(appId: string, agentId: string) {
    super(`Agent ${agentId} is already installed in App ${appId}.`, {
      extensions: { code: 'DUPLICATE_APP_AGENT', appId, agentId },
    });
  }
}

export async function installAgentIntoAppCore(
  ctx: Context,
  // #789 / cor:api:140 — these are REFS (PK or URN), resolved below. Named
  // `*Ref` so the param name stops advertising a PK it never required.
  args: { appRef: string; agentRef: string; trainingMode?: boolean },
): Promise<{
  appId: string;
  agentId: string;
  /** #4175: what the install did with the Agent's grant requests. */
  grantRequests: InstallGrantRequestsReport;
  appAgent: {
    appId: string;
    agentId: string;
    app: unknown;
    agent: unknown;
    createdAt: Date;
    createdBy: string | null;
    updatedAt: Date | null;
    updatedBy: string | null;
  };
}> {
  // 007-entity-id-or-urn: appId + agentId may each be ID, bare URN, or
  // prefixed URN.
  const { id: resolvedAppId } = await resolveAppRef(ctx.db, args.appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
  // `resolveAppRef` already filters `deletedAt`. The `uninstalledAt`
  // case (spec 021 FR-026 — soft-uninstall) is a separate lifecycle
  // phase where the App row exists but write operations are rejected.
  if (app.uninstalledAt) {
    throw new GraphQLError('Cannot install Agent into an uninstalled App.', {
      extensions: { code: 'APP_UNINSTALLED', appId: resolvedAppId },
    });
  }
  // #551: installing is a member-level write on the App's org (CONTRIBUTOR+),
  // not an ADMIN-only action — any org member who can author App config can
  // install an Agent.
  //
  //
  // #952 asked for a non-`reader` AppMember fallback here, "matching
  // the staffing gate", so a team's own members can compose the roster.
  // NOT done, deliberately — the two operations are not symmetric:
  // castWorker only CASTS an agent that is already installed (nothing
  // pre-existing is revealed), whereas this one installs an EXISTING
  // Agent, and installing is itself a read grant. An installed Agent's system
  // memory becomes READ_ONLY in every App-context access map
  // (`foldAgentIntoAccessMap`), and the mutation payload returns the Agent
  // object, whose own definition fields (systemMemoryId /
  // memoryItems) are NOT field-gated — they rely on this object-level gate
  // (#551). An AppMember who is not an org member cannot read a non-PUBLIC org
  // Agent today (`Query.agent` requires org READER), so admitting them here
  // would hand them exactly that — the
  // findings:broadening-read-gate-leaks-nested-objects class. Widening this
  // needs a deliberate call on that exposure, not an inference from the
  // roster-composition use case.
  await requireOwnerOrOrgRole(ctx, app, 'CONTRIBUTOR');
  // #1946: the Agent is resolved only AFTER the App gate, so an outsider is
  // refused on the App whatever the ref names; resolving first answered a
  // real Agent and a guessed one differently.
  const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, args.agentRef);
  const agent = await ctx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
  // #756: an org-owned App and a user-owned App have DIFFERENT accessibility
  // rules, and the org comparison alone cannot express the second one. Both
  // `organizationId` columns are null for a user-owned App + a user-owned
  // Agent, so a bare `agent.organizationId !== app.organizationId` reads
  // `null !== null` ⇒ false and waves through another USER's non-PUBLIC agent
  // (leaking its definition via the returned AGENT_INCLUDE). Branch on the
  // App's ownership class instead, mirroring createApp's personal path.
  if (app.organizationId === null) {
    await requirePersonalAppAgentInstall(ctx,agent,args.agentRef,app.ownerUserId);
  }
  // Best-effort pre-check for the typed `DUPLICATE_APP_AGENT` error.
  // The race-safe fallback lives inside the transaction below — under
  // concurrent installs of the same (App, Agent), one of the two will
  // hit Prisma's P2002 unique-constraint error on the AppAgent PK and
  // we translate that to DuplicateAppAgentError there.
  const existing = await ctx.db.appAgent.findUnique({
    where: { appId_agentId: { appId: resolvedAppId, agentId: resolvedAgentId } },
    select: { appId: true },
  });
  if (existing) throw new DuplicateAppAgentError(resolvedAppId, resolvedAgentId);
  // The license, install and default Channel register row all mint authority.
  // Keep them in one transaction under the App owner's anchor, so a revoker
  // cannot return while a post-check grant is still waiting to commit.
  let currentAgentOwnerUserId: string | null = agent.ownerUserId;
  let autoProvisionOrgGrant = false;
  // #4175: what the install did with the agent's grant requests, reported in its result.
  let fullReport: InstallGrantRequestsReport = emptyInstallGrantReport();
  // #6050: the part of `fullReport` this caller may read (reset on every attempt of the transaction).
  let visibleReport: InstallGrantRequestsReport = emptyInstallGrantReport();
  const created = await withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: resolvedAppId },
      { kind: 'agent', id: resolvedAgentId },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(!app.organizationId && agent.organizationId ? [{kind:'org' as const,id:agent.organizationId}] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ],
    async (txCtx) => {
      const currentApp = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
      const currentAgent = await txCtx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId } });
      currentAgentOwnerUserId = currentAgent.ownerUserId;
      if (currentApp.organizationId !== app.organizationId || currentApp.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry the installation');
      }
      if (currentAgent.deletedAt) throw new Error('Agent not found');
      if (currentApp.uninstalledAt) {
        throw new GraphQLError('Cannot install Agent into an uninstalled App.', {
          extensions: { code: 'APP_UNINSTALLED', appId: resolvedAppId },
        });
      }
      await requireOwnerOrOrgRole(txCtx, currentApp, 'CONTRIBUTOR');
      const ownAgent = currentAgent.ownerUserId !== null && currentAgent.ownerUserId === currentApp.ownerUserId;
      if (currentApp.organizationId === null) {
        await requirePersonalAppAgentInstall(txCtx,currentAgent,args.agentRef,currentApp.ownerUserId);
      } else {
        // Check the grant while the org/Agent anchors are held. A concurrent
        // revoke must not race a cross-org installation past this decision.
        autoProvisionOrgGrant = await planOrgAgentInstallGrant(
          txCtx.db, currentApp.organizationId, resolvedAgentId, args.agentRef,
        );
      }
    },
    async (tx, txCtx) => {
      if (app.organizationId && autoProvisionOrgGrant) {
        await ensureAgentOrgGrant(tx, app.organizationId, resolvedAgentId);
      } else if (app.ownerUserId && currentAgentOwnerUserId !== app.ownerUserId) {
        await requireSubscriptionNotRevoked(tx, app.ownerUserId, resolvedAgentId); // #848: before any write
        await ensureAgentSubscription(tx, app.ownerUserId, resolvedAgentId);
      }
      if (args.trainingMode !== undefined) {
        await tx.app.update({
          where: { id: resolvedAppId },
          data: { trainingMode: args.trainingMode, updatedBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null },
        });
      }
      await lockAppAgentCustomization(tx,resolvedAppId,resolvedAgentId);
      const prior = await lockAppInstallation(tx,resolvedAppId,resolvedAgentId);
      const inheritedPointer = prior?.installationKind === 'DERIVED'
        ? await readInstallBootPrompt(tx,resolvedAppId,resolvedAgentId) : null;
      // #4175: the imports this install newly derives are judged BEFORE the write (after it they all read as installed).
      const derivedImports = await newlyDerivedImports(tx, resolvedAppId, resolvedAgentId);
      let installed;
      try {
        installed = await tx.appAgent.create({
          data: { appId: resolvedAppId, agentId: resolvedAgentId, createdBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null,
            ...(inheritedPointer ? {bootPromptNodeId:inheritedPointer.bootPromptNodeId,bootPromptUrn:inheritedPointer.bootPromptUrn}:{}),
          },
          include: { app: true, agent: { include: AGENT_INCLUDE } },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new DuplicateAppAgentError(resolvedAppId, resolvedAgentId);
        }
        throw e;
      }
      await ensureInstallRegisterRows(tx, resolvedAppId, {
        agentId: resolvedAgentId,
        createdBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null,
      });
      // #8876 (#6382 W3, plan 4.2): the install makes the pair's default Worker, or revives the ones its last uninstall retired,
      // under the install lock and the pair lock, before the grant requests (whose rows are the last locks this act takes).
      await reconcileInstallWorkers(tx, { appId: resolvedAppId, agentId: resolvedAgentId, byUserId: ctx.userId ?? null, make: true, onNoWitness: 'strand' });
      // #8920 E003 P2: the agents this one imports are installed here by derivation again (or still), so their Workers record it
      // and a strand a previous uninstall of this parent left is cleared. Marker and strand only: W5 (#8878) makes derived Workers.
      for (const pair of [...(await importedPairsOfParent(tx, resolvedAgentId, [resolvedAppId]))].sort((x, y) => x.agentId.localeCompare(y.agentId))) {
        await reconcileInstallWorkers(tx, { ...pair, byUserId: ctx.userId ?? null, make: false, onNoWitness: 'strand' });
      }
      // #4175 (cor:acl:140:01): the install turns the agent's grant requests (and each newly derived import's) into new pending grants.
      fullReport = await writeInstallGrantRequests(tx, {
        // An agent already installed here by derivation (prior) is not newly installed by its row: it writes nothing (Byron).
        appId: resolvedAppId, agentIds: [...(prior ? [] : [resolvedAgentId]), ...derivedImports], triggeredByUserId: ctx.userId ?? null,
      });
      await collectInstallGrantReport(txCtx, fullReport);
      // #6050 (cor:acl:140:05): the door's own report goes only to a caller who manages the App, judged by the same shared gate and
      // on the same locked rows as the #5525 successors; the writes above stand whatever the caller may read.
      visibleReport = emptyInstallGrantReport();
      await collectInstallGrantReport({ ...txCtx, installGrantReportCollector: visibleReport }, fullReport);
      return installed;
    },
    { // #8875 (#6382 W2): an install into an App with no main Agent may name it (app-main-agent-invariants.sql), an UPDATE
      // of this App row, which every install holds FOR SHARE (the App anchor): two such installs taking the anchors shared
      // would deadlock on that UPDATE. While the App has no main Agent they take them exclusive, as uninstall always does, so
      // they queue; the second's trigger then finds a named main Agent and writes nothing. Judged on the row read above: an
      // App whose main Agent goes between that read and the lock is the one window left, and two installs meeting in it fail
      // one of them with a deadlock error (40P01), rolled back whole.
      lockMode: app.mainAgentId === null ? 'exclusive' : 'shared',
      afterLock: async (tx) => {
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedAppId} FOR SHARE`;
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${resolvedAgentId} FOR SHARE`;
    } },
  );
  return {
    appId: resolvedAppId,
    agentId: resolvedAgentId,
    appAgent: created,
    grantRequests: visibleReport,
  };
}

/**
 * #9011 (QAHN, Holger 2026-12-26 23:21Z; QAIP = a, 2026-12-27 16:18Z): the App's main Agent is never uninstalled, also when it is
 * the App's only Agent. The way out is the same gate's `setAppMainAgent` naming another Agent installed by its own row (installed
 * first if there is none), then the uninstall. To drop its last Agent an owner uninstalls or deletes the App.
 *
 * The answer carries its code and nothing else: no ref, no id, no name (gate delta 4). That the named Agent is the main one is
 * all it says, and a caller who may uninstall but cannot read the main Agent learns that much because the door must refuse.
 * It cannot arise on an uninstalled App (the App anchor refuses that first), where `setAppMainAgent` would refuse too.
 */
const mainAgentUninstallRefused = () => new GraphQLError(
  'That Agent is the App\'s main Agent, and the main Agent is not uninstalled. Name another installed Agent the main Agent with setAppMainAgent (install one first if there is none), then uninstall this one.',
  { extensions: { code: 'MAIN_AGENT_UNINSTALL_REFUSED' } },
);

export async function uninstallAgentFromAppCore(
  ctx: Context,
  // #789 / cor:api:140 — refs, not PKs (resolved below).
  args: { appRef: string; agentRef: string },
): Promise<{ appId: string; agentId: string }> {
  const { id: resolvedAppId } = await resolveAppRef(ctx.db, args.appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
  // #551: symmetric with install — a CONTRIBUTOR+ member of the App's org can
  // uninstall an Agent (was ADMIN-only).
  await requireAppManageAccess(ctx, app, 'CONTRIBUTOR');
  // #1946: the Agent only after the App gate. The delete stays idempotent for
  // an Agent the caller can read; one they can't that isn't installed here
  // answers exactly as an absent one (an installed one is on the roster the
  // caller already sees).
  const { id: resolvedAgentId } = await resolveAgentRef(ctx.db, args.agentRef);
  const installedHere = await ctx.db.appAgent.findUnique({
    where: { appId_agentId: { appId: resolvedAppId, agentId: resolvedAgentId } },
    select: { agentId: true },
  });
  if (!installedHere) {
    await requireReadableAgent(ctx, await ctx.db.agent.findUnique({ where: { id: resolvedAgentId } }), args.agentRef);
  }
  // Idempotent delete — `deleteMany` returns a count, never throws on
  // absent rows. The (App, Agent, *) memories persist as orphans per
  // spec 023 FR-005.
  await withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: resolvedAppId },
      { kind: 'agent', id: resolvedAgentId },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ],
    async (txCtx) => {
      const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: resolvedAppId } });
      if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry the uninstall');
      }
      await requireAppManageAccess(txCtx, current, 'CONTRIBUTOR');
    },
    async (tx) => {
      // #9011: judged here, on the App row `afterLock` holds FOR NO KEY UPDATE, never on what was read before the transaction:
      // `setAppMainAgent` takes that row too, so the main Agent is the one this delete meets. Not in the trigger: a hard delete of
      // an Agent or App deletes these rows as well, and must still succeed.
      const [locked] = await tx.$queryRaw<{ main_agent_id: string | null }[]>`SELECT main_agent_id FROM apps WHERE id = ${resolvedAppId}`;
      if (locked?.main_agent_id === resolvedAgentId) throw mainAgentUninstallRefused();
      const removedRow = await tx.appAgent.deleteMany({ where: { appId: resolvedAppId, agentId: resolvedAgentId } });
      // #3435: the delete is row-keyed. An Agent that is STILL installed by derivation (a direct import of an installed
      // Agent, #2168) has not left the App, so the App's own register rows naming it stay.
      // Hold the raw witnesses, then judge whether the App still has a usable
      // installation. A revoked derived witness must not retain register rows.
      await lockAppInstallation(tx, resolvedAppId, resolvedAgentId);
      if (!(await resolveAppInstallation(tx, resolvedAppId, resolvedAgentId)))
        await removeRegisterRowsForUninstall(tx, resolvedAppId, resolvedAgentId, ctx.userId ?? null);
      // #4172 (Holger ruling A, epic #1975): an agent left with no effective installation in this App has left it, so its grants
      // here end (first end stands; other Apps untouched). Judged on every call, so a retry also ends a stranded row. The agent
      // this one imports may have lost its only (derived) witness too: one level, derivation never recurses (D1).
      const importedHere = removedRow.count > 0 ? await importedPairsOfParent(tx, resolvedAgentId, [resolvedAppId]) : [];
      // #4180: the uninstalled agent records AGENT_UNINSTALLED; an agent it imported, which lost its derived install here, records
      // AGENT_IMPORTER_UNINSTALLED (it was not uninstalled itself).
      // #8876 (#6382 W3, plan 4.2): with no witness left the Agent's Workers are retired (UNINSTALL); with one left (a derived
      // install) they stay and record the importer. Before the grant step: their own grants end last, below.
      const workers = await reconcileInstallWorkers(tx, { appId: resolvedAppId, agentId: resolvedAgentId, byUserId: ctx.userId ?? null, make: false, onNoWitness: 'retire' });
      // #8920 E003 P1: an agent this one imports keeps its Workers (QAGL = b: losing a derived install strands, never retires); with
      // another witness left they record it, with none they are stranded. Their grants stay the departure judge's below (AGENT_IMPORTER_UNINSTALLED), as before.
      for (const pair of [...importedHere].sort((x, y) => x.agentId.localeCompare(y.agentId))) {
        await reconcileInstallWorkers(tx, { ...pair, byUserId: ctx.userId ?? null, make: false, onNoWitness: 'strand' });
      }
      await endGrantsOfAgentsNoLongerInstalled(
        tx, [{ appId: resolvedAppId, agentId: resolvedAgentId }, ...importedHere], ctx.userId ?? null,
        (p) => (p.agentId === resolvedAgentId ? 'AGENT_UNINSTALLED' : 'AGENT_IMPORTER_UNINSTALLED'));
      // #3690 / cor:acl:140:03: the grants the retired Workers held end with them; a reinstall does not bring them back.
      await endRetiredWorkersGrants(tx, workers.retired);
    },
    { lockMode: 'exclusive', afterLock: async (tx) => {
      // #8876: a retirement's locks, in retireWorker's order (the stop fence, the reports-to graph, the App tickers), before
      // the App row and any Worker row.
      await lockStopFence(tx, resolvedAppId, 'exclusive');
      await lockAppReportsTo(tx, resolvedAppId);
      await lockAppTickers(tx, resolvedAppId);
      // NO KEY UPDATE, not SHARE (#4210 F1): two uninstalls of different agents in one App delete their own app_agents rows and then
      // scan each other's FOR SHARE; the fence makes the second wait before it deletes anything.
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${resolvedAppId} FOR NO KEY UPDATE`;
    } },
  );
  return { appId: resolvedAppId, agentId: resolvedAgentId };
}

/**
 * #8875 (#6382 W2; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge 4.2, 4.3): name the
 * App's main Agent (`apps.main_agent_id`). Besides the backfill, createApp and the first install into an App with no Agent
 * (app-main-agent-invariants.sql), the only writer.
 *
 * Gated like install and uninstall: `requireAppManageAccess(ctx, app, 'CONTRIBUTOR')`, before the Agent ref is resolved, and
 * again on the locked App. An uninstalled App refuses APP_UNINSTALLED (cor:dmo:050:21: it is read-only). The Agent must have
 * its own installation row here: a derived install (an import of an installed Agent) or none refuses AGENT_NOT_INSTALLED,
 * because deleting the row is what clears the main Agent (QAFU = a) and nothing would clear a derived one (builder
 * question on #8875, issuecomment-8105474417). As in uninstall (#1946), an Agent that is not installed here answers as an absent one
 * unless the caller may read it.
 *
 * #9011: uninstalling the main Agent is refused (`uninstallAgentFromAppCore`), so only a hard delete of the Agent (its owner's account
 * erased) clears it. The App's main Agent also reads as empty (`App.mainAgent` null) when it was deleted while the App was uninstalled:
 * after a reinstall the column still names the deleted Agent. In both cases this is the way to name another installed Agent.
 *
 * Locks as uninstall does: the App row FOR NO KEY UPDATE, then the installation row FOR SHARE. The App row's lock is what
 * orders this write against a concurrent uninstall of that Agent (both take it in `afterLock`): the uninstall either commits
 * first (and this refuses) or waits for this write, then reads this Agent as the main one and is refused (#9011). The
 * installation row's FOR SHARE is a second guard: removing it changes no pin in appMainAgent8875.test.ts (#8944).
 */
export async function setAppMainAgentCore(
  ctx: Context,
  args: { appRef: string; agentRef: string },
): Promise<{ appId: string; agentId: string }> {
  const { id: appId } = await resolveAppRef(ctx.db, args.appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: appId } });
  await requireAppManageAccess(ctx, app, 'CONTRIBUTOR');
  const uninstalled = () => new GraphQLError('Cannot update an uninstalled App.', { extensions: { code: 'APP_UNINSTALLED', appId } });
  if (app.uninstalledAt) throw uninstalled();
  const { id: agentId } = await resolveAgentRef(ctx.db, args.agentRef);
  const notInstalled = () => new GraphQLError('That Agent has no installation of its own in this App, so it cannot be its main Agent.', {
    extensions: { code: 'AGENT_NOT_INSTALLED', appId, agentId },
  });
  const row = await ctx.db.appAgent.findUnique({ where: { appId_agentId: { appId, agentId } }, select: { agentId: true } });
  if (!row) {
    await requireReadableAgent(ctx, await ctx.db.agent.findUnique({ where: { id: agentId } }), args.agentRef);
    throw notInstalled();
  }
  await withAuthorizedTx(
    ctx,
    [
      { kind: 'app', id: appId },
      { kind: 'agent', id: agentId },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ],
    async (txCtx) => {
      const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: appId } });
      if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
        throw new Error('App ownership changed; retry setting the main Agent');
      }
      await requireAppManageAccess(txCtx, current, 'CONTRIBUTOR');
      if (current.uninstalledAt) throw uninstalled();
    },
    async (tx) => {
      const held = await tx.$queryRaw<{ agent_id: string }[]>`
        SELECT agent_id FROM app_agents WHERE app_id = ${appId} AND agent_id = ${agentId} FOR SHARE`;
      if (held.length === 0) throw notInstalled();
      await tx.app.update({
        where: { id: appId },
        data: { mainAgentId: agentId, updatedBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null },
      });
    },
    { lockMode: 'exclusive', afterLock: async (tx) => {
      await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId} FOR NO KEY UPDATE`;
    } },
  );
  return { appId, agentId };
}
