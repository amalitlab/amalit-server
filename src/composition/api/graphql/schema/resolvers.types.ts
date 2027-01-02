import { moduleManifests } from '../../../modules.js';
import { isMetadataOnlyRecord } from '../../../../modules/core/lib/auth/metadataOnlyRecord.js';
import { platformAdminOpensAppMetadata } from '../../../../modules/platform/lib/auth/platformAdminAppMetadata.js';
import { narrowAppsToCredentialReach } from '../../../../modules/core/lib/auth/credentialReach.js';
import { closedByDefault } from '../../../../modules/auth/lib/auth/closedOrganization.js';
import { composedFieldsOf } from './composedResolvers.js';
import { mergeResolverMaps } from '../../../../shared/lib/moduleManifest.js';
import { guardNodeFieldsFromAbove } from '../../../../modules/core/api/graphql/schema/nodeFieldGuards.js';
import {
  byOrganization, coreTypeResolvers, loadReadableNestedOrganization, ownIdIfCaller, portalUrlOfEntity,
} from '../../../../modules/core/api/graphql/schema/resolvers.types.js';
import { AppDeletePreviewCapacityError, previewAppDeleteAuthority, requireAppDeleteAccess } from '../../../../modules/platform/api/graphql/schema/appDeleteAccess.js';
import { isReadOnlyImpersonation } from '../../../../modules/auth/api/graphql/impersonationReadOnlyPlugin.js';
import { isAuthorizationDenial } from '../../../../modules/auth/lib/auth/isAuthorizationDenial.js';
import { judgeAppLinks } from '../../../../modules/platform/lib/appMemoryLinks.js';
import { ownerRoleOfPerson } from '../../../../modules/platform/lib/auth/appManagement.js';
import { memoryAppLinksPage } from '../../../../modules/platform/api/graphql/schema/resolvers.memoryAppLinks.js';
import { readableSupersedingSessionId } from '../../../../modules/platform/lib/sessionSuperseded.js';
import { issuedCredentialOf, workerSessionCredentialEnabled } from '../../../../modules/platform/lib/workerSessionCredential.js';
import { isNewInstallPayload } from '../../../../modules/platform/api/graphql/schema/installationPayload.js';
import { listAppInstallations, appInstallationWhere } from '../../../../modules/platform/lib/appInstallations.js';
import { newestCorrectedCost, runCorrectionDelta } from '../../../../modules/billing/lib/metering/costCorrectionReads.js';
import { authorizedTriggerLabel } from '../../../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { plainRunFailure } from '../../../../modules/platform/lib/automation/plainReason.js';
import { offeredRolesOf } from '../../../../modules/platform/lib/memberRoles.js';
import { lintWarningPage, lintWarningPageForNodeId } from '../../../../modules/platform/lib/bootPromptLint.js';
import { isAppKeyInventoryReader } from '../../../../modules/platform/api/graphql/schema/appKeyManagement.js';
import { servedPromptOwnerFields, servedPromptTypeResolvers } from '../../../../modules/platform/api/graphql/schema/resolvers.servedPrompt.js';
import { isRunPrincipal } from '../../../../modules/auth/lib/auth/runPrincipal.js';
import { creatableAppUserMemoryClasses } from '../../../../modules/platform/api/graphql/schema/appUserMemoryEligibility.js';
import { loadViewerManages, loadViewerManageSources } from '../../../../modules/platform/api/graphql/schema/resolvers.appViewerManages.js';
import { loadSelfJoinFacts } from '../../../../modules/platform/api/graphql/schema/resolvers.appSelfJoinFacts.js';
import { resolveSelfJoinRole, SelfJoinNotAllowedError } from '../../../../modules/platform/controller/operations/joinApp.js';
import { isRefusedPrincipal } from '../../../../modules/auth/lib/auth/requestPrincipal.js';
import { currentActor, currentActorAmbiguity } from '../../../../shared/lib/requestActor.js';
import { AUTHORIZATION_DENIED_CODE, authorizationDenied } from '../../../../modules/auth/lib/auth/authorizationDenied.js';
import { sessionEndReason } from '../../../../modules/platform/lib/sessionEndReason.js';
import { batchedAppInstallVerdict, coarsen } from '../../../../modules/platform/lib/agentInstallationStatus.js';
import { resolveAgentRef } from '../../../../modules/platform/lib/entityRef/agentRef.js';
import { AgentNotFoundError, AmbiguousLegacyUrnError, UrnNotQualifiedError } from '../../../../shared/lib/entityRef/errors.js';
// typeResolvers — GraphQL type-level field resolvers extracted from resolvers.ts
// (split step 3). No behavior change.
import { isLifecycleActive } from '@hadron-memory/access-control';
import { GraphQLError } from 'graphql';
import {
  getPrimaryAgent,
  isGrantedAgentMemoryRole,
} from '../../../../modules/platform/lib/appAgent.js';
import { emitEventCodeUrnV2, registerEntryCode, emitInstalledAgentUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { composeAiConfigUrn, type AiConfigUrnOwner } from '../../../../modules/platform/lib/entityRef/aiConfigRef.js';
import { loadAiConfigOwners, aiConfigOwnerKey, type AiConfigOwnerInfo, type AiConfigOwnerRef } from '../../../../modules/platform/lib/aiConfigOwner.js';
// Spec 049 Phase 3b — AppRun.scope: the mint snapshot as the caller may read it.
import { parseRunScopeSnapshot, resolveRunScope, scopeInfoOf } from '../../../../modules/core/lib/scopes.js';
import { parseRunRegisterSnapshot, resolveRegister, snapshotRowsAsEntries, toGqlRegisterRows } from '../../../../modules/platform/lib/resolveRegister.js';
import { composeAppRunUrn } from '../../../../modules/platform/lib/entityRef/appRunRef.js';
import { resolveNodeRef } from '../../../../modules/core/lib/entityRef/nodeRef.js';
import { resendSenderDomainVerified } from '../../../../modules/platform/lib/resendSenders.js';
import {
  canSeeUserPersonalFields,
} from '../../../../modules/auth/lib/auth/userVisibility.js';
import { Prisma, type AgentVisibility } from '../../../../generated/prisma/index.js';
import { deserializeJson } from '../../../../shared/integrations/db/provider.js';
import {
  type Context, type ContextBase,
  isMemoryReadableCached,
  canReadMemoryRecord,
  requireOrgRole,
  requireOwnerOrOrgRole,
  isPlatformAdmin,
  isOrgMemberOrAdmin,
  requireAppRead,
  canReadApp,
  liveOrgAppWhere,
  APP_OWNER_MEMBER_ROLE,
  safeCanonicalUrn,
  AGENT_INCLUDE,
  AGENT_LINK_MEMORY_LIVE,
  APP_INCLUDE,
  getAccessibleMemoryIds,
  holdsContentReadIndependently,
  passesAgentManageGate,
} from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';
import {
  loadAppUrn,
  loadApp,
  appChildrenWithheld,
  appViewIsMemberOnly,
  appAdmissionOf,
  memberOnlyFromAdmission,
  recordAppAdmission,
  isUserOwnedAppOwnerMember,
  userOwnedAppOwnerMemberIds,
  userOwnedAppOwnerMemberWhere,
  orgAppOwnerMemberWhere,
  readPrimaryAgentRecordFromEager,
  readAllAgentRecordsFromEager,
  resolveAppSharedMemoryId,
} from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.app.js';
import { defaultAiConfigOf } from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.aiConfig.js';
import { listOrgExchangeConnections } from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.connection.js';
import { sessionScopeFilter } from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.session.js';
import { directReadableAgentFilter, readableNestedAgent, type NestedAgentRow } from '../../../../modules/platform/api/graphql/schema/resolvers.helpers.nestedAgent.js';
import { tickBatch } from '../../../../modules/core/api/graphql/schema/tickBatch.js';
import {
  agentImportsOf,
  agentRowOf,
  agentWithItemsOf,
  appCountOf,
  appInstallationsOf,
  appMemberCountOf,
  primeAgentAiConfig,
  primeAppRow,
} from './resolvers.types.batches.js';
import { viewerMayChangeAgentMemoryItem } from '../../../../modules/platform/api/graphql/schema/resolvers.mutation.agentMemory.js';
import { getMemberOrgIds } from '../../../../modules/auth/lib/auth/memberOrgIds.js';
import { WORKLOG_LOC } from '../../../../modules/team/api/graphql/schema/resolvers.teamWork.js';
import { isSessionLive, loadLastEventBySession, sessionLapsesAt, sessionState, DEFAULT_SESSION_DORMANCY_DAYS } from '../../../../modules/platform/lib/sessionActivity.js';
import type { SessionType } from '../../../../generated/prisma/index.js';
import { hasBoundAppSession, strictSessionMemoryFilter } from '../../../../modules/platform/lib/auth/sessionPrivacy.js';
import { projectSessionEventsFor } from '../../../../modules/core/api/graphql/schema/resolvers.usageProjection.js';
import { createdAtThen, pageArgs, pageEnvelope, pageOfField, sameValueThen } from '../../../../shared/api/graphql/pageBounds.js';
import { secretFields } from '../../../../modules/platform/api/graphql/schema/resolvers.secret.js';
import { familyNote, isKnownFamily } from '../../../../modules/platform/lib/family.js';

// Request-local only: a session list computes the event memory set once.
type SessionEventMemorySet = { ids: string[]; delegatedMemoryId: string | null };
const sessionEventMemoryReads = new WeakMap<Context, Promise<SessionEventMemorySet>>();
/**
 * #1645 / #9342: the rows `Session.events` and `Session.eventsPage` read: the session, if the caller may read it (null if not),
 * and the filter on its events (its own, with no memory or a memory the session read admits). One function, so the list, the
 * page and its total cannot disagree.
 */
async function sessionEventsScope(ctx: Context, sessionId: string) {
  const session = await ctx.db.session.findFirst({
    where: { AND: [{ id: sessionId }, await sessionScopeFilter(ctx)] },
    select: { id: true, userId: true },
  });
  if (!session) return null;
  const memoryIds = await sessionEventMemoryIds(ctx, sessionId);
  const where: Prisma.UsageEventWhereInput = { sessionId, OR: [{ memoryId: null }, { memoryId: { in: memoryIds } }] };
  return { session, where };
}

function sessionEventMemoryIds(ctx: Context, parentSessionId: string): Promise<string[]> {
  let read = sessionEventMemoryReads.get(ctx);
  if (!read) {
    read = (async () => {
      const accessible = await getAccessibleMemoryIds(ctx);
      const bound = hasBoundAppSession(ctx)
        ? await ctx.db.session.findFirst({
          where: { id: ctx.sessionId!, appId: ctx.appId! },
          select: { memoryId: true, memory: { select: { class: true } } },
        })
        : null;
      const memories = await ctx.db.memory.findMany({
        where: { AND: [
          { OR: [strictSessionMemoryFilter(ctx), ...(bound?.memoryId ? [{ id: bound.memoryId }] : [])] },
          { id: { in: accessible } },
        ] },
        select: { id: true },
      });
      return {
        ids: memories.map((m) => m.id),
        delegatedMemoryId: bound?.memory?.class === 'personal' || bound?.memory?.class === 'private'
          ? bound.memoryId : null,
      };
    })();
    sessionEventMemoryReads.set(ctx, read);
  }
  // The delegated strict-memory exception belongs only to this conversation.
  // Other readable parents in the same request retain their ordinary set.
  return read.then(({ ids, delegatedMemoryId }) => parentSessionId === ctx.sessionId || !delegatedMemoryId
    ? ids : ids.filter((id) => id !== delegatedMemoryId));
}

/**
 * #2610 / #3669 — `Node.eventCodeUrn` (and its deprecated alias `Node.actionUrn`,
 * the same value): the register entry's event code address
 * (`hrn:eventcode:<root>:<agent-slug>:<code>`), computed on read. Non-null only
 * for a `register:<code>` node in a LIVE Agent's system memory — the memory the
 * event code URN keys on is the holding Agent's own (`Node.memoryId` here), so a
 * `register:` loc anywhere else names no entry. Null, never a throw, on an
 * unemittable stored code atom (charset/length): one bad row must not fail the
 * query, and a wrong event code URN is worse than none.
 *
 * #2972 — entry-hood is `registerEntryCode`'s call: a NESTED `register:a:b`
 * loc is a writable namespace loc, not an entry, and nulls QUIETLY (no repair
 * warn); the null-and-log below is reachable only for a single-atom code the
 * emitter refuses — a real entry that needs repair.
 */
export async function resolveNodeEventCodeUrnField(
  n: { loc: string; memoryId: string },
  ctx: Context,
): Promise<string | null> {
  const code = registerEntryCode(n.loc);
  if (code === null) return null;
  const agent = await ctx.db.agent.findFirst({
    where: { systemMemoryId: n.memoryId, deletedAt: null },
    select: { urn: true },
  });
  // No live Agent keys this memory (a plain memory, or a deleted Agent whose
  // URN can no longer resolve): no event code address exists for this node.
  if (!agent) return null;
  try {
    return emitEventCodeUrnV2(agent.urn, code);
  } catch (err) {
    console.warn(
      `[Node.eventCodeUrn] register code ${JSON.stringify(code)} in memory ${n.memoryId} is not ` +
        'emittable as an event code URN; serving null. The STORED loc needs repair — this is not a ' +
        'malformed caller request:',
      err,
    );
    return null;
  }
}

/**
 * #757 — a Prisma `where` fragment selecting the Agents this caller may read,
 * mirroring the `agent(ref:)` gate: PUBLIC resolves for anyone (#551), a
 * non-public agent needs membership in its owning org, a user-owned agent
 * (spec 047) is readable by its owner, and an App-key principal may read the
 * agents installed in that App.
 *
 * ALWAYS returns a filter — never `undefined` — because `deletedAt: null` is
 * unconditional. `AgentImport.parentAgent` hydrates by bare `findUnique` with
 * no soft-delete check, so an unfiltered admin branch would let a platform
 * admin resolve a DELETED parent through `importedBy` even though every other
 * Agent read surface treats soft-deleted as unreadable (`Query.agent` returns
 * null). PR #843 review, Copilot.
 *
 * Use this to scope any field that returns OTHER tenants' Agent objects, where
 * the outer gate authorized a different agent than the one being hydrated.
 */
async function callerReadableAgentFilter(ctx: Context): Promise<Record<string, unknown>> {
  const live = { deletedAt: null };
  // This is the importedBy ROW-list audience, which includes the App's own
  // installed parents so App-key callers can see their adoption links. The
  // AgentImport.parentAgent object is separately checked against Query.agent.
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) return live;
  const or: Record<string, unknown>[] = [{ visibility: 'PUBLIC' }];
  if (ctx.userId) {
    const orgIds = await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache);
    if (orgIds.length > 0) or.push({ organizationId: { in: orgIds } });
    // spec 047: the caller's own org-less agents. Identity-scoped, so dropped
    // under impersonation (the shared-org session never sees user-owned rows).
    if (!ctx.impersonation) or.push({ ownerUserId: ctx.userId });
  }
  // This is a final row-list audience, not a candidate query: derived parents
  // need the App holder's usable license before their edge metadata is visible.
  if (ctx.appId) or.push({ id: { in: (await listAppInstallations(ctx.db, ctx.appId)).map(row => row.agentId) } });
  return { ...live, OR: or };
}

// Audit shape itself distinguishes ROW from DERIVED. Ruling6636734542
// permits it only behind the same whole-App gate as companion #3435. This
// marker belongs to this response and exact Context, not an authority cache.
type InstallationAuditRow = {appId:string;agentId?:string;createdAt?:Date;
  _installationAppCreatedAt?:Date;createdBy?:string|null;updatedBy?:string|null;updatedAt?:Date|null;
  _installationAuditRead?: WeakMap<Context,boolean>};
export async function wholeAppInstallationReadable(ctx:Context, appId:string):Promise<boolean> {
  const installations = await appInstallationsOf(ctx,appId);
  for(const row of installations) if(!(await readableNestedAgent(ctx,row.agent))) return false;
  return true;
}
// A3/A3.2: partial readers receive one App date for every installation;
// full readers keep the actual per-entry dates. No public roster groups by kind.
function servedInstallationOrder(readable:boolean) {
  return (left:{createdAt:Date;agentId:string},right:{createdAt:Date;agentId:string}) =>
    (readable ? left.createdAt.getTime()-right.createdAt.getTime() : 0) ||
      left.agentId.localeCompare(right.agentId);
}
function installationAuditField(field:'createdBy'|'updatedBy'|'updatedAt') {
  return async(row:InstallationAuditRow,_:unknown,ctx:Context)=>{
    const decision=row._installationAuditRead?.get(ctx);
    const readable=decision !== undefined ? decision : await wholeAppInstallationReadable(ctx,row.appId);
    return readable ? row[field] ?? null : null;
  };
}

/**
 * #2640: the App's primary installed Agent as this caller may read it, or null (none, or withheld).
 * Every App field that names the primary Agent (`agentId`, `installedAgentUrn`, `agent`, `mainAgent`) goes through here so
 * none can disclose what `agent` withholds. #8875 (#6382 W2, QAFU = a): the primary Agent is the App's main Agent
 * (`apps.main_agent_id`), on the eager path (its row among `appAgents` from APP_INCLUDE / ORG_INCLUDE) and the lazy one alike; null after
 * it is uninstalled until `setAppMainAgent` names another. `withItems`: the Agent with AGENT_INCLUDE (`Agent.memoryItems` is
 * non-null in the schema), for the fields that return the Agent object.
 */
async function readablePrimaryAgent(
  ctx: Context,
  a: { id: string; appAgents?: unknown; mainAgentId?: unknown },
  withItems = false,
): Promise<(NestedAgentRow & { urn?: string } & Record<string, unknown>) | null> {
  const eager = readPrimaryAgentRecordFromEager(a) as (NestedAgentRow & { urn?: string } & Record<string, unknown>) | null | undefined;
  if (eager !== undefined) return readableNestedAgent(ctx, eager);
  const agent = withItems ? await getPrimaryAgent(ctx.db, a.id, { include: AGENT_INCLUDE }) : await getPrimaryAgent(ctx.db, a.id);
  return readableNestedAgent(ctx, agent as (NestedAgentRow & { urn?: string } & Record<string, unknown>) | null);
}

/**
 * #853 — request-memoized "agent this caller may read", by id.
 *
 * `callerReadableAgentFilter` issues a membership query every call, and the
 * agent row is a second. An appRuns page allows 200 rows that commonly repeat
 * one agent, so the naive form costs up to 400 queries for a single selected
 * relation. Both halves are cached on the request Context, mirroring `loadApp`.
 */
function loadReadableAgent(ctx: Context, agentId: string): Promise<unknown | null> {
  const cache = (ctx.readableAgentCache ??= new Map<string, Promise<unknown | null>>());
  let pending = cache.get(agentId);
  if (!pending) {
    if ((ctx.appId && !ctx.userId && !ctx.impersonation) ||
        (!ctx.impersonation && isPlatformAdmin(ctx))) {
      // Pure App keys have a live installed-Agent exception to Query.agent's
      // user/org gate. The SQL audience filter cannot express grant lifecycle,
      // so use the same checked path as eager nested Agent relations.
      // #1787 (cor:dmo:050:13): a platform admin takes the same checked path —
      // the admin may MANAGE a user-owned Agent, so its nested point-read
      // routes through the gate, while the SQL filter (which also feeds the
      // LIST surfaces) keeps excluding other users' user-owned agents (#782).
      pending = ctx.db.agent.findUnique({ where: { id: agentId } })
        .then((agent) => readableNestedAgent(ctx, agent));
    } else {
      const filter = (ctx.readableAgentFilterCache ??= directReadableAgentFilter(ctx));
      pending = filter.then((readable) =>
        ctx.db.agent.findFirst({ where: { id: agentId, ...readable } }),
      );
    }
    cache.set(agentId, pending);
  }
  return pending;
}

/** A nested App object carries keys and members whose fields trust the App gate. */
async function loadReadableNestedApp(ctx: Context, appId: string) {
  const app = await loadApp(ctx, appId);
  if (!app || app.deletedAt) return null;
  try {
    await requireAppRead(ctx, app);
  } catch (error) {
    if (error instanceof GraphQLError && error.extensions.code === 'FORBIDDEN') return null;
    throw error;
  }
  return app;
}

/**
 * #2089: is this App's roster / install / AI projection withheld from the
 * caller? Decided from the App row (request-memoized by `loadApp`), never from
 * a prefetched relation on the parent object, so an eager `appAgents`, `_count`
 * or first-Agent id cannot override it. `false` when the App is unknown (the
 * pre-existing behavior of each field then applies).
 */
async function appProjectionWithheld(ctx: Context, parent: { id: string }): Promise<boolean> {
  // #5965: an organization's App the read that returned it recorded: decided from the admission, no statement.
  const admission = appAdmissionOf(ctx, parent);
  if (admission) return memberOnlyFromAdmission(ctx, admission);
  const app = await loadApp(ctx, parent.id);
  if (!app) return false;
  // #5761 (QAY A): an organization's App withholds it from a plain outside member (appChildrenWithheld is user-owned only).
  return appChildrenWithheld(ctx, app) || (await appMemberOnlyView(ctx, parent));
}

/**
 * #3765 (ruling 0260, cor:dmo:050:12): is this App's ROSTER (members, memberCount, appAgents, agents, and the same install fact as
 * agentId / agent / installedAgentUrn) withheld from the caller? Everything {@link appProjectionWithheld} withholds, except from a
 * current owner-role member of the user-owned App: "the same rights as the App's owner, except a user-owned App's AI
 * configuration". The member is decided by {@link isUserOwnedAppOwnerMember} in its own statement (a live, non-impersonated user with
 * a CURRENT owner-role row on a live user-owned App), never from a cached or token-carried role. The AI configuration fields keep
 * {@link appProjectionWithheld}, so this arm cannot loosen them.
 */
async function appRosterWithheld(ctx: Context, parent: { id: string }): Promise<boolean> {
  // #5965: an organization's App the read that returned it recorded: decided from the admission, no statement.
  const admission = appAdmissionOf(ctx, parent);
  if (admission) return memberOnlyFromAdmission(ctx, admission);
  const app = await loadApp(ctx, parent.id);
  if (!app) return false;
  // #5761 (R1): an organization's App withholds its roster and installs from a plain outside member.
  if (!appChildrenWithheld(ctx, app)) return appMemberOnlyView(ctx, parent);
  return !(await isUserOwnedAppOwnerMember(ctx, app));
}

/** One verdict per App per request (keyed on the request context, never shared across callers): the per-field resolvers share it. */
const memberOnlyVerdicts = new WeakMap<object, Map<string, Promise<boolean>>>();
/**
 * #5636 (Holger R1/R2): is the caller a PLAIN member of this user-owned App, so that every field outside the stamped member
 * projection (identity, properties, the member's own `viewer*`/`selfJoin` answers) answers `null` = withheld? Decided from the
 * App row (request-memoized by `loadApp`) and a current-membership point query, never from the parent object; the verdict is
 * memoized per request context, so a removal committed mid-request is judged on the next request (as `appProperties` does).
 */
async function appMemberOnlyView(ctx: Context, parent: { id?: string } | undefined): Promise<boolean> {
  const appId = parent?.id;
  if (!appId) return true; // fail closed: a parent with no id is withheld
  // #5965: the read that returned this very object recorded how it admitted it (an organization's App): no statement, and the
  // per-context verdict memo below is neither consulted nor fed. An object with no record keeps today's path.
  const admission = appAdmissionOf(ctx, parent);
  if (admission) return memberOnlyFromAdmission(ctx, admission);
  let perCtx = memberOnlyVerdicts.get(ctx);
  if (!perCtx) memberOnlyVerdicts.set(ctx, (perCtx = new Map()));
  let verdict = perCtx.get(appId);
  if (!verdict) {
    verdict = (async () => {
      const app = await loadApp(ctx, appId);
      return !!app && (await appViewIsMemberOnly(ctx, app)); // an unknown App has no row to project: the pre-change field logic applies
    })();
    perCtx.set(appId, verdict);
  }
  return verdict;
}

/**
 * The scalar App columns with no resolver of their own that a plain member does not receive. One resolver each, so a field
 * added to this list is withheld without a second place to remember (the unruled fields stay withheld until Holger lists them).
 */
export const MEMBER_WITHHELD_APP_COLUMNS = [
  'agentTools', 'createUserPermission', 'identifyUserMethod', 'expiresAt', 'sessionTimeoutSeconds', 'sessionDormancyDays',
  'agentSessionsExpire', 'anonymousTtlDays', 'trainingMode', 'surfaces', 'policy', 'sweepMode', 'teamPausedAt', 'chatTurnLimits',
  'teamDarkWindowSeconds', // #6618 (cor:agt:050:34): the stored per-App dark-team window; a plain member reads TeamHealth.windowSeconds instead
] as const;
export const memberWithheldAppColumns = Object.fromEntries(
  MEMBER_WITHHELD_APP_COLUMNS.map((field) => [
    field,
    async (a: { id: string } & Record<string, unknown>, _: unknown, ctx: Context) =>
      (await appMemberOnlyView(ctx, a)) ? null : (a[field] ?? null),
  ]),
) as Record<(typeof MEMBER_WITHHELD_APP_COLUMNS)[number], (a: { id: string } & Record<string, unknown>, _: unknown, ctx: Context) => Promise<unknown>>;

export async function filterReadableAppRows<T extends {
  id: string;
  organizationId: string | null;
  ownerUserId: string | null;
  deletedAt: Date | null;
}>(ctx: Context, apps: T[], knownOrgIds?: string[]): Promise<T[]> {
  if (apps.length === 0) return apps;
  // These callers already fetched the App rows. Use the same live-membership
  // scope as requireOrgRole once for the whole list, rather than reloading
  // each App and issuing one membership lookup per row. #5965: a caller that has just read the very same set (the install
  // lists' prefilter) passes it down instead of reading it again.
  const orgIds = knownOrgIds ?? (ctx.userId
    ? await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache)
    : []);
  const readableOrgIds = new Set(orgIds);
  const platformAdmin = isPlatformAdmin(ctx);
  // #2089, widened by #5636: the user-owned Apps the caller is a CURRENT member of, read in ONE query for the whole list (no per-row lookup).
  const candidateIds = ctx.userId && !ctx.impersonation
    ? apps.filter((a) => !a.deletedAt && a.ownerUserId !== null && a.ownerUserId !== ctx.userId).map((a) => a.id)
    : [];
  // #5761: and the organization's Apps the caller reaches only as a CURRENT member (any role), in the same one query.
  // An impersonated session is refused on this arm below, so it reads no member rows for it either (as the user-owned arm).
  const orgCandidateIds = ctx.userId && !ctx.impersonation && !platformAdmin
    ? apps.filter((a) => !a.deletedAt && a.ownerUserId === null && a.organizationId !== null && !readableOrgIds.has(a.organizationId)).map((a) => a.id)
    : [];
  const memberIds = [...candidateIds, ...orgCandidateIds];
  const memberOf = new Set<string>(
    memberIds.length === 0
      ? []
      : (await ctx.db.appMember.findMany({
          where: {
            userId: ctx.userId!,
            appId: { in: memberIds }, // #5636, #5761: a member of ANY role (the projection withholds what a plain member may not see)
            // live-App and current-member decided in the same statement; an organization's App also needs a live organization
            // (SEC10 P2-1: an org soft-delete does not cascade to its Apps). A user-owned App has no organization to test.
            app: { deletedAt: null, OR: [{ ownerUserId: { not: null } }, liveOrgAppWhere()] },
          },
          select: { appId: true },
        })).map((m) => m.appId),
  );
  const readable = apps.filter((app) => {
    if (app.deletedAt) return false;
    if (app.ownerUserId !== null) {
      if (ctx.impersonation || !ctx.userId) return false;
      return app.ownerUserId === ctx.userId || memberOf.has(app.id);
    }
    if (app.organizationId === null) return false;
    // #5965: record the arm that admitted this row (one list resolution's own object), so its fields decide without a statement.
    if (platformAdmin) { recordAppAdmission(ctx, app, { via: 'platform' }); return true; }
    if (readableOrgIds.has(app.organizationId)) { recordAppAdmission(ctx, app, { via: 'organization' }); return true; }
    if (ctx.impersonation || !ctx.userId || !memberOf.has(app.id)) return false; // #5761
    recordAppAdmission(ctx, app, { via: 'member' });
    return true;
  });
  // hadron-internal#202: the list form of `canReadApp` narrows as it does, for a caller the credential rule narrows.
  return narrowAppsToCredentialReach(ctx.db, ctx, readable);
}

/** One verdict per organization (or user-owned App) per request, keyed on the request context: a role changed between requests is judged on the next. */
const fineReasonVerdicts = new WeakMap<object, Map<string, Promise<boolean>>>();
/**
 * #3464 slice B: may this caller read the FINE reason an install is unusable (which licence cause, or that
 * the owner is no longer eligible)? Only an organization ADMIN (a platform ADMIN or OWNER included, as `requireOrgRole` decides)
 * or, for a user-owned App, its owning user or a current owner-role member: the people who can act on it. An impersonated
 * session, a headless run, a worker-bound session and a caller with no user (an App key) act for someone else or for nobody,
 * as `Organization.agentOrgGrants` rules, and read the coarse value. Decided once per organization per request, by a denial
 * typed FORBIDDEN (whatever its message); any other failure surfaces, and is not kept for the rest of the request (#7728 F2).
 */
async function mayReadFineInstallReason(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (ctx.impersonation || isRunPrincipal(ctx) || currentActor().workerId || currentActorAmbiguity() || !ctx.userId) return false;
  if (app.organizationId !== null && ctx.organizationId && ctx.organizationId !== app.organizationId && !isPlatformAdmin(ctx)) return false;
  const key = app.organizationId ?? `app:${app.id}`;
  let perCtx = fineReasonVerdicts.get(ctx);
  if (!perCtx) fineReasonVerdicts.set(ctx, (perCtx = new Map()));
  let verdict = perCtx.get(key);
  if (!verdict) {
    verdict = (async () => {
      if (app.organizationId !== null) {
        try {
          await requireOrgRole(ctx, app.organizationId, 'ADMIN');
          return true;
        } catch (e) {
          if (e instanceof GraphQLError && e.extensions?.code === AUTHORIZATION_DENIED_CODE) return false;
          throw e;
        }
      }
      if (app.ownerUserId === ctx.userId) return true;
      return (await ctx.db.appMember.findFirst({
        where: { appId: app.id, userId: ctx.userId!, role: APP_OWNER_MEMBER_ROLE, app: { deletedAt: null } },
        select: { appId: true },
      })) !== null;
    })();
    perCtx.set(key, verdict);
    // A read that failed is not a verdict: the next ask on this context asks again (#7728 F2).
    verdict.catch(() => { if (perCtx!.get(key) === verdict) perCtx!.delete(key); });
  }
  return verdict;
}

/** The Agent an `agentRef` names AND the caller may read, once per (request, ref): Apps of one list ask after the same Agent (#7728 F5). */
const readableAgentIds = new WeakMap<object, Map<string, Promise<string | null>>>();
function readableAgentIdOf(ctx: Context, agentRef: string): Promise<string | null> {
  let perCtx = readableAgentIds.get(ctx);
  if (!perCtx) readableAgentIds.set(ctx, (perCtx = new Map()));
  let found = perCtx.get(agentRef);
  if (!found) {
    found = (async () => {
      try {
        const { id } = await resolveAgentRef(ctx.db, agentRef);
        const readable = await readableNestedAgent(ctx, await ctx.db.agent.findUnique({
          where: { id },
          select: { id: true, deletedAt: true, visibility: true, organizationId: true, ownerUserId: true },
        }));
        return readable?.id ?? null;
      } catch (error) {
        if (!(error instanceof AgentNotFoundError || error instanceof UrnNotQualifiedError || error instanceof AmbiguousLegacyUrnError)) throw error;
        return null;
      }
    })();
    perCtx.set(agentRef, found);
    // A read that failed is not an answer: the next ask on this context reads again.
    found.catch(() => { if (perCtx!.get(agentRef) === found) perCtx!.delete(agentRef); });
  }
  return found;
}

/**
 * #3464 slice B (Holger's ruling A, Q1): `App.agentInstallation(agentRef:)`. The order: the install-list audience (the audience
 * of `App.agents` and of `Agent.apps`, both), then the Agent read gate, then this App's installs, so a ref that names a real
 * Agent installed elsewhere costs what a nonexistent one does, and every refusal is the same null, no error.
 * Nothing but the enum leaves: no date, grantor or id. The fine reason is told by {@link mayReadFineInstallReason}; an
 * uninstalled App is an App fact and asks no role question.
 */
async function agentInstallationOf(ctx: Context, parent: { id: string }, agentRef: string) {
  if (await appRosterWithheld(ctx, parent)) return null;
  const app = await loadReadableNestedApp(ctx, parent.id);
  if (!app || (await keepInstallListAudience(ctx, [app])).length === 0) return null;
  const agentId = await readableAgentIdOf(ctx, agentRef);
  if (!agentId) return null;
  const verdict = await batchedAppInstallVerdict(ctx, ctx.db, app.id, agentId);
  if (!verdict) return null;
  if (verdict.reason === null) return { usable: true, reason: null };
  if (verdict.reason === 'APP_UNINSTALLED') return { usable: false, reason: verdict.reason };
  return { usable: false, reason: (await mayReadFineInstallReason(ctx, app)) ? verdict.reason : coarsen(verdict.reason) };
}

/**
 * hadron-internal#103 (cor:dmo:050:02 "Built for a user-owned App", cor:dmo:050:12): the inverse install lists
 * (`Agent.apps`, `Agent.appAgents`) answer "this App runs this Agent", which a plain member of a USER-owned App is withheld
 * (#5636's projection answers `App.agents` / `App.appAgents` null for them). So after {@link filterReadableAppRows}, keep a
 * user-owned App only for its owning user or a CURRENT owner-role member, decided in ONE point query for the whole list
 * (live App and current role in the same statement, never a cached role). #5761: an organization's App passes unchanged for
 * a caller who reads its organization (or a platform ADMIN/OWNER, or a caller with no user, whom the row filter decides), and
 * otherwise (an outside member, admitted by the row filter) not at all: the same one query asks for an owner role that counts, and
 * on an organization's App only a live member's does (hadron-internal#125). Scoped to
 * these two resolvers on purpose: the shared row filter keeps admitting a member of any role for its other callers.
 * So this filter alone passes an App key (no user) for an organization's App. `App.agentInstallation` still answers an App key
 * null, and the gate that does it is the App read gate in {@link loadReadableNestedApp} (`requireAppRead`, which a caller with
 * no user does not pass), asked before this filter in {@link agentInstallationOf} (#8239 F1; the pin is the App-key case of #7728 F9).
 */
export async function keepInstallListAudience<T extends { id: string; ownerUserId: string | null; organizationId: string | null }>(ctx: Context, apps: T[]): Promise<T[]> {
  // #5761: an organization's App reached without reading the organization (an outside member, admitted by the row filter) is
  // withheld the install fact: no owner role counts for them there (hadron-internal#125).
  const platformAdmin = isPlatformAdmin(ctx);
  // #5965: the row filter recorded how it admitted each organization's App, so the audience is read from that record and the
  // caller's organizations are read again only for a row with no record (a caller that did not go through the row filter).
  const unrecorded = (a: T) => a.ownerUserId === null && !appAdmissionOf(ctx, a);
  const readableOrgIds = new Set(
    ctx.userId && !platformAdmin && apps.some(unrecorded)
      ? await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache)
      : [],
  );
  // No user on the context (an App key): the row filter decided these rows, and an organization's row passes as before #5761.
  const outsideOrgApp = (a: T) => {
    if (!ctx.userId || a.ownerUserId !== null || platformAdmin) return false;
    const admission = appAdmissionOf(ctx, a);
    if (admission) return admission.via === 'member';
    return a.organizationId === null || !readableOrgIds.has(a.organizationId);
  };
  const asker = ctx.userId && !ctx.impersonation ? ctx.userId : null;
  // hadron-internal#106: a user-owned App's owner role is read by the same statement as the point query
  // `isUserOwnedAppOwnerMember` (its batch sibling, one shared `where`); an outside organization's App keeps its own lookup,
  // where the role counts for a live member of that organization only (hadron-internal#125).
  const userOwnedIds = asker ? apps.filter((a) => a.ownerUserId !== null && a.ownerUserId !== asker).map((a) => a.id) : [];
  const outsideOrgIds = asker ? apps.filter(outsideOrgApp).map((a) => a.id) : [];
  const [userOwnedOwnerRole, orgOwnerRole] = await Promise.all([
    asker ? userOwnedAppOwnerMemberIds(ctx.db, asker, userOwnedIds) : Promise.resolve(new Set<string>()),
    outsideOrgIds.length > 0
      ? ctx.db.appMember.findMany({
          where: { appId: { in: outsideOrgIds }, ...ownerRoleOfPerson(asker!), app: { deletedAt: null } },
          select: { appId: true },
        }).then((rows) => new Set(rows.map((m) => m.appId)))
      : Promise.resolve(new Set<string>()),
  ]);
  const ownerRoleOf = { has: (id: string) => userOwnedOwnerRole.has(id) || orgOwnerRole.has(id) };
  return apps.filter((a) => {
    if (a.ownerUserId === null && !outsideOrgApp(a)) return true;
    if (ctx.impersonation || !ctx.userId) return false;
    return a.ownerUserId === ctx.userId || ownerRoleOf.has(a.id);
  });
}

/**
 * #853 — request-memoized entry-node resolution from a run's `entryNodeUrn`.
 * Resolving a URN costs a memory lookup plus a node lookup, and runs of one App
 * overwhelmingly share one entry node. Misses (deleted, moved, or an
 * unresolvable legacy URN) are cached too — all normal for a historical run.
 */
function loadEntryNode(ctx: Context, entryNodeUrn: string): Promise<{ memoryId: string } | null> {
  const cache = (ctx.entryNodeCache ??= new Map<string, Promise<{ memoryId: string } | null>>());
  let pending = cache.get(entryNodeUrn);
  if (!pending) {
    pending = (async () => {
      let id: string;
      try {
        ({ id } = await resolveNodeRef(ctx.db, entryNodeUrn));
      } catch {
        return null;
      }
      return ctx.db.node.findFirst({ where: { id, deletedAt: null } }) as Promise<{ memoryId: string } | null>;
    })();
    cache.set(entryNodeUrn, pending);
  }
  return pending;
}

/** The Session parent shape the liveness fields read; partial on a narrow select. */
type SessionLivenessParent = {
  id: string;
  appId?: string | null;
  type?: SessionType;
  startedAt?: Date;
  updatedAt?: Date | null;
  autoExpiredAt?: Date | null;
  endedAt?: Date | null;
  deletedAt?: Date | null;
  expiresAt?: Date | null;
};

/**
 * #1623 review (local reviewer, two P2s): the fallback point read, memoized per
 * request and session id. Without it a narrow parent selecting both `isLive`
 * and `lapsesAt` read the row twice, and the two reads could straddle an
 * `endSession`, answering `{ isLive: true, lapsesAt: null }`. Sharing one read
 * per request makes both fields describe ONE snapshot. Every Session resolver
 * on main returns full rows today, so this path is defensive.
 */
const livenessRowReads = new WeakMap<object, Map<string, Promise<unknown>>>();
function readLivenessRowOnce(ctx: Context, id: string) {
  let perRequest = livenessRowReads.get(ctx);
  if (!perRequest) {
    perRequest = new Map();
    livenessRowReads.set(ctx, perRequest);
  }
  let read = perRequest.get(id);
  if (!read) {
    read = ctx.db.session.findUnique({
      where: { id },
      select: { id: true, appId: true, type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, deletedAt: true, expiresAt: true },
    });
    perRequest.set(id, read);
  }
  return read as Promise<{
    id: string; appId: string | null; type: SessionType; startedAt: Date; updatedAt: Date | null;
    autoExpiredAt: Date | null; endedAt: Date | null; deletedAt: Date | null; expiresAt: Date | null;
  } | null>;
}

/**
 * #2288: retain terminal evidence and memoize one row/activity snapshot for
 * all three fields, including sequential narrow-parent reads. Never mutate it.
 */
const sessionSnapshots = new WeakMap<object, Map<string, ReturnType<typeof loadSessionSnapshot>>>();
const fullSessionSnapshots = new WeakMap<object, WeakMap<object, ReturnType<typeof loadSessionSnapshot>>>();
const hasSessionColumns = (s: SessionLivenessParent) => !!s.type && !!s.startedAt
  && s.deletedAt !== undefined && s.expiresAt !== undefined && s.appId !== undefined;
const sessionReadTimes = new WeakMap<object, Date>();
function sessionReadTime(ctx: Context): Date {
  let now = sessionReadTimes.get(ctx);
  if (!now) { now = new Date(); sessionReadTimes.set(ctx, now); }
  return now;
}
async function loadSessionSnapshot(ctx: Context, s: SessionLivenessParent) {
  const now = sessionReadTime(ctx);
  const row = hasSessionColumns(s)
    ? s
    : await readLivenessRowOnce(ctx, s.id);
  if (!row || !row.type || !row.startedAt) return null;
  const session = {
    id: row.id, appId: row.appId ?? null, type: row.type, startedAt: row.startedAt,
    updatedAt: row.updatedAt ?? null, autoExpiredAt: row.autoExpiredAt ?? null,
    endedAt: row.endedAt ?? null, deletedAt: row.deletedAt ?? null, expiresAt: row.expiresAt ?? null,
  };
  const lastEventAt = session.endedAt || session.deletedAt ? null : await lastEventAtBatched(ctx, row.id);
  return { row: session, lastEventAt, now };
}
function sessionSnapshot(ctx: Context, s: SessionLivenessParent) {
  // A serial mutation may return a NEW full parent for the same id. Share a
  // snapshot among that parent's fields, not across distinct mutation results.
  // Preserve the historical id memo only for narrow fallback parents.
  if (hasSessionColumns(s)) {
    let parents = fullSessionSnapshots.get(ctx);
    if (!parents) { parents = new WeakMap(); fullSessionSnapshots.set(ctx, parents); }
    let snapshot = parents.get(s);
    if (!snapshot) { snapshot = loadSessionSnapshot(ctx, s); parents.set(s, snapshot); }
    return snapshot;
  }
  let rows = sessionSnapshots.get(ctx);
  if (!rows) { rows = new Map(); sessionSnapshots.set(ctx, rows); }
  let snapshot = rows.get(s.id);
  if (!snapshot) { snapshot = loadSessionSnapshot(ctx, s); rows.set(s.id, snapshot); }
  return snapshot;
}

/** Read each session's OWN App policy, batched and memoized for the request. */
const dormancyPolicies = new WeakMap<object, Map<string, Promise<number>>>();
const dormancyPolicyBatches = new WeakMap<object, { ids: Set<string>; result: Promise<Map<string, number>> }>();
function sessionDormancyDays(ctx: Context, appId: string | null): Promise<number> {
  if (!appId) return Promise.resolve(DEFAULT_SESSION_DORMANCY_DAYS);
  let cache = dormancyPolicies.get(ctx);
  if (!cache) { cache = new Map(); dormancyPolicies.set(ctx, cache); }
  let policy = cache.get(appId);
  if (!policy) {
    let batch = dormancyPolicyBatches.get(ctx);
    if (!batch) {
      const ids = new Set<string>();
      const result = Promise.resolve().then(async () => {
        dormancyPolicyBatches.delete(ctx);
        const rows = await ctx.db.app.findMany({ where: { id: { in: [...ids] } }, select: { id: true, sessionDormancyDays: true } });
        return new Map(rows.map(row => [row.id, row.sessionDormancyDays]));
      });
      batch = { ids, result };
      dormancyPolicyBatches.set(ctx, batch);
    }
    batch.ids.add(appId);
    policy = batch.result.then(rows => rows.get(appId) ?? DEFAULT_SESSION_DORMANCY_DAYS);
    cache.set(appId, policy);
  }
  return policy;
}

/**
 * hadron-cli#791 — the latest attributed usage event for a session, batched
 * per request: every `Session.isLive` resolved in the same tick shares ONE
 * grouped query. The repo has no DataLoader; GraphQL invokes a list's item
 * resolvers synchronously, so the whole page joins the batch before the
 * microtask that runs it.
 */
const lastEventBatches = new WeakMap<object, { ids: Set<string>; result: Promise<Map<string, Date | null>> }>();
function lastEventAtBatched(ctx: Context, sessionId: string): Promise<Date | null | undefined> {
  let batch = lastEventBatches.get(ctx);
  if (!batch) {
    const ids = new Set<string>();
    const result = Promise.resolve().then(() => {
      lastEventBatches.delete(ctx);
      return loadLastEventBySession(ctx.db as never, [...ids]);
    });
    batch = { ids, result };
    lastEventBatches.set(ctx, batch);
  }
  batch.ids.add(sessionId);
  return batch.result.then((byId) => byId.get(sessionId));
}

type OrgAppRow = Prisma.AppGetPayload<{ include: typeof APP_INCLUDE }>;
const orgAppsOf = tickBatch<string, OrgAppRow[]>(async (ctx, organizationIds) => byOrganization(await ctx.db.app.findMany({
  where: { organizationId: { in: organizationIds }, deletedAt: null },
  include: APP_INCLUDE,
  orderBy: { name: 'asc' },
})), []);

/**
 * #3932: `AiServiceConfig.urn` owner lookups raised in the same tick share one query per owner kind
 * ({@link loadAiConfigOwners}); keyed by the request Context, so nothing is kept past the tick. The batch is keyed by
 * the string {@link aiConfigOwnerKey}; the ref behind each key is kept beside it, so the key is never parsed back (#3958).
 */
/** `Organization.agents` for every organization of one tick. The filter depends on the CALLER only, never on the parent. */
const orgAgentsOf = tickBatch<string, OrgAgentRow[]>(async (ctx, organizationIds) => {
  const where: Prisma.AgentWhereInput = { organizationId: { in: organizationIds }, deletedAt: null };
  if (ctx.userId) {
    // PERSONAL: only creator; ORGANIZATION + PUBLIC: all org members.
    // 035-visibility-enum-cleanup: agents use AgentVisibility now; the
    // creator-only draft value is PERSONAL (was PRIVATE).
    // #876 class sweep: the PERSONAL branch is creator-keyed, so under
    // impersonation the target's private DRAFT agents surfaced inside the
    // shared org. The org is right; the predicate is identity-derived.
    where.OR = ctx.impersonation
      ? [{ visibility: { not: 'PERSONAL' as AgentVisibility } }]
      : [
          { visibility: { not: 'PERSONAL' as AgentVisibility } },
          { visibility: 'PERSONAL' as AgentVisibility, createdBy: ctx.userId },
        ];
  } else {
    // No user (App Key / unauthenticated): never expose PERSONAL
    // (creator-only draft) agents.
    where.visibility = { not: 'PERSONAL' as AgentVisibility };
  }
  return byOrganization(await ctx.db.agent.findMany({ where, include: AGENT_INCLUDE, orderBy: { name: 'asc' } }));
}, []);
type OrgAgentRow = Prisma.AgentGetPayload<{ include: typeof AGENT_INCLUDE }>;

const aiConfigOwnerRefs = new WeakMap<ContextBase, Map<string, AiConfigOwnerRef>>();

const aiConfigOwnerBatch = tickBatch<string, AiConfigOwnerInfo | null>(async (ctx, keys) => {
  const known = aiConfigOwnerRefs.get(ctx);
  aiConfigOwnerRefs.delete(ctx); // before any await: a lookup raised after this point starts the next tick's map
  const refs = keys.flatMap((k) => { const r = known?.get(k); return r ? [r] : []; });
  return loadAiConfigOwners(ctx.db, refs);
}, null);
const aiConfigOwnerLookup = (ctx: Context, ref: AiConfigOwnerRef) => {
  const key = aiConfigOwnerKey(ref);
  let known = aiConfigOwnerRefs.get(ctx);
  if (!known) aiConfigOwnerRefs.set(ctx, (known = new Map()));
  known.set(key, ref);
  return aiConfigOwnerBatch(ctx, key);
};

const aiConfigWarned = new WeakSet<object>();
/** A warn that speaks once per request: the first call logs, the rest of that request stay quiet. */
function aiConfigWarnOnce(ctx: Context): (msg: string) => void {
  return (msg) => {
    if (aiConfigWarned.has(ctx)) return;
    aiConfigWarned.add(ctx);
    console.warn(`${msg} (further aiconf URN misses in this request are not logged)`);
  };
}

// #6153: auth's own type resolvers are reached through its manifest.
const authTypes = moduleManifests.auth.graphql.resolvers;

export const typeResolvers = {
  // #6898: core's types first; Node, Memory and Organization below add the fields a module above answers.
  ...coreTypeResolvers,
  ...servedPromptTypeResolvers,
  AiServiceConfig: {
    /**
     * #3857 (cor:urn:010:01, V60-V63): the config's URN, COMPUTED from its
     * owner's current URN plus its name; null (logged) for a name that cannot be
     * a URN atom. Identity only, so it sits on the row the caller already read
     * through the config's own gate; it reads the owner's stored urn column and
     * returns a string, never the owner object.
     */
    urn: async (
      config: { name: string; ownerType: 'HADRON_SERVER' | 'ORGANIZATION' | 'APP' | 'AGENT'; ownerId: string },
      _: unknown,
      ctx: Context,
    ): Promise<string | null> => {
      // #3932: the owner is loaded per request tick, one query per owner kind; a config that cannot have a URN is
      // logged once per request (the first one), not once per row.
      const warn = aiConfigWarnOnce(ctx);
      let owner: AiConfigUrnOwner | null;
      const info = await aiConfigOwnerLookup(ctx, { ownerType: config.ownerType, ownerId: config.ownerId });
      switch (config.ownerType) {
        case 'HADRON_SERVER':
          // `server` is the server answering (R3): only the CURRENT server's
          // configs have the URN; another hadron_server row's would collide.
          if (info?.current) {
            owner = { kind: 'server' };
          } else {
            warn(`[aiconf-urn] no URN for a config of hadron_server ${config.ownerId}: it is not the current server`);
            owner = null;
          }
          break;
        case 'ORGANIZATION':
        case 'APP':
        case 'AGENT': {
          // #3958: an owner row that is missing, or has a NULL urn, has no URN to compose from. The answer stays null
          // (cor:urn:010:01); the data fault is logged once per request like the other null cases.
          if (info?.urn != null) {
            owner = { kind: config.ownerType === 'ORGANIZATION' ? 'org' : config.ownerType === 'APP' ? 'app' : 'agent', urn: info.urn };
          } else {
            warn(`[aiconf-urn] no URN for a config of ${config.ownerType.toLowerCase()} ${config.ownerId}: ${info ? 'the owner has a NULL urn' : 'the owner row is missing'}`);
            owner = null;
          }
          break;
        }
        default:
          // Every emitter projects through toGqlAiServiceConfig, which always
          // carries the owner; a row without it must not read as "no URN" quietly.
          warn('[aiconf-urn] AiServiceConfig parent without a known ownerType; urn is null');
          owner = null;
      }
      return owner ? composeAiConfigUrn(owner, config.name, warn) : null;
    },
  },
  Chat: {
    servedPrompts: servedPromptOwnerFields.chatServedPrompts,
  },
  Secret: secretFields,
  McpServer: {
    // headersEncrypted is not in the GraphQL type at all; readers get only
    // this boolean (write-only secret posture, same as tool-held tokens).
    hasHeaders: (s: { headersEncrypted?: string | null }) => s.headersEncrypted != null,
  },
  // HomeAssistantInstance / Secret have no entry: their encrypted columns
  // (tokenEncrypted, valueEncrypted) are absent from the GraphQL type entirely
  // (write-only secret posture, #677), so there is nothing to derive — and
  // since #205 their timestamps serialize through the DateTime scalar.
  ResendSender: {
    hasApiKey: (s: { apiKeyEncrypted?: string | null }) => s.apiKeyEncrypted != null,
    from: (s: { fromAddress: string }) => s.fromAddress,
    // #4865 — authorize BEFORE the lookup. This field spends the org's Resend key at the
    // capability tool, so it re-derives the sender's own read gate (resendSender's
    // isOrgMemberOrAdmin) instead of trusting whatever query handed the object out: the list
    // also answers App keys of the org, which are not members. No access, no decrypt, no call.
    domainVerified: async (
      s: { id: string; organizationId: string; fromAddress: string; apiKeyEncrypted: string },
      _: unknown,
      ctx: Context,
    ): Promise<boolean | null> => {
      if (!(await isOrgMemberOrAdmin(ctx, s.organizationId))) return null;
      return resendSenderDomainVerified(s);
    },
  },
  CompiledBootPrompt: {
    lintWarnings: (r: { node: { id: string }; revNo: number }, args: { first?: number | null; after?: string | null }, ctx: Context) =>
      import('../../../../modules/platform/lib/compiledBootPromptLint.js').then(m => m.lintCompiledRevision(ctx, r.node.id, r.revNo, args)),
  },
  NodeApprovalReceipt: {
    /** #2048 — the same warnings as Node.lintWarnings, for the node just approved; approving never blocked on them. */
    lintWarnings: (r: { nodeId: string }, args: { first?: number | null; after?: string | null }, ctx: Context) =>
      lintWarningPageForNodeId(ctx, r.nodeId, args),
  },
  // core's own fields come guarded; a module above answers these, and they pass the same guards (nodeFieldGuards.ts).
  Node: {
    ...coreTypeResolvers.Node,
    // The modules' own `Node` fields (#7519; specs' #5109 lint today) are merged in here so that they pass the guards; a field
    // stated here and by a module is refused at load.
    ...guardNodeFieldsFromAbove(mergeResolverMaps('Node', {
      /** #2048 — link lint, computed on read from the stored source and the caller's own reads; null when unavailable. */
      lintWarnings: (
        n: { id: string; memoryId: string; content: string | null; role?: string | null; nodeType?: string | null },
        args: { first?: number | null; after?: string | null },
        ctx: Context,
      ) => lintWarningPage(ctx, n, args),
      // #2610 — the event code register address for a register:<code> entry in
      // an Agent system memory; null for every other node. A second address beside
      // `urn` (which keeps resolving), computed from the holding Agent's own urn.
      eventCodeUrn: (n: { loc: string; memoryId: string }, _: unknown, ctx: Context) =>
        resolveNodeEventCodeUrnField(n, ctx),
      // #3669 gate decision 2: the deprecated alias an installed CLI or portal still
      // selects — the SAME value (the hrn:eventcode spelling), never the retired one.
      actionUrn: (n: { loc: string; memoryId: string }, _: unknown, ctx: Context) =>
        resolveNodeEventCodeUrnField(n, ctx),
    }, composedFieldsOf(Object.values(moduleManifests), 'Node'))),
  },
  AppRun: {
    /** #2047: the run's record, self-authorized (the run read gate). */
    servedPrompt: servedPromptOwnerFields.runServedPrompt,
    // #2439: BigInt over the wire as a string, like UsageEvent.costMicroCents; NULL = unknown.
    costMicroCents: (r: { costMicroCents?: bigint | null }) => r.costMicroCents != null ? r.costMicroCents.toString() : null,
    // #5024 (A15, gate ruling 1 = (a)): the run's counter plus the corrections of its units; null when the counter is unknown
    // (a run minted before it) or none of its units was corrected.
    correctedCostMicroCents: async (r: { id: string; costMicroCents?: bigint | null }, _: unknown, ctx: Context) => {
      if (r.costMicroCents == null) return null;
      const delta = await runCorrectionDelta(ctx, ctx.db, r.id);
      return delta != null ? (r.costMicroCents + delta).toString() : null;
    },
    failureReason: async (
      r: { status: string; failure: unknown; budgetTokens: number | null; budgetActions: number | null; appId?: string | null; triggerKind?: string | null; triggerId?: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      const f = r.failure as { code?: unknown; reason?: unknown } | null;
      // Only a CHANGED reason can carry a name; look it up only then (#2642).
      const changed = !!f && typeof f === 'object' && f.code === 'AUTOMATION_CHANGED' && f.reason !== 'MEMORY_UNREADABLE';
      return plainRunFailure(r, changed ? { automationLabel: await authorizedTriggerLabel(ctx, r) } : undefined);
    },
    /**
     * Spec 049 Phase 3b — the run's scope as the CALLER may read it: the mint
     * snapshot ∩ the caller's current access (a lens never grants), or null
     * when the run carries no named scope (its view is then `app`).
     */
    /**
     * Spec 049 Phase 6 — snapshot rows, with the Agent-in-App attendee's
     * current access. The viewer still controls host-memory identity redaction.
     */
    register: async (r: { registerSnapshot: unknown }, _: unknown, ctx: Context) => {
      const snap = parseRunRegisterSnapshot(r.registerSnapshot);
      if (!snap) return [];
      const view = await resolveRegister(ctx.db, { attendee: snap.attendee, actor: ctx, accessActor: 'ATTENDEE', rows: snapshotRowsAsEntries(snap) });
      return view ? toGqlRegisterRows(view) : [];
    },
    scope: async (r: { appId: string; scopeSnapshot: unknown }, _: unknown, ctx: Context) => {
      if (parseRunScopeSnapshot(r.scopeSnapshot) === null) return null;
      // Request-memoized on the snapshot itself: a run page repeats one
      // trigger's snapshot across its rows, and the projection is the caller's
      // access ∩ that snapshot — the same answer for every row that carries it
      // (Copilot on PR #1163). Keyed on the serialized snapshot, not the scope
      // id, because two snapshots of one scope can differ.
      const cache = (ctx.runScopeInfoCache ??= new Map());
      const key = `${r.appId}\0${JSON.stringify(r.scopeSnapshot)}`;
      let pending = cache.get(key);
      if (!pending) {
        pending = resolveRunScope(ctx, r).then((res) => scopeInfoOf(ctx, res));
        cache.set(key, pending);
      }
      return pending;
    },
    // #696 — the computed hrn:apprun:<root>:<app>:<run-id> URN. Null for the
    // rare multi-segment App URN the flat shape can't express (compose throws →
    // served as null, never crashes the run audit surface).
    urn: async (r: { id: string; appId: string }, _: unknown, ctx: Context) => {
      // Request-memoized app-urn loader — a run-list page usually shares one App
      // across many runs, so this avoids an N+1 (#696 review).
      const appUrn = await loadAppUrn(ctx, r.appId);
      if (!appUrn) return null;
      try {
        return composeAppRunUrn(appUrn, r.id);
      } catch {
        return null;
      }
    },
    // #831 — relation fields so a CROSS-APP audit list can render names instead
    // of raw cuids. Each is gated on its OWN entity, never on the outer
    // `appRuns` org-READER gate: a nested object hands the caller that type's
    // whole field-resolver surface, including App scalars that cannot
    // re-check (findings:broadening-read-gate-leaks-nested-objects, #552).
    //
    // Every one is nullable and denial is silent. Throwing would fail the whole
    // page over one unreadable relation, and the FK scalars (appId / agentId /
    // userId / entryNodeUrn) remain the durable audit record regardless.
    app: async (r: { appId: string }, _: unknown, ctx: Context) => {
      // Request-memoized: a run-list page usually shares one App across many
      // rows (the #696 reason AppRun.urn memoizes the urn lookup).
      const app = await loadApp(ctx, r.appId);
      if (!app || app.deletedAt) return null;
      // Same bar as a direct `app(ref:)` read: `requireOwnerOrOrgRole`, i.e.
      // org member for an ORG-owned App, and STRICTLY the owner for a
      // user-owned one — there is NO platform-admin bypass on the user-owned
      // shape (PR #853 review, Copilot; the owner-only test pins it). In the
      // common case the caller already cleared org-READER on the run's org and
      // this passes; it is the cross-org and user-owned shapes that need it.
      try {
        await requireAppRead(ctx, app);
      } catch {
        return null;
      }
      return app;
    },
    agent: async (r: { agentId?: string | null }, _: unknown, ctx: Context) => {
      if (!r.agentId) return null;
      // Reuse the shared agent-read predicate (#757) rather than a bespoke
      // check, so this can't drift from `agent(ref:)`. Both the predicate (it
      // queries org memberships) and the row lookup are request-memoized: a
      // 200-row page commonly repeats one agent, and without this the field
      // costs up to 400 queries (PR #853 review, Codex P2).
      return loadReadableAgent(ctx, r.agentId);
    },
    user: async (r: { userId?: string | null }, _: unknown, ctx: Context) => {
      if (!r.userId) return null;
      // #853 review (Codex P1 / Copilot): knowing `userId` does NOT authorize
      // the User record. `Query.user(ref:)` returns null unless the caller is
      // that user, a platform admin, or shares an org with them — and only
      // name/email/googleId/appleId have field resolvers, so `policy`,
      // `identityProvider`, `externalId`, `roles` and `maxReferrals` resolve by
      // default and WOULD be exposed. A run executed on behalf of an AppMember
      // or subscriber who is not a co-member is exactly that case.
      //
      // Gate on the same shared predicate (self / platform admin / shares an
      // org), so this cannot drift from `user(ref:)`. Denied ≡ null.
      if (!(await canSeeUserPersonalFields(ctx, r.userId))) return null;
      return ctx.db.user.findFirst({ where: { id: r.userId, deletedAt: null } });
    },
    entryNode: async (r: { entryNodeUrn?: string | null; entryNodeId?: string | null }, _: unknown, ctx: Context) => {
      // #2438: prefer the stable id — entryNodeUrn is the address at mint and
      // goes stale after a rename or move; the id keeps pointing at the node.
      // Legacy rows (null id) keep the URN path.
      if (r.entryNodeId) {
        const byId = await ctx.db.node.findFirst({ where: { id: r.entryNodeId, deletedAt: null } });
        return byId && await isMemoryReadableCached(ctx, byId.memoryId) ? byId : null;
      }
      if (!r.entryNodeUrn) return null;
      // Request-memoized: resolving a URN is a memory lookup PLUS a node
      // lookup, and runs of one App overwhelmingly share an entry node
      // (PR #853 review, Copilot).
      const node = await loadEntryNode(ctx, r.entryNodeUrn);
      if (!node) return null;
      // Node CONTENT gate — the same predicate node reads and the #781 edge
      // endpoints use.
      return (await isMemoryReadableCached(ctx, node.memoryId)) ? node : null;
    },
  },
  Memory: {
    ...coreTypeResolvers.Memory,
    /**
     * #5276 (cor:dmo:060:22, QKA = B): the memory's App links, for its owner and (shared classes) its organization's admins; null
     * for anyone else. Judged in `memoryAppLinksPage`; the App side's roster rule (#2089) decides a named row's attacher.
     */
    appLinksPage: (m: { id: string }, args: { limit?: number | null; offset?: number | null }, ctx: Context) =>
      memoryAppLinksPage(ctx, m.id, args, (app) => appRosterWithheld(ctx, app)),
    // A Memory read grants neither its user-owned nor its org-owned App.
    // Return null on App denial, matching the nullable relation contract.
    app: (g: { appId?: string | null }, _: unknown, ctx: Context) =>
      g.appId ? loadReadableNestedApp(ctx, g.appId) : null,
    // For system-class memories, find the agent that owns this memory.
    // Returns null for regular knowledge memories. We use a findFirst because
    // there's no FK from Memory → Agent — the relationship is expressed on
    // the Agent side via Agent.systemMemoryId.
    agent: async (g: { id: string; class?: string }, _: unknown, ctx: Context) => {
      if (g.class !== 'system') return null;
      const agent = await ctx.db.agent.findFirst({
        where: { systemMemoryId: g.id, deletedAt: null },
        include: AGENT_INCLUDE,
      });
      return readableNestedAgent(ctx, agent);
    },
  },
  App: {
    // #956: the owner's user id, behind this App's own read gate: its owner, a current member (the plain-member projection gains it,
    // QJJ = B) or the App's own key. An unreadable App answers null, whatever route returned the object.
    ownerUserId: async (a: { id: string; ownerUserId?: string | null; deletedAt?: Date | null }, _: unknown, ctx: Context) => {
      if (a.ownerUserId === null || a.deletedAt) return null;
      const own = ownIdIfCaller(ctx, a);
      if (own) return own;
      // #8700: the owner is part of a metadata record, admitted when `app(ref)` marked it (the read gate refuses it).
      if (isMetadataOnlyRecord(a)) return a.ownerUserId ?? null;
      const app = await loadReadableNestedApp(ctx, a.id);
      if (app) return app.ownerUserId ?? null;
      // The App's own key reads its App even where app(ref:) would not (as myApp, #5688): the id of its own App only
      // (`loadApp` is memoized per request, so this is not a second read).
      if (ctx.appId === a.id && !ctx.userId && !ctx.impersonation) {
        const viaKey = await loadApp(ctx, a.id);
        return viaKey && !viaKey.deletedAt ? viaKey.ownerUserId ?? null : null;
      }
      return null;
    },
    // #5688: check the same row-read boundary as app(ref:) for nested Apps too.
    canDelete: async (a: { id: string }, _: unknown, ctx: Context) => {
      try {
        const app = await ctx.db.app.findUnique({ where: { id: a.id } });
        // myApp exposes the current live App to its App principal even when app(ref:) does not.
        // #8700: a metadata record's App was admitted by `app(ref)`'s predicate on this same live row; its verdict is the delete
        // gate's own below.
        const opened = isMetadataOnlyRecord(a) ? !!app && (await platformAdminOpensAppMetadata(ctx, app))
          : !!app && ((await canReadApp(ctx, app)) || (ctx.appId === app.id && !app.deletedAt)) && !(await appMemberOnlyView(ctx, a));
        if (!app || !opened) return null;
        if (isReadOnlyImpersonation(ctx)) return false;
        try {
          await requireAppDeleteAccess(ctx, app);
          await previewAppDeleteAuthority(ctx, app);
          return true;
        } catch (error) {
          if (isAuthorizationDenial(error) || (error instanceof GraphQLError && error.extensions.code === 'APP_DELETED')) return false;
          throw error;
        }
      } catch (error) {
        if (error instanceof AppDeletePreviewCapacityError) return null;
        console.warn(`[App.canDelete] evaluation failed for ${a.id}:`, error);
        return null;
      }
    },
    /** #2171 (R211): the union reader every admission decides with. */
    availableMemberRoles: async (a: { id: string }, _: unknown, ctx: Context) =>
      (await appMemberOnlyView(ctx, a)) ? null : offeredRolesOf(await appInstallationsOf(ctx, a.id)).roles,
    ...memberWithheldAppColumns,
    /**
     * #4490 — would joinApp accept the caller? The decision is joinApp's own `resolveSelfJoinRole`, never a copy. The same
     * read gate as `Query.app` (`canReadApp`) runs here too, because a nested App hands whoever reaches it the whole field
     * surface (findings:broadening-read-gate-leaks-nested-objects): null, silently, for anyone who fails it, for a refused
     * principal (App key, impersonation, run) and for a request with no user. A member reads MEMBER with no role.
     */
    selfJoin: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (!ctx.userId || isRefusedPrincipal(ctx)) return null;
      // Re-read the App by id (batched per request, resolvers.appSelfJoinFacts.ts): a route that reaches App with a narrower select
      // leaves the lifecycle columns undefined, and reading `undefined` as "installed" would answer OPEN where joinApp refuses
      // (BLIND P2-2). The ownership columns the read gate needs come from the same fresh row, never from what the parent carries.
      const facts = await loadSelfJoinFacts(ctx, a.id);
      if (!facts || facts.app.deletedAt) return null;
      const app = facts.app;
      if (!(await canReadApp(ctx, app))) return null;
      // The shared gate decision (resolveSelfJoinRole) is joinApp's own; the rows around it are pinned one by one against the real
      // joinApp. TWO deliberate differences, each pinned: (1) joinApp checks the lifecycle first, then the idempotent re-join, but a
      // member is answered MEMBER before the lifecycle check (condition 4: a member learns nothing new, and MEMBER is only what they
      // know), so a member of an uninstalled App reads MEMBER where joinApp refuses it as uninstalled; (2) capacity is outside the
      // answer (condition 2: a state and a role, never maxMembers or a member count, and answering FULL would reveal that the count
      // reached the maximum), so a full App reads OPEN where joinApp refuses it with MaxMembersExceededError.
      if (facts.isMember) return { state: 'MEMBER', role: null };
      if (app.uninstalledAt || facts.closedToCaller) return { state: 'CLOSED', role: null };
      try { return { state: 'OPEN', role: await resolveSelfJoinRole(ctx.db, app.id) }; }
      catch (e) { if (e instanceof SelfJoinNotAllowedError) return { state: 'CLOSED', role: null }; throw e; } // any other failure is a real failure, never CLOSED
    },
    /** #2109 — whether the caller manages this App; the shared managesApp predicate as a read-time fact. */
    viewerManages: (a: { id: string }, _: unknown, ctx: Context) => loadViewerManages(ctx, a.id),
    /** #8697 — why the caller manages this App: the shared predicate's own sources, the caller's claims only. */
    viewerManageSources: (a: { id: string }, _: unknown, ctx: Context) => loadViewerManageSources(ctx, a.id),
    /** #5218 — what createMemoryInApp would still admit for the viewer; the door's own check, from the viewer's own rows. */
    viewerAppUserMemoryClasses: (a: { id: string }, _: unknown, ctx: Context) => creatableAppUserMemoryClasses(ctx, a.id),
    /**
     * Spec 049 Phase 4 — the App's default Channel, gated on its HOST MEMORY
     * like `App.sharedMemory`: `Query.app` admits an org member who is not an
     * App participant, and a nested object hands them that type's whole field
     * surface (`Channel.memory`) — findings:broadening-read-gate-leaks-nested-
     * objects (Copilot on PR #1165). Null when unreadable, silently.
     */
    defaultChannel: async (a: { id: string; defaultChannelId: string | null }, _: unknown, ctx: Context) => {
      if (!a.defaultChannelId) return null;
      if (await appMemberOnlyView(ctx, a)) return null; // #5636
      const row = await ctx.db.channel.findFirst({
        where: { id: a.defaultChannelId, deletedAt: null },
        // #1172: `Channel.chatRootUrn` reads the host memory's urn; hydrate it
        // here so a page of Apps does not pay a second query per row.
        include: { memory: { select: { urn: true } } },
      });
      if (!row) return null;
      const accessible = await getAccessibleMemoryIds(ctx);
      return accessible.includes(row.memoryId) ? row : null;
    },
    // 036-ai-service-config: registry-backed reads of the App's
    // 'default' config (legacy ai_* columns dropped).
    // #2089: `null` on aiProvider / aiModel / hasAiApiKey means WITHHELD from
    // this caller for a user-owned App it only reaches as an owner-role member
    // (only the owning user holds the AI configuration, cor:dmo:050:12).
    aiProvider: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (await appProjectionWithheld(ctx, a)) return null;
      return (await defaultAiConfigOf(a, 'appId', ctx))?.provider ?? null;
    },
    aiModel: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (await appProjectionWithheld(ctx, a)) return null;
      return (await defaultAiConfigOf(a, 'appId', ctx))?.model ?? null;
    },
    hasAiApiKey: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (await appProjectionWithheld(ctx, a)) return null;
      return !!(await defaultAiConfigOf(a, 'appId', ctx))?.apiKeyEncrypted;
    },
    // #2557: App participation does not authorize the owning Organization's
    // full field surface. Ignore eager rows and use the direct org read gate.
    organization: (a: { organizationId: string | null; organization?: unknown }, _: unknown, ctx: Context) =>
      a.organizationId ? loadReadableNestedOrganization(ctx, a.organizationId) : null,
    // Spec 021 US1: R2 canonical install URN combining App + Agent URNs.
    // 023-app-shape Phase 2b: read the primary installed Agent's URN via
    // the eager-loaded `appAgents` (preferred — APP_INCLUDE / ORG_INCLUDE
    // both surface it), with a fallback to `getPrimaryAgent`. Returns
    // null when no Agent is installed.
    installedAgentUrn: async (
      a: { id: string; urn: string; appAgents?: unknown; mainAgentId?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      if (await appRosterWithheld(ctx, a)) return null;
      // #2640: the URN names the primary Agent, so it answers as that Agent's own read does.
      const agentUrn = (await readablePrimaryAgent(ctx, a))?.urn;
      if (!agentUrn) return null;
      // #697 Stage 2 / D10: an installed agent stays AUTHOR-ROOTED forever, so
      // its v2 URN is just the agent's own author-rooted URN — the v1
      // `<installing-org>::<app>::<author-org>:<slug>` R2 install chain is
      // retired. Fail soft (nullable field): a malformed stored agent urn
      // warns + returns null rather than erroring the whole app read (#520).
      try {
        return emitInstalledAgentUrnV2(agentUrn);
      } catch (err) {
        console.warn(
          `[App.installedAgentUrn] failed to emit v2 agent urn from "${agentUrn}":`,
          err,
        );
        return null;
      }
    },
    // 023-app-shape Phase 2b: `App.agent` and `App.agents` are
    // soft-deprecated convenience fields. #8875 (#6382 W2): `App.agent`
    // returns the App's main Agent (`App.mainAgent`), null when it has none;
    // `App.agents` returns every installed Agent.
    //
    // Agent.memoryItems is non-null in the schema, so the resolved
    // value must include AGENT_INCLUDE — `appAgents` from APP_INCLUDE /
    // ORG_INCLUDE already does, and the fallback re-fetch via
    // `getPrimaryAgent({ include: AGENT_INCLUDE })` does too.
    // #2640: `agentId` names the PRIMARY install's Agent, so it answers as that Agent's own read does: null for an
    // Agent the caller cannot read (never the first READABLE install's id, never the raw id).
    agentId: async (
      a: { id: string; appAgents?: unknown; mainAgentId?: unknown },
      _: unknown,
      ctx: Context,
    ): Promise<string | null> => {
      if (await appRosterWithheld(ctx, a)) return null;
      return (await readablePrimaryAgent(ctx, a))?.id ?? null;
    },
    agent: async (
      a: { id: string; appAgents?: unknown; mainAgentId?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      if (await appRosterWithheld(ctx, a)) return null;
      return readablePrimaryAgent(ctx, a, true);
    },
    // #8875 (#6382 W2; plan 4.3, 4.4): the App's main Agent, withheld exactly when `agent` is (cor:acl:110:02): the same
    // roster gate and the same Agent read gate, one helper.
    mainAgent: async (
      a: { id: string; appAgents?: unknown; mainAgentId?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      if (await appRosterWithheld(ctx, a)) return null;
      return readablePrimaryAgent(ctx, a, true);
    },
    agents: async (
      a: { id: string; appAgents?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      if (await appRosterWithheld(ctx, a)) return null;
      const installs = await appInstallationsOf(ctx,a.id);
      const agents = await Promise.all(installs.map(row => agentWithItemsOf(ctx, row.agentId)));
      const rows = installs.map((row,index)=>({...row,agent:agents[index]!}));
      const visible = await Promise.all(rows.map((r) => readableNestedAgent(ctx, r.agent)));
      const wholeAppReadable = visible.every(agent=>agent!==null);
      return rows.map((row,index)=>({...row,agent:visible[index]}))
        .sort(servedInstallationOrder(wholeAppReadable))
        .map(row=>row.agent)
        .filter((ag): ag is NonNullable<typeof ag> => ag !== null);
    },
    // #3464 slice B: usable here, or why not. One null for every refusal (R1); see agentInstallationOf.
    agentInstallation: (a: { id: string }, { agentRef }: { agentRef: string }, ctx: Context) => agentInstallationOf(ctx, a, agentRef),
    /**
     * #5185: this App's memory links. Only entries whose memory the viewer reads in their OWN right (not through any App) are
     * listed; the rest are absent and not counted. `active` is the shared at-use judgement of `src/modules/platform/lib/appMemoryLinks.ts`.
     */
    attachedMemories: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (!(await loadReadableNestedApp(ctx, a.id))) return [];
      if (await appMemberOnlyView(ctx, a)) return null; // #5636: withheld, not an empty list
      // The attacher is a roster fact: withheld from a caller the member list is withheld from (#2089), as `members` does.
      const rosterWithheld = await appRosterWithheld(ctx, a);
      const links = await ctx.db.appMemoryLink.findMany({
        where: { appId: a.id, memory: { deletedAt: null } },
        orderBy: [{ createdAt: 'asc' }, { memoryId: 'asc' }, { attachedBy: 'asc' }],
        select: { memoryId: true, attachedBy: true, createdAt: true, attacher: { select: { handle: true } } },
      });
      if (links.length === 0) return [];
      // One own-right judgement per distinct memory for this viewer.
      const memoryIds = [...new Set(links.map((l) => l.memoryId))];
      const readableIds = new Set<string>();
      await Promise.all(memoryIds.map(async (id) => { if (await holdsContentReadIndependently(ctx, id)) readableIds.add(id); }));
      const visible = links.filter((l) => readableIds.has(l.memoryId));
      if (visible.length === 0) return [];
      const judged = await judgeAppLinks(ctx.db, a.id, { onlyMemoryIds: [...readableIds] });
      const active = new Map(judged.map((j) => [`${j.memoryId}:${j.attachedBy}`, j.active]));
      const memories = new Map((await ctx.db.memory.findMany({ where: { id: { in: [...readableIds] } } })).map((m) => [m.id, m]));
      return visible.flatMap((l) => {
        const memory = memories.get(l.memoryId);
        return memory ? [{
          memory,
          attachedById: rosterWithheld ? null : l.attachedBy,
          attachedByHandle: rosterWithheld ? null : (l.attacher.handle ?? null),
          createdAt: l.createdAt,
          active: active.get(`${l.memoryId}:${l.attachedBy}`) ?? false,
        }] : [];
      });
    },
    members: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (await appRosterWithheld(ctx, a)) return null;
      if (!(await loadReadableNestedApp(ctx, a.id))) return [];
      return ctx.db.appMember.findMany({
        where: { appId: a.id },
        orderBy: { createdAt: 'asc' },
      });
    },
    /**
     * #9342 (cor:api:120:04, S6 of #2213): the pages of the App's access lists. Each is the old field itself, called for this
     * parent at request time and cut into a page (`pageOfField`), so it gives that field's answer and nothing else: the same
     * rows, null where the field is withheld, an empty page with total 0 where it is empty. Where the field's order has ties
     * (members: createdAt), the rest of the row's key breaks them; the install lists are already in a total order.
     */
    membersPage: pageOfField('members', (): unknown => typeResolvers.App.members, createdAtThen('userId')),
    appAgentsPage: pageOfField('appAgents', (): unknown => typeResolvers.App.appAgents),
    agentsPage: pageOfField('agents', (): unknown => typeResolvers.App.agents),
    attachedMemoriesPage: pageOfField('attachedMemories', (): unknown => typeResolvers.App.attachedMemories),
    memberCount: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (await appRosterWithheld(ctx, a)) return null;
      await primeAppRow(ctx, a.id); // #6293: the gate below reads the row from the request memo
      if (!(await loadReadableNestedApp(ctx, a.id))) return 0;
      return appMemberCountOf(ctx, a.id);
    },
    /**
     * #965: the App's SHARED app-class memory — the App → memory hop that lets
     * clients default a team-memory argument (hadron-cli#399) instead of
     * scanning every readable memory for `Memory.appId`. Read-only: never
     * provisions (that stays with createApp/#951 and the chat/worklog
     * bootstraps).
     *
     * Resolution order, both deterministic (oldest wins):
     *   1. The memory holding the App's `worklog` root — the ledger home,
     *      located exactly like `locateWorklogRoot` (#947), so the answer
     *      matches where `recordTeamWork` will actually write. This branch
     *      also covers pre-#723 legacy shared rows the adoption sweep hasn't
     *      keyed yet.
     *   2. Else the oldest agent-keyed shared row (`sharedMemoryOfAgentId`
     *      set — the #951 install-provisioned pairing). The key filter is
     *      what excludes Worker working memories, which are ALSO app-class
     *      rows carrying this App's appId (provisionWorkerMemory) but are
     *      casting-scoped, never the team space.
     *
     * Gated by the RECORD-level memory read gate (`canReadMemoryRecord` — the
     * same predicate Query.memory runs), so a caller who may see the App but
     * not its memory gets null; denied and missing are indistinguishable.
     */
    sharedMemory: async (a: { id: string }, _: unknown, ctx: Context) => {
      if (await appMemberOnlyView(ctx, a)) return null; // #5636: the team space is not in the member projection
      const sharedId = await resolveAppSharedMemoryId(ctx.db, a.id, WORKLOG_LOC); // #9675: the one pick an ask by App shares
      if (!sharedId) return null;
      const memory = await ctx.db.memory.findUnique({ where: { id: sharedId } });
      if (!memory || memory.deletedAt) return null;
      return (await canReadMemoryRecord(ctx, memory)) ? memory : null;
    },
    keys: async (a: { id: string; keys?: unknown[] }, _: unknown, ctx: Context) => {
      // #1744: an App read grants no credential inventory. Check even an eager list.
      const app = await ctx.db.app.findFirst({ where: { id: a.id, deletedAt: null } });
      if (!app) throw authorizationDenied();
      // #3311: a nested field carries no instruction, so a worker session reaching it is headless and refused (S3b
      // admits an instructed worker through appKeys / appKeysPage only). Both the transport actor and a session row.
      // #4528: the same predicate gates resolveUrn's appkey arm.
      if (!(await isAppKeyInventoryReader(ctx, app))) throw authorizationDenied();
      if (a.keys) return a.keys;
      return ctx.db.appKey.findMany({
        where: { appId: a.id, revokedAt: null },
        orderBy: { createdAt: 'desc' },
      });
    },
    // 023-app-shape US1: AppAgent join rows for this App. Filters out
    // join rows whose Agent is soft-deleted, keeping App.appAgents
    // and App.agents in sync (App.agents already filters deletedAt;
    // App.appAgents.map(aa => aa.agent) should return the same set).
    //
    // The eager-loaded rows from APP_INCLUDE don't carry `aa.app`
    // (it would be redundant — the parent IS that App). Attach the
    // parent App onto each row so `AppAgent.app` resolves without an
    // N+1 DB lookup per row.
    appAgents: async (a: { id: string; appAgents?: unknown } & Record<string, unknown>, _: unknown, ctx: Context) => {
      if (await appRosterWithheld(ctx, a)) return null;
      const installs = await appInstallationsOf(ctx,a.id);
      const eager = readAllAgentRecordsFromEager(a) ?? [];
      const agents = new Map(eager.map(agent=>[(agent as {id:string}).id,agent] as const));
      const missing = installs.map(row=>row.agentId).filter(id=>!agents.has(id));
      if (missing.length) {
        for (const agent of await Promise.all(missing.map(id => agentWithItemsOf(ctx, id)))) {
          if (agent) agents.set(agent.id,agent);
        }
      }
      const wholeAppReadable = installs.every(row => agents.has(row.agentId)) &&
        (await Promise.all(installs.map(row => readableNestedAgent(ctx,agents.get(row.agentId) as NestedAgentRow)))).every(Boolean);
      // #3435: how each Agent is installed is answered only under the same whole-App read gate (cor:dmo:050:03); null on EVERY entry otherwise.
      const appCreatedAt=wholeAppReadable ? undefined : a.createdAt instanceof Date ? a.createdAt :
        (await ctx.db.app.findUniqueOrThrow({where:{id:a.id},select:{createdAt:true}})).createdAt;
      return installs.map(row=>({...row,app:a,agent:agents.get(row.agentId),
        exposedInstallMethod: wholeAppReadable ? row.installationKind : null,
        exposedImporter: wholeAppReadable && row.installationKind === 'DERIVED' && row.importerAgentId ? agents.get(row.importerAgentId) ?? null : null,
        _installationAppCreatedAt:appCreatedAt,
        _installationAuditRead:new WeakMap([[ctx,wholeAppReadable]])}))
        .sort(servedInstallationOrder(wholeAppReadable));
    },
    // 298: Canonicalize URN on read. Converts legacy single-colon hierarchy
    // to canonical spec-021 double-colon form for both legacy and migrated rows.
    urn: (a: { urn?: string | null }) => {
      if (!a.urn) throw new Error('App URN is required but not found (partial query?)');
      return safeCanonicalUrn('app', a.urn);
    },
    portalUrl: (a: { urn?: string | null }) => portalUrlOfEntity('app', a.urn),
  },
  // 023-app-shape US1: the App↔Agent N:M join.
  AppAgent: {
    // #3435: set only by App.appAgents, after the whole-App read gate; any other route to an AppAgent answers null.
    installMethod: (row: {exposedInstallMethod?: string | null}) => row.exposedInstallMethod ?? null,
    importer: (row: {exposedImporter?: unknown}) => row.exposedImporter ?? null,
    createdAt: async (row:InstallationAuditRow,_:unknown,ctx:Context) => {
      // A3.1 is scoped to the exact newly-created payload object and composite
      // row identity. It grants nothing to a later list/read by the same caller.
      if (isNewInstallPayload(row,ctx)) return row.createdAt;
      const decision=row._installationAuditRead?.get(ctx);
      const readable=decision !== undefined ? decision : await wholeAppInstallationReadable(ctx,row.appId);
      if (readable) return row.createdAt;
      if (row._installationAppCreatedAt) return row._installationAppCreatedAt;
      const app=await ctx.db.app.findUniqueOrThrow({where:{id:row.appId},select:{createdAt:true}});
      return app.createdAt;
    },
    createdBy: installationAuditField('createdBy'),
    updatedBy: installationAuditField('updatedBy'),
    updatedAt: installationAuditField('updatedAt'),
    app: (aa: { appId: string }, _: unknown, ctx: Context) =>
      loadReadableNestedApp(ctx, aa.appId),
    agent: async (aa: { agentId: string; agent?: unknown }, _: unknown, ctx: Context) => {
      const agent = aa.agent !== undefined
        ? aa.agent as (NestedAgentRow & Record<string, unknown>) | null
        : await ctx.db.agent.findUnique({ where: { id: aa.agentId }, include: AGENT_INCLUDE });
      return readableNestedAgent(ctx, agent);
    },
  },
  AgentSubscription: {
    isActive: (s: { activatedAt?: Date | null; revokedAt?: Date | null; expiresAt?: Date | null }) =>
      isLifecycleActive({
        activatedAt: s.activatedAt ?? null,
        revokedAt: s.revokedAt ?? null,
        expiresAt: s.expiresAt ?? null,
      }),
    user: async (s: { userId: string; user?: unknown }, _: unknown, ctx: Context) =>
      s.user ?? ctx.db.user.findUnique({ where: { id: s.userId } }),
    agent: async (s: { agentId: string; agent?: unknown }, _: unknown, ctx: Context) => {
      const agent = s.agent !== undefined
        ? s.agent as (NestedAgentRow & Record<string, unknown>) | null
        : await ctx.db.agent.findUnique({ where: { id: s.agentId } });
      return readableNestedAgent(ctx, agent);
    },
  },
  // 008-agent-installation: User↔App membership join.
  AppMember: {
    // The user's own AppMember row may be readable without org membership.
    // It does not grant the App object or its ungated keys/members fields.
    app: (s: { appId: string }, _: unknown, ctx: Context) =>
      loadReadableNestedApp(ctx, s.appId),
    user: async (s: { userId: string; user?: unknown }, _: unknown, ctx: Context) =>
      s.user ?? ctx.db.user.findUnique({ where: { id: s.userId } }),
    // 023-app-shape US2 / FR-011: derived from the absence of an
    // OrgMember row in the App's owning Organization. No `appOnly`
    // column on AppMember.
    //
    // The parent is ALREADY an AppMember row by GraphQL contract, so
    // the resolver bypasses the wrapper helper's AppMember-existence
    // check (which would be wasted work — pure N+1 on list fields
    // like Organization.appMembers). The wrapper's contract still
    // matters for auth-side callers that may not have a parent row.
    isOrgExternal: async (
      s: { appId: string; userId: string; app?: { organizationId?: string } | null },
      _: unknown,
      ctx: Context,
    ) => {
      // Prefer the eager-loaded organizationId from APP_INCLUDE; fall
      // back to a re-fetch otherwise.
      const organizationId =
        s.app?.organizationId ??
        (
          await ctx.db.app.findUnique({
            where: { id: s.appId },
            select: { organizationId: true },
          })
        )?.organizationId;
      // spec 047: a user-owned App has no owning org, so an AppMember is
      // vacuously org-external (NOT an OrgMember of a nonexistent org). Kept in
      // sync with isOrgExternalAppMember (src/lib/auth/isOrgExternalAppMember.ts).
      if (!organizationId) return true;
      const orgMember = await ctx.db.orgMember.findFirst({
        where: { userId: s.userId, organizationId, deletedAt: null },
        select: { userId: true },
      });
      return orgMember === null;
    },
  },
  // 008-agent-installation: Agent dependency edge.
  AgentMemoryItem: {
    // #10018 (cor:dmo:050:09): the caller's own right to change this item, by the gate `updateAgentMemoryRole` checks. The item is
    // reached only where Agent.memoryItems shows it, so this adds no reach of its own; it answers false, never null.
    viewerMayChange: async (i: { agentId: string; memoryId: string; memory?: unknown }, _: unknown, ctx: Context) => {
      const agent = await agentRowOf(ctx, i.agentId);
      if (!agent || agent.deletedAt) return false;
      const memory = (i.memory as Parameters<typeof viewerMayChangeAgentMemoryItem>[2] | undefined)
        ?? await ctx.db.memory.findUnique({ where: { id: i.memoryId } });
      return memory ? viewerMayChangeAgentMemoryItem(ctx, agent, memory) : false;
    },
  },
  AgentImport: {
    parentAgent: async (s: { parentAgentId: string }, _: unknown, ctx: Context) =>
      readableNestedAgent(ctx, await agentRowOf(ctx, s.parentAgentId)),
    importedAgent: async (s: { importedAgentId: string }, _: unknown, ctx: Context) =>
      readableNestedAgent(ctx, await agentRowOf(ctx, s.importedAgentId)),
  },
  // 008-agent-installation: Org↔Agent license — sibling to AgentSubscription.
  AgentOrgGrant: {
    isActive: (s: { activatedAt?: Date | null; revokedAt?: Date | null; expiresAt?: Date | null }) =>
      isLifecycleActive({
        activatedAt: s.activatedAt ?? null,
        revokedAt: s.revokedAt ?? null,
        expiresAt: s.expiresAt ?? null,
      }),
    // Reading the vendor's grant does not authorize the customer org object.
    organization: (s: { orgId: string }, _: unknown, ctx: Context) =>
      loadReadableNestedOrganization(ctx, s.orgId),
    agent: async (s: { agentId: string }, _: unknown, ctx: Context) =>
      readableNestedAgent(ctx, await ctx.db.agent.findUnique({ where: { id: s.agentId } })),
  },
  // 008-agent-installation: Agent declarative knobs are stored as JSON on
  // the row; the type resolvers pluck the known keys for ergonomic client
  // access. Both come back from `Agent.findUnique` already shaped — these
  // resolvers exist so GraphQL knows InstallationPolicy
  // is a passthrough type, not auto-resolved scalars.
  InstallationPolicy: {
    maxMembers: (p: { maxMembers: number | 'unlimited' }) => String(p.maxMembers),
    memberRoles: (p: { memberRoles: string[] }) => p.memberRoles,
  },
  // AppKey / UserApiKey have no entry: every field they exposed a resolver for
  // was a timestamp, and since #205 those serialize through the DateTime
  // scalar. On UserApiKey, `userId` remains intentionally NOT exposed in the
  // GraphQL type (025-oauth-for-mcp, PR-137 delta D1).
  User: {
    // auth's own fields of User come from its manifest; the field that points to platform's Apps stays here.
    ...authTypes.User,
    // 008-agent-installation: User↔App memberships. Resolves to a non-empty
    // list only when the queried User is the authenticated user (mirrors
    // 005's User.agentSubscriptions resolver-side gate).
    appMemberships: async (u: { id: string }, _: unknown, ctx: Context) => {
      // #876 class sweep: self-only by identity, and the rows carry no org
      // filter — under impersonation `me { appMemberships }` enumerated the
      // target's App memberships in EVERY org (cross-org disclosure).
      if (ctx.userId !== u.id || ctx.impersonation) return [];
      return ctx.db.appMember.findMany({
        where: { userId: u.id },
        orderBy: { createdAt: 'asc' },
      });
    },
  },
  Session: {
    /** #10032: whether `family` is one the platform knows (the classifier's own table); false when the session has none. Advisory, never authorization. */
    familyKnown: (s: { family?: string | null }) => isKnownFamily(s.family),
    /** #10032: a note naming the known families, only for a session whose family is unknown; null otherwise. A constant text, no session's value. */
    familyNote: (s: { family?: string | null }) => familyNote(s.family),
    /** #1880 (S1): the credential the bind that produced THIS answer issued, or null; never read from the database. */
    credential: (s: object) => issuedCredentialOf(s),
    // amalit-server#8996: whether the credential on this answer is accepted (the switch on); false where there is none.
    credentialAccepted: (s: object) => issuedCredentialOf(s) !== null && workerSessionCredentialEnabled(),
    supersededBySessionId: readableSupersedingSessionId,
    /** #2047: a bind's record, self-authorized (worker internals). */
    servedPrompts: servedPromptOwnerFields.sessionServedPrompts,
    /** #1156 / cor:dmo:070:05: no new read gate; the parent Session is authorized. */
    endReason: sessionEndReason,
    /**
     * #1645: nested events inherit current session and memory read boundaries. #3694 / ruling 0249: another
     * principal's events are volume only, the caller's own session stays whole (projectSessionEventsFor).
     */
    events: async (s: { id: string }, _: unknown, ctx: Context) => {
      const scope = await sessionEventsScope(ctx, s.id);
      if (!scope) return [];
      const rows = await ctx.db.usageEvent.findMany({ where: scope.where, orderBy: { createdAt: 'desc' }, take: 50 });
      return projectSessionEventsFor(ctx, scope.session, rows);
    },
    /**
     * #9342 (cor:api:120:04): every event `events` would read, a page at a time: the same session gate, the same row filter
     * (`sessionEventsScope`, one function for both) and the same projection, newest first then by id (a total order; the first
     * 50 are `events`' rows), and `total` the count of that filter. One `count` and one row read per session.
     */
    eventsPage: async (s: { id: string }, args: { limit?: number | null; offset?: number | null }, ctx: Context) => {
      const { take, skip } = pageArgs(args ?? {});
      const scope = await sessionEventsScope(ctx, s.id);
      if (!scope) return pageEnvelope([], 0, 0);
      const [total, rows] = await Promise.all([
        ctx.db.usageEvent.count({ where: scope.where }),
        take === 0 ? Promise.resolve([]) : ctx.db.usageEvent.findMany({ where: scope.where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
      ]);
      return pageEnvelope(projectSessionEventsFor(ctx, scope.session, rows), total, skip);
    },
    outcomeMeta: (session: { outcomeMeta: unknown }) => deserializeJson(session.outcomeMeta),
    /**
     * hadron-cli#791: the exact per-session form of the shared liveness
     * predicate (`isSessionLive`, cor:agt:020:11), so a client can tell a
     * LIVE binding from a lapsed one without re-deriving the rule. No new
     * read surface: it resolves only on a Session the caller already read,
     * from columns that are readable on it. The last-event lookup is batched
     * per request, so a session list costs one grouped query, not one per row.
     */
    isLive: async (s: SessionLivenessParent, _: unknown, ctx: Context) => {
      const snapshot = await sessionSnapshot(ctx, s);
      if (!snapshot || snapshot.row.endedAt || snapshot.row.deletedAt) return false;
      return isSessionLive(snapshot.row, snapshot.lastEventAt, snapshot.now);
    },
    /** Same deadline/output as before; shared snapshot and clock with state. */
    lapsesAt: async (s: SessionLivenessParent, _: unknown, ctx: Context) => {
      const snapshot = await sessionSnapshot(ctx, s);
      if (!snapshot || snapshot.row.endedAt || snapshot.row.deletedAt) return null;
      return sessionLapsesAt(snapshot.row, snapshot.lastEventAt);
    },
    state: async (s: SessionLivenessParent, _: unknown, ctx: Context) => {
      const snapshot = await sessionSnapshot(ctx, s);
      if (!snapshot) return 'ENDED';
      return sessionState(snapshot.row, snapshot.lastEventAt, await sessionDormancyDays(ctx, snapshot.row.appId), snapshot.now);
    },
    /**
     * #980: the bound Worker, nested — prefers the eager row SESSION_INCLUDE
     * loads (the one-query list path; no DataLoader in this repo) and falls
     * back to a point read for partially-selected parents. Deliberately NO
     * retirement filter: a session's worker may since have retired, and the
     * row must still attribute (retirement ends the casting, not the
     * history). Worker.app / Worker.agent self-guard behind their own read
     * gates (#552), so nothing nested here outruns the session gate.
     */
    worker: async (
      s: { workerId?: string | null; worker?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      if (!s.workerId) return null;
      if (s.worker !== undefined) return s.worker;
      return ctx.db.worker.findUnique({ where: { id: s.workerId } });
    },
  },
  Organization: {
    // auth's own fields of Organization come from its manifest, core's two from core (closed by default there); the fields that
    // point to the modules above stay here, closed by default for an organization closed to the caller (cor:acl:110:02 S3).
    ...authTypes.Organization,
    ...coreTypeResolvers.Organization,
    ...closedByDefault({
      /**
       * The direct query's audience and rows (`listOrgExchangeConnections`). Its
       * FORBIDDEN becomes `[]` here, indistinguishable from an org with none, so an
       * admitted parent keeps its other fields; any other error propagates. Ignores
       * any eager row (hadron-internal#18).
       */
      exchangeConnections: async (org: { id: string }, _: unknown, ctx: Context) => {
        try {
          return await listOrgExchangeConnections(ctx, org.id);
        } catch (error) {
          if (error instanceof GraphQLError && error.extensions?.code === 'FORBIDDEN') return [];
          throw error;
        }
      },
      apps: async (org: { id: string; apps?: unknown[] }, _: unknown, ctx: Context) => {
        // An Organization may be nested under a readable Memory even when its
        // Apps are not. Scope each returned App to its own read audience.
        const apps = org.apps ?? await orgAppsOf(ctx, org.id);
        return filterReadableAppRows(ctx, apps as Array<{
          id: string;
          organizationId: string | null;
          ownerUserId: string | null;
          deletedAt: Date | null;
        }>);
      },
      // #6293: the organizations raised in one tick share one query (`orgAgentsOf`); each gets the rows it got.
      agents: (org: { id: string }, _: unknown, ctx: Context) => orgAgentsOf(ctx, org.id),
      // 008-agent-installation: list grants for this Org. Resolvable only to
      // ADMIN/OWNER of the org. Non-admins get an empty list (silent rather
      // than erroring — same shape as User.appMemberships).
      agentOrgGrants: async (org: { id: string }, _: unknown, ctx: Context) => {
        // A headless run acts for its App, never as the admin it runs on behalf of (Xan's disposition on #2188), even with a platform role.
        if (isRunPrincipal(ctx)) return [];
        // An org-scoped client (app key / OAuth client) stays pinned to its own
        // org; a user token carries no organizationId, so the role gate decides.
        if (ctx.organizationId && ctx.organizationId !== org.id && !isPlatformAdmin(ctx)) return [];
        // A worker-bound session acts for its Worker, never as the org admin whose token it rides (as stopSignal's personEntry).
        if (currentActor().workerId || currentActorAmbiguity()) return [];
        try {
          await requireOrgRole(ctx, org.id, 'ADMIN');
        } catch (e) {
          if (e instanceof Error && e.message === 'Forbidden') return [];
          throw e;
        }
        return ctx.db.agentOrgGrant.findMany({
          where: { orgId: org.id },
          orderBy: { createdAt: 'asc' },
        });
      },
    }),
    /**
     * #9342 (cor:api:120:04): pages of the lists above, each the old field itself (closed by default with it: a closed
     * organization's field is empty, so its page is empty with total 0), with the rest of the row's key breaking a tie.
     */
    agentsPage: pageOfField('agents', (): unknown => typeResolvers.Organization.agents, sameValueThen('name', 'id')),
    appsPage: pageOfField('apps', (): unknown => typeResolvers.Organization.apps, sameValueThen('name', 'id')),
    agentOrgGrantsPage: pageOfField('agentOrgGrants', (): unknown => typeResolvers.Organization.agentOrgGrants, createdAtThen('agentId')),
  },
  // ExchangeConnection / SlackConnection have no entry: their only resolvers
  // were timestamp serializers, now handled by the DateTime scalar (#205).
  Agent: {
    // #956: the owner's user id, behind this Agent's own read gate. createAgent and updateAgent keep a person-owned Agent PERSONAL
    // (resolvers.mutation.agent.ts, not a database constraint), so today only its owner and a platform ADMIN pass that gate.
    ownerUserId: async (a: Partial<NestedAgentRow> & { id: string }, _: unknown, ctx: Context) => {
      if (a.ownerUserId === null || a.deletedAt) return null;
      const own = ownIdIfCaller(ctx, a);
      if (own) return own;
      // A parent that lacks any column the gate reads is re-read, never taken as organization-owned.
      const row = a.deletedAt !== undefined && a.visibility !== undefined && a.organizationId !== undefined && a.ownerUserId !== undefined
        ? a as NestedAgentRow
        : await ctx.db.agent.findUnique({ where: { id: a.id }, select: { id: true, deletedAt: true, visibility: true, organizationId: true, ownerUserId: true } });
      return (await readableNestedAgent(ctx, row))?.ownerUserId ?? null;
    },
    // #6113: stored in hundredths, read as the decimal.
    waitingTaskWeight: (a: { waitingTaskWeightHundredths?: number }) => (a.waitingTaskWeightHundredths ?? 100) / 100,
    // #6114: the weight expression is shown only to whoever manages the Agent (updateAgent's own gate); null to every
    // other reader of the Agent, a PUBLIC Agent's included. A parent missing a column the gate reads is re-read.
    weightExpression: async (a: { id: string; organizationId?: string | null; ownerUserId?: string | null; weightExpression?: string | null }, _: unknown, ctx: Context) => {
      const row = a.organizationId !== undefined && a.ownerUserId !== undefined && a.weightExpression !== undefined
        ? { organizationId: a.organizationId, ownerUserId: a.ownerUserId, weightExpression: a.weightExpression }
        : await ctx.db.agent.findUnique({ where: { id: a.id }, select: { organizationId: true, ownerUserId: true, weightExpression: true } });
      if (!row?.weightExpression) return null;
      return (await passesAgentManageGate(ctx, row)) ? row.weightExpression : null;
    },
    // 036-ai-service-config: registry-backed reads of the Agent's
    // 'default' config (legacy ai_* columns dropped). Never return the
    // encrypted key itself. Identity fields remain public; the preview follows
    // the selected source's credential-management gate, not Agent readability.
    aiProvider: async (a: { id: string }, _: unknown, ctx: Context) => {
      primeAgentAiConfig(ctx, a);
      return (await defaultAiConfigOf(a, 'agentId', ctx))?.provider ?? null;
    },
    aiModel: async (a: { id: string }, _: unknown, ctx: Context) => {
      primeAgentAiConfig(ctx, a);
      return (await defaultAiConfigOf(a, 'agentId', ctx))?.model ?? null;
    },
    hasAiApiKey: async (a: { id: string }, _: unknown, ctx: Context) => {
      primeAgentAiConfig(ctx, a);
      return !!(await defaultAiConfigOf(a, 'agentId', ctx))?.apiKeyEncrypted;
    },
    aiApiKeyPreview: async (a: { id: string }, _: unknown, ctx: Context) => {
      primeAgentAiConfig(ctx, a);
      const config = await defaultAiConfigOf(a, 'agentId', ctx);
      if (!config) return null;
      const source = await ctx.db.agent.findFirst({
        where: { id: config.agentId!, deletedAt: null },
        select: { organizationId: true, ownerUserId: true },
      });
      if (!source) return null;
      try {
        // Personal credentials stay owner-only even when platform management
        // can read the Agent. Only an ordinary denial becomes a masked value.
        await requireOwnerOrOrgRole(ctx, source, 'ADMIN');
      } catch (error) {
        if (!(error instanceof GraphQLError) || error.extensions.code !== 'FORBIDDEN') throw error;
        return null;
      }
      return config.apiKeyPreview ?? null;
    },
    // 008-agent-installation: declarative knobs come back from Prisma as
    // JSON columns. Pass through with sensible defaults (the column has a
    // schema-level DEFAULT, so this is belt-and-braces against partial
    // selects that omit the column).
    installationPolicy: (a: { installationPolicy?: unknown }) =>
      (a.installationPolicy as { maxMembers: number | 'unlimited'; memberRoles: string[] } | undefined) ??
      { maxMembers: 'unlimited', memberRoles: ['owner'] },
    // #759 — the #740 PUBLIC-congruence invariant deliberately EXCLUDES
    // personal/private and app-scoped memories from the covered set, so
    // `assertLinkAllowedForPublicAgent` lets a PUBLIC agent link a NON-public
    // memory of those classes. `agent(ref:)` / `publicAgents` then handed
    // `memoryItems[].memory` to anonymous callers, and the Memory type gates
    // only userId/shares/members — the scalars (name, shortDescription,
    // description, data) passed straight through. The congruence code's claim
    // that excluded memories are "never publicly readable (effectiveAccess
    // blocks public read)" holds for node CONTENT, not for these object
    // scalars.
    //
    // Filter to the memories this caller may actually read, through the shared
    // RECORD-level gate (`canReadMemoryRecord`, extracted from Query.memory)
    // rather than a bespoke predicate that would drift from it.
    //
    // Record-level, NOT `isMemoryReadableCached`: the question here is "may the
    // caller open this memory's scalars", which is exactly what Query.memory
    // answers. The node-content gate is deliberately narrower — it excludes
    // app-scoped rows (`getOrgReadableMemoryIds` sets `appId: null`) that an org
    // member CAN open directly — so using it silently dropped legitimately
    // readable app-scoped memories from `organization`/`app -> agents ->
    // memoryItems` (PR #846 review: Codex P1 / Copilot).
    //
    // Only an org-owned PUBLIC non-App memory short-circuits. A spec-047
    // user-owned memory remains strict-owner even with visibility PUBLIC; the
    // owner axis must reach canReadMemoryRecord (#1357 review).
    memoryItems: async (
      a: { id: string; memoryItems?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      type Mem = {
        id: string;
        class: string;
        visibility: string | null;
        appId: string | null;
        // #1104 — all of these are `canReadMemoryRecord`'s contract, and it
        // reads every one of them (see its header for what each `undefined`
        // does; three of the six change the answer OPEN). Both load paths below
        // use `include: { memory: true }`, so they are present at runtime and
        // this is a declaration catching up with reality rather than a fix —
        // the value is that a future narrowing `select` here now fails to
        // compile rather than quietly re-answering an authorization question.
        userId: string | null;
        ownerUserId: string | null;
        organizationId: string | null;
        userMemoryOfAgentId: string | null;
        createdBy: string | null;
      };
      type Item = { memoryId: string; role: string | null; memory?: Mem | null };
      const eager = a.memoryItems as Item[] | undefined;
      // Fall back to a query when the field wasn't eager-loaded AT ALL, and
      // also when it was loaded WITHOUT its `memory` relation — otherwise every
      // item would look unreadable and the list would silently empty out
      // (PR #846 review, Copilot).
      const needsFetch = !eager || eager.some((i) => i.memory === undefined);
      const items = needsFetch
        ? ((await ctx.db.agentMemoryItem.findMany({
            where: { agentId: a.id, deletedAt: null, memory: AGENT_LINK_MEMORY_LIVE }, // #8736: and not of a deleted organization
            include: { memory: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // #6666: the order AGENT_INCLUDE gives
          })) as Item[])
        : eager;
      // #8736 (cor:api:140:03): a link whose memory is soft-deleted, or belongs to a soft-deleted organization, names nothing to
      // anyone: both loads leave it out in their `where` (`AGENT_LINK_MEMORY_LIVE`), before the PUBLIC fast path below could
      // admit a PUBLIC memory of a deleted organization. The delete doors now remove such links; rows written before that
      // dangle until the backfill runs.
      const kept: Item[] = [];
      for (const item of items) {
        // A malformed persisted role grants no audience, even when the linked
        // Memory itself is PUBLIC. The public fast path must honor the same
        // link semantics as the App access fold.
        if (!isGrantedAgentMemoryRole(item.role)) continue;
        const mem = item.memory;
        if (!mem) continue;
        // Legacy per-user holding rows can carry PUBLIC visibility while
        // ownerUserId is null. Their audience is the creating user alone.
        if (mem.userMemoryOfAgentId != null) {
          if (!ctx.impersonation && ctx.userId != null && ctx.userId === mem.createdBy) kept.push(item);
          continue;
        }
        // Readable by anyone only for the genuine public audience. #653 keeps
        // App-scoped rows internal; spec-047 keeps user-owned rows strict-owner
        // even if their visibility column says PUBLIC.
        if (mem.visibility === 'PUBLIC' && mem.appId == null && mem.ownerUserId == null && mem.userMemoryOfAgentId == null) {
          kept.push(item);
          continue;
        }
        if (await canReadMemoryRecord(ctx, mem)) kept.push(item);
      }
      return kept;
    },
    imports: (a: { id: string }, _: unknown, ctx: Context) => agentImportsOf(ctx, a.id),
    // #757 — `importedBy` surfaces the agents that import THIS one, i.e. OTHER
    // tenants' parent agents. On a PUBLIC agent (readable by anyone,
    // including anonymous) that handed out foreign orgs' private parent-agent
    // definitions — description, linked-memory metadata — the
    // exact #552 class. `publishAgentImport` puts no visibility constraint on
    // the parent, so this is the intended marketplace flow, not a rare shape.
    //
    // The row list retains the established App-key installed-parent audience
    // (an adoption signal, not an Agent definition grant). Its parentAgent
    // object resolver now applies Query.agent's own read gate, so a visible
    // import row cannot reveal an unreadable parent's definition.
    importedBy: async (a: { id: string }, _: unknown, ctx: Context) => {
      const parentAgent = await callerReadableAgentFilter(ctx);
      return ctx.db.agentImport.findMany({
        where: { importedAgentId: a.id, parentAgent },
        orderBy: { position: 'asc' },
      });
    },
    // #551 — the Agent's OWN definition (systemMemoryId /
    // memoryItems / imports, above) is public on a PUBLIC agent: reaching the
    // Agent object means the object-level read gate already admitted the
    // caller (PUBLIC → anyone; non-public → members), and the agent's own
    // content is what a marketplace listing publishes. (`importedBy` is NOT in
    // that set — see #757 above; it returns other tenants' agents.)
    //
    // The "who USES this agent" fields below are different: they surface OTHER
    // tenants' data, so they are NOT public. `apps` / `appAgents` return full
    // `App` objects, including scalars such as description. Returning a
    // foreign App here leaks data even though keys and members re-check.
    // Scope them to
    // Apps in orgs the CALLER belongs to, then apply each App's own read
    // gate. Platform ADMIN/OWNER can read org-owned Apps but not another
    // user's user-owned App (spec 047 strict ownership).
    apps: async (a: { id: string }, _: unknown, ctx: Context) => {
      const where: Record<string, unknown> = {
        ...appInstallationWhere(a.id),
        deletedAt: null,
      };
      let prefilterOrgIds: string[] | undefined; // #5965: handed to the row filter, which would read the same set again
      if (!(ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER'))) {
        const orgIds = ctx.userId
          ? await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache)
          : [];
        prefilterOrgIds = orgIds;
        // #2089, hadron-internal#103: the user-owned Apps the caller manages as a
        // current OWNER-ROLE member join the org-scoped prefilter in the SQL itself
        // (never every user's personal Apps, never a plain member's: the install
        // fact is withheld from them, cor:dmo:050:02); the row checks decide.
        const memberArm = ctx.userId && !ctx.impersonation ? userOwnedAppOwnerMemberWhere(ctx.userId) : null;
        // #5761 (cor:dmo:050:12): an owner-role member of an organization's App who is a live member of it (hadron-internal#125).
        const orgMemberArm = ctx.userId && !ctx.impersonation ? orgAppOwnerMemberWhere(ctx.userId) : null;
        // hadron-internal#106 (cor:dmo:050:12, "its owner"): the owning user's right comes from owning the App, not from a member
        // row, so the prefilter keys on `ownerUserId` too (the row check already admits it). Never under impersonation.
        const ownerArm = ctx.userId && !ctx.impersonation ? { ownerUserId: ctx.userId } : null;
        if (orgIds.length === 0 && !memberArm) return [];
        where.OR = [
          ...(orgIds.length > 0 ? [{ organizationId: { in: orgIds } }] : []),
          ...(ownerArm ? [ownerArm] : []),
          ...(memberArm ? [memberArm] : []),
          ...(orgMemberArm ? [orgMemberArm] : []),
        ];
      }
      const apps = await ctx.db.app.findMany({ where, orderBy: { createdAt: 'asc' } });
      return keepInstallListAudience(ctx, await filterReadableAppRows(ctx, apps, prefilterOrgIds));
    },
    // Adoption count — the agent's owning-TENANT view only (a bare number, but
    // still "who uses this"); everyone else gets 0. The owning tenant of an
    // org agent is its org's members; of a user-owned agent (spec 047), its
    // owner (#1693: they saw 0 for their own agent installed in their own
    // Apps). Not under impersonation, and not a platform admin for an org-less
    // agent (#1692: nothing org-derived to show).
    appCount: async (a: { id: string; organizationId: string | null; ownerUserId?: string | null }, _: unknown, ctx: Context) => {
      const owningTenant = a.organizationId === null
        ? !ctx.impersonation && !!ctx.userId && a.ownerUserId === ctx.userId
        : await isOrgMemberOrAdmin(ctx, a.organizationId);
      if (!owningTenant) return 0;
      return appCountOf(ctx, a.id);
    },
    // 023-app-shape US1: the AppAgent join rows where this Agent is installed.
    // Same caller-org scope as `apps` (each join row eager-loads its `app`).
    appAgents: async (a: { id: string }, _: unknown, ctx: Context) => {
      const appWhere: Record<string, unknown> = { deletedAt: null };
      let prefilterOrgIds: string[] | undefined; // #5965: see Agent.apps
      if (!(ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER'))) {
        const orgIds = ctx.userId
          ? await getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache)
          : [];
        prefilterOrgIds = orgIds;
        // #2089, hadron-internal#103: see Agent.apps — the owner-role-member arm only.
        const memberArm = ctx.userId && !ctx.impersonation ? userOwnedAppOwnerMemberWhere(ctx.userId) : null;
        const orgMemberArm = ctx.userId && !ctx.impersonation ? orgAppOwnerMemberWhere(ctx.userId) : null; // #5761: see Agent.apps
        const ownerArm = ctx.userId && !ctx.impersonation ? { ownerUserId: ctx.userId } : null; // hadron-internal#106: see Agent.apps
        if (orgIds.length === 0 && !memberArm) return [];
        appWhere.OR = [
          ...(orgIds.length > 0 ? [{ organizationId: { in: orgIds } }] : []),
          ...(ownerArm ? [ownerArm] : []),
          ...(memberArm ? [memberArm] : []),
          ...(orgMemberArm ? [orgMemberArm] : []),
        ];
      }
      const apps = await ctx.db.app.findMany({where:{...appWhere,...appInstallationWhere(a.id)},orderBy:{createdAt:'asc'}});
      const installs = await listAppInstallations(ctx.db,apps.map(app=>app.id),a.id);
      const byId = new Map(apps.map(app=>[app.id,app]));
      const rows = installs.map(({agent:_agent,...row})=>({...row,app:byId.get(row.appId)!}));
      const readableApps = await keepInstallListAudience(ctx, await filterReadableAppRows(ctx, rows.map((row) => row.app), prefilterOrgIds));
      const readableIds = new Set(readableApps.map((app) => app.id));
      return rows.filter((row) => readableIds.has(row.appId));
    },
    // The agent's customer list (which orgs were granted it) — owning-org view
    // only; non-members get [].
    orgGrants: async (a: { id: string; organizationId: string | null }, _: unknown, ctx: Context) => {
      if (a.organizationId === null || !(await isOrgMemberOrAdmin(ctx, a.organizationId))) return [];
      return ctx.db.agentOrgGrant.findMany({
        where: { agentId: a.id },
        orderBy: { createdAt: 'asc' },
      });
    },
    /**
     * #9342 (cor:api:120:04): pages of the Agent's lists, each the old field itself called for this parent (`pageOfField`), so
     * the same rows for the same caller and a total only of those rows; the rest of the row's key breaks a tie in its order.
     */
    memoryItemsPage: pageOfField('memoryItems', (): unknown => typeResolvers.Agent.memoryItems),
    importsPage: pageOfField('imports', (): unknown => typeResolvers.Agent.imports),
    importedByPage: pageOfField('importedBy', (): unknown => typeResolvers.Agent.importedBy, sameValueThen('position', 'parentAgentId')),
    appAgentsPage: pageOfField('appAgents', (): unknown => typeResolvers.Agent.appAgents, createdAtThen('appId')),
    orgGrantsPage: pageOfField('orgGrants', (): unknown => typeResolvers.Agent.orgGrants, createdAtThen('orgId')),
    // 298: Canonicalize URN on read. Converts legacy single-colon hierarchy
    // to canonical spec-021 double-colon form for both legacy and migrated rows.
    urn: (a: { urn?: string | null }) => {
      if (!a.urn) throw new Error('Agent URN is required but not found (partial query?)');
      return safeCanonicalUrn('agent', a.urn);
    },
    portalUrl: (a: { urn?: string | null }) => portalUrlOfEntity('agent', a.urn),
  },
  UsageEvent: {
    actionArgs: (event: { actionArgs: unknown }) => deserializeJson(event.actionArgs),
    // 046-usage-metering: bigint travels as a base-10 integer String
    // (graphql-js does not serialize bigint to GraphQLString by itself).
    costMicroCents: (ue: { costMicroCents: bigint | null }) =>
      ue.costMicroCents != null ? ue.costMicroCents.toString() : null,
    // #5024 (A15, cor:dmo:170:06): the newest cost correction beside the original cost, which stays as recorded. Null for a
    // unit never corrected. One batched read per page; a volume figure (resolvers.usageProjection.ts).
    correctedCostMicroCents: async (ue: { id: string }, _: unknown, ctx: Context) => {
      const cost = await newestCorrectedCost(ctx, ctx.db, ue.id);
      return cost != null ? cost.toString() : null;
    },
  },

};
