import { ORG_OWN_INCLUDE } from '../../../../auth/api/graphql/schema/orgInclude.js';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { LIST_PAGE_DEFAULT } from '../../../../../shared/api/graphql/listTake.js';
import { appKeyCaller } from '../../../../auth/lib/auth/appKeyCaller.js';
import { recordedCallByKey } from '../../../lib/keyCallUse.js';
import { type BranchScopes, NO_BRANCHES, branchOnly } from '../../../lib/auth/branchRead.js';
import { requireOrgRole } from '../../../../auth/lib/auth/requireOrgRole.js';
import { type AuthRequest, type AuthRequestBase, withoutRequestCaches } from '../../../../auth/lib/auth/authRequest.js';
import { requireRole, isPlatformAdmin, mayWriteLedger, holdsBillingRole, mayAdministerOwnerLimits, withoutPlatformRole, carriesNoPlatformRole } from '../../../../auth/lib/auth/platformRole.js';
import { resolveUserRefArg, resolveOrgRefArg, resolveRequiredUserRef, resolveRequiredOrgRef } from '../../../../auth/api/graphql/schema/refArgs.js';
import { refArgResolvers, chosenRefArg, refArgNotFoundError } from '../../../../../shared/api/graphql/refArg.js';
import type { AuthoredWith, TaskReadGate } from '../../../lib/authoringAttestation.js';
import { isAppTenantRow } from '../../../lib/auth/appIdTenant.js';
import { publicKnowledgeAmong, readsPublicKnowledgeWithoutUser } from '../../../lib/auth/publicKnowledgeRead.js';
import { PAGE_ARGS_DEFAULT, PAGE_ARGS_MAX, pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { isRefusedPureAppKeyBinding } from '../../../../auth/lib/auth/pureAppKeyShape.js';
// Helpers extracted from resolvers.ts (Step 1 of the resolver split).
// Pure mechanical move: shared auth/include/AI-config/chat/asset helpers used
// by the GraphQL resolver map. No behavior change. The `Context` interface
// lives here and is re-exported from resolvers.ts for existing importers.
import type { NodeMergeField } from '../../../lib/nodeMerge.js';
import type { SnapshotSourceNode } from '../../../lib/nodeRevisionSnapshot.js';
import {
  canReadMemory,
  canWriteToMemory,
  EXPLICIT_REF,
  filterReadableMemoryIds,
} from '../../../mcp/access-control.js';
import { getOrgReadableMemoryIds } from '../../../lib/auth/orgReadableMemory.js';
import { memoryIdFilter, type OnlyMemoryIds } from '../../../lib/auth/memoryIdScope.js';
import { getOrgWritableMemoryIds } from '../../../lib/auth/orgWritableMemory.js';
import { ROLE_ORDER } from '../../../../auth/lib/auth/orgRole.js';
import { liveMembershipsOf } from '../../../../auth/lib/auth/liveMemberships.js';
import { getMemberOrgIds } from '../../../../auth/lib/auth/memberOrgIds.js';
import { foreignIdentityScopedMemoryFilter } from '../../../lib/auth/memoryOwnership.js';
import { adminCandidateWhere, memberAppSpaceWhere } from '../../../lib/auth/memberAppSpaceCandidates.js';
import { isForeignUserHolding, isUserHolding, userHoldingCreatorMayManage, userHoldingCreatorMayRead } from '../../../lib/auth/userHolding.js';
import { isStrictOwner } from '../../../../auth/lib/auth/strictOwner.js';
import { assertStorableText } from '../../../../../shared/lib/unstorableTextInput.js';
import {
  validateUserSlug,
  UrnNotQualifiedError,
  UrnParseError,
} from '../../../../../shared/lib/urn.js';
import { derivedSlugBase } from '../../../lib/derivedSlug.js';
export { safeCanonicalUrn } from '../../../../../shared/lib/urnEmit.js';
import {
  validateEdgeCondition,
  validateNodeDataExtractionSpecs,
  type EvaluationError,
} from '../../../lib/edge-conditions/index.js';
import { assertUserRefOrEmailShape, resolveUserRef, resolveUserRefOrEmail } from '../../../../auth/lib/entityRef/userRef.js';
import { resolveMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import {
  UserNotFoundError,
  AmbiguousUserRefError,
  OrganizationNotFoundError,
  AppNotFoundError,
  AgentNotFoundError,
  AmbiguousLegacyUrnError,
} from '../../../../../shared/lib/entityRef/errors.js';
import { MemoryNotFoundError } from '../../../lib/asset/gate.js';
import type { WriteDestination } from '../../../lib/auth/writeDestination.js';
import type { ImpersonationContext } from '../../../../auth/lib/auth/impersonation.js';
import { isReadOnlyImpersonation } from '../../../../auth/api/graphql/impersonationReadOnlyPlugin.js';
import { GraphQLError } from 'graphql';
import {
  Prisma,
  type Agent,
  type PrismaClient,
  type Role,
} from '../../../../../generated/prisma/index.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../../auth/lib/auth/liveOrgMembership.js';
import { SUBSCRIPTION_WRITE_CLASSES } from '../../../lib/auth/memorySubscriptionAccess.js';
import { memoryAccessRules } from '../../../lib/auth/memoryAccessRules.js';
import { credentialReaches, credentialReachesAgent, credentialReachesApp, credentialIsNarrowed, narrowToCredentialReach } from '../../../lib/auth/credentialReach.js';
import {
  granteeShareAccess, isShareTakeOut, refusedShareArm, SHARE_TAKE_OUT_REFUSAL,
} from '../../../lib/auth/granteeShareAccess.js';
import type { SystemRecordMemo } from '../../../needs.js';
import { isInstallMemoryRow } from '../../../lib/auth/installMemoryRow.js';
import { findLiveMemoryShare, keepLiveShared } from '../../../lib/memoryShareEnd.js';
import { isAgentDefinitionRow } from '../../../lib/auth/agentDefinitionRow.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { isClient, type DbClient } from '../../../../../shared/integrations/db/dbClient.js';
import { AGENT_LINK_MEMORY_LIVE } from '../../../lib/agentLinkMemoryLive.js';
import { refusedBySessionApp, withoutOtherAppOwnMemories } from '../../../lib/auth/sessionAppRefusal.js';

/**
 * Marks a Node row whose `content` field answers with the STORED text unless a
 * query asks otherwise: `node(raw: true)` / `nextNode(raw: true)` set it for
 * the node they return, and `nodeBatch` sets it on every node (R21 A: a bulk
 * read resolves only for `content(raw: false)`). `Node.content` reads it as its
 * default; an explicit `content(raw:)` wins. The row itself is never rewritten,
 * so field resolvers that verify the parent against the database see stored
 * text. A Symbol key is never serialized by GraphQL (#2041).
 */
export const CONTENT_RAW_DEFAULT: unique symbol = Symbol('contentRawDefault');

/**
 * #5810 (cor:agt:070:07): a read by an App key that is or was a host key is a use of the key, recorded apart from the
 * read (a rollback of the read cannot erase it), an empty or null answer included (count 0): "every call counts as a use:
 * reads included". For a door that sits behind none of the shared read wrappers (`withReadableApp`, `withReadableTask`).
 * Any other caller runs the door unchanged. #5988: `countOf` is the door's own count of the rows its answer carried
 * (`countListOrOne` for a list or one object; a page names its list), never inferred from the answer's field names.
 */
export const recordedKeyRead = <P, A, R>(door: (p: P, a: A, ctx: Context) => Promise<R>, countOf: (answer: R) => number) =>
  (p: P, a: A, ctx: Context): Promise<R> => {
    const key = appKeyCaller(ctx);
    return key ? recordedCallByKey(ctx.db, key, 'read', () => door(p, a, ctx), countOf) : door(p, a, ctx);
  };

/**
 * The request context of a resolver. #6153 (slice T of the `auth` pilot): who the caller is, what the request's own
 * credential came to and the database client are declared by `auth` ({@link AuthRequest}, which extends its
 * `AuthContext`); this type adds what `core` and the modules above it carry on a request. So a function of `auth`
 * takes the small type, and any holder of this one can pass it.
 */
export interface ContextBase extends AuthRequestBase {
  /**
   * #6352 (Rook's SECURITY P3-B on #6774): set only by {@link userPrincipalOnly}, when the wider context it narrows was
   * refused the share arm ({@link refusedShareArm}: a bound or refused session, an App key, a run, an impersonation). The
   * narrowed context drops the session binding (#1349), so without this marker a worker's own-right reads
   * (`memoryIdsHeldIndependently`, `holdsContentReadIndependently`) would take its holder's shares back. Only the share
   * fold reads it; it never stands for a session anywhere else.
   */
  shareArmRefused?: true;
  /**
   * #2044: set ONLY by a door that re-runs its write gate on a transaction client holding the
   * install memory's authority fence (writeNodeCore and the #2734 node-write doors). On the pooled client an install memory's
   * write gate otherwise answers NO: a writer that never rechecks in its own transaction
   * cannot hold the fence, so it fails closed.
   */
  installWritePreflight?: boolean;
  /** cor:api:190:03: judge install-write audience without fences, only in a READ ONLY plan transaction. */
  installWritePreview?: boolean;
  /**
   * #1301 — set by an MCP handler that DELEGATES to a GraphQL resolver (e.g.
   * `amalit_update_node_data` → `updateNodeData`), so a refusal addresses the
   * caller on the surface they are actually on (@codex, PR #1305). Unset means
   * a GraphQL caller.
   */
  transport?: 'mcp';
  /**
   * #1301 — with `transport: 'mcp'`: whether the delegating MCP call could be
   * replayed through `kind`'s MCP door. Only the MCP handler knows which fields
   * its caller sent, so it answers; a refusal that cannot be replayed on MCP
   * names no MCP door (@codex, PR #1305).
   */
  governedCanReplay?: (kind: 'task' | 'review' | 'spec' | 'question') => boolean;
  /**
   * #1329 — set by every MCP context that can reach an authoring write: the gate
   * `amalit_get_node` applies, so a refusal on MCP calls a task READABLE only if
   * MCP can load it. Unset means the GraphQL gate.
   */
  readsAuthorTask?: TaskReadGate;
  // Request-scoped memo for Edge.source/target lazy loads — avoids an N+1 of
  // identical node.findUnique calls when many edges in one response share an
  // endpoint (lazily created on first use; see loadEdgeEndpointNode). #381.
  edgeEndpointNodeCache?: Map<string, Promise<unknown>>;
  /** #2793: identity projections never satisfy a later full-body endpoint read. */
  edgeEndpointIdentityCache?: Map<string, Promise<unknown>>;
  // Request-scoped memo for per-memory READ-access checks (#781) — gates
  // Edge.source/target endpoint resolution on a cross-memory read. A graph
  // response's edges overwhelmingly share a few endpoint memories, so each
  // distinct memory is checked once per request (see canReadMemoryCached).
  memoryReadCache?: Map<string, Promise<boolean>>;
  /** #5412 section 5: the caller's branch-only memories ({@link nodeBranchScopes}), once per request. */
  branchScopeCache?: Promise<BranchScopes>;
  // Request-scoped memo for the caller's APP-DERIVED memory ids (#1092). The
  // fold costs several queries per App and the node gate runs on nearly every
  // read surface, so it is computed at most once per request. Independent of
  // any `onlyMemoryId` narrowing — the fold is the same set either way, and the
  // scoping is applied to the result (see appDerivedMemoryIds).
  appDerivedMemoryIdCache?: Promise<string[]>;
  // Request-scoped memo for Node.urn / Edge.urn composition (#481) — a list
  // response's nodes/edges overwhelmingly share a memory, so the memory-urn
  // lookup is memoized per request (lazily created; see loadMemoryUrn).
  memoryUrnCache?: Map<string, Promise<string | null>>;
  // #2193 — Node.memory's record read, memoized per memory: a node list loads
  // and gates each distinct memory once (see loadReadableMemoryRecord).
  memoryRecordCache?: Map<string, Promise<unknown | null>>;
  /**
   * #7093 — the one batch a QUERY's nested memory records share ({@link loadReadableMemoryRecord}), so a page of nodes
   * from many memories asks the record gate's lookups once, as the memories list does. Set by the request plugin for a
   * query only, with the context object it was made for; a mutation has none and reads each record afresh.
   */
  memoryRecordBatchCache?: { owner: object; batch: MemoryRecordReadBatch };
  // Request-scoped per-parent reconciliation. Node.revision,
  // Node.contentValidation and Node.authorship can all resolve on one GraphQL
  // Node object; share its locked read without mixing distinct parent states.
  nodeReconcileCache?: WeakMap<object, Promise<(SnapshotSourceNode & { revSeq: number }) | null>>;
  // #2715 — request-scoped bound on those reconciles' transactions in flight (see withReconcileSlot): a list's fields
  // queue here instead of past the pool's 2 s start deadline (P2028).
  nodeReconcileSlots?: { active: number; waiting: Array<() => void> };
  // Request-scoped gated task URN lookup for repeated Node.authorship fields.
  readableTaskRefCache?: Map<string, Promise<string | null>>;
  // Request-scoped memo for AppRun.urn composition (#696) — a run-list response
  // often shares one App across many runs, so the app-urn lookup is memoized per
  // request (lazily created; see loadAppUrn).
  appUrnCache?: Map<string, Promise<string | null>>;
  // Request-scoped memo for AppRun.app (#831) — same rationale as appUrnCache,
  // for the full row rather than just the urn (lazily created; see loadApp).
  appRowCache?: Map<string, Promise<AppRow | null>>;
  // #1715 — the caller's merge-aware identities (their id plus every account
  // merged into them; src/lib/userMerges.ts), memoized per request.
  mergedIdentityCache?: Promise<Set<string>>;
  // Spec 049 Phase 3b — AppRun.scope memo, keyed on the serialized snapshot
  // (lazily created in the field resolver): a run page repeats one trigger's
  // snapshot across its rows.
  runScopeInfoCache?: Map<string, Promise<unknown>>;
  // #853 — AppRun.agent / AppRun.entryNode memos. A run page repeats the same
  // agent and entry node across rows; without these the two relations cost a
  // membership query + a row lookup EACH (see loadReadableAgent/loadEntryNode).
  readableAgentFilterCache?: Promise<Record<string, unknown>>;
  readableAgentCache?: Map<string, Promise<unknown | null>>;
  entryNodeCache?: Map<string, Promise<{ memoryId: string } | null>>;
  // Request-scoped memo for NodeRevision.editedByUser / approvedByUser
  // candidate lookups (#620) — a node's history repeats the same few editor
  // strings, so each distinct candidate (including misses) is resolved once
  // per request (lazily created; see resolveRevisionEditor).
  revisionEditorCache?: Map<string, Promise<{ handle: string; urn: string | null } | null>>;
}

/**
 * #7659: the request context of a resolver: {@link ContextBase} with a full client, so a resolver may open its own
 * transaction. A transaction context ({@link TxContext} of this type) is a {@link ContextBase}, never a `Context`: a
 * gate that is also called inside a transaction takes {@link ContextBase}.
 */
export interface Context extends ContextBase {
  db: PrismaClient;
}

/**
 * True for a request's own context, whose `db` is the full client; false for a transaction context (#7659). The guard
 * lets a function that takes {@link ContextBase} and must open a transaction narrow the type without a cast.
 */
export function isRequestContext(ctx: ContextBase): ctx is Context {
  return isClient(ctx.db);
}

/** The request context, or a loud error: for a function that opens its own transaction and was handed a transaction context. */
export function requireRequestContext(ctx: ContextBase): Context {
  if (!isRequestContext(ctx)) throw new Error('A request context is required here; a transaction context cannot open a transaction.');
  return ctx;
}

/** entityRef resolvers each throw a distinct `*NotFoundError` on a genuine miss. */
function isEntityNotFound(e: unknown): boolean {
  return (
    e instanceof UserNotFoundError ||
    e instanceof OrganizationNotFoundError ||
    e instanceof AppNotFoundError ||
    e instanceof AgentNotFoundError ||
    e instanceof MemoryNotFoundError
  );
}

// #6153: the ref-argument machinery moved to `shared/api/graphql/refArg.ts` and the user and organization forms to
// `auth/api/graphql/schema/refArgs.ts`; both are re-exported here so existing importers are unchanged. The memory
// forms stay: a memory is `core`'s.
export const { resolveRefArg, resolveRequiredRefArg } = refArgResolvers(isEntityNotFound);
export { chosenRefArg, refArgNotFoundError };
export { resolveUserRefArg, resolveOrgRefArg, resolveRequiredUserRef, resolveRequiredOrgRef };
export const resolveMemoryRefArg = (
  db: Context['db'],
  a: { ref?: string | null; id?: string | null },
): Promise<string> =>
  resolveRefArg(db, (d, ref) => resolveMemoryRef(d, ref), { ...a, label: 'memory' });
/** #4142 (S6 chunk F) — the collapsed single-ref form of {@link resolveMemoryRefArg}; the user and organization forms are `auth`'s. */
export const resolveRequiredMemoryRef = (
  db: Context['db'],
  ref?: string | null,
): Promise<string> =>
  resolveRequiredRefArg(db, (d, r) => resolveMemoryRef(d, r), { ref, label: 'memory' });
/**
 * Fetch a memory's stored urn by id, memoized per request (#481). Backs the
 * Node.urn / Edge.urn field resolvers on list surfaces (findNodes, appNodes,
 * edges, nodeBatch), where every row in a page typically shares one memory —
 * without memoization each row would issue an identical findUnique.
 */
export function loadMemoryUrn(ctx: Context, memoryId: string): Promise<string | null> {
  const cache = (ctx.memoryUrnCache ??= new Map<string, Promise<string | null>>());
  let pending = cache.get(memoryId);
  if (!pending) {
    pending = ctx.db.memory
      .findUnique({ where: { id: memoryId }, select: { urn: true } })
      .then((m: { urn: string } | null) => m?.urn ?? null);
    cache.set(memoryId, pending);
  }
  return pending;
}

/** The App fields the AppRun relation gate needs. */
export type AppRow = {
  id: string;
  organizationId: string | null;
  ownerUserId: string | null;
  deletedAt: Date | null;
} & Record<string, unknown>;

/**
 * Fetch an edge endpoint node by id, memoized per request (#381). Edges in a
 * single response frequently share an endpoint (e.g. every outgoing edge's
 * source is the parent node), so without memoization the Edge.source/target
 * lazy-load path would issue one identical findUnique per edge. The cache is
 * lazily attached to the (request-scoped) Context, so contexts that never hit
 * the lazy path pay nothing.
 */
export function loadEdgeEndpointNode(ctx: Context, id: string, identityOnly = false): Promise<unknown> {
  // #2793(a): keep body and identity promises separate for mixed aliases/selections.
  const cache = identityOnly
    ? (ctx.edgeEndpointIdentityCache ??= new Map<string, Promise<unknown>>())
    : (ctx.edgeEndpointNodeCache ??= new Map<string, Promise<unknown>>());
  let pending = cache.get(id);
  if (!pending) {
    pending = ctx.db.node.findUnique({
      where: { id },
      ...(identityOnly ? { select: { id: true, loc: true, name: true, memoryId: true, deletedAt: true, role: true } } : {}),
    });
    cache.set(id, pending);
  }
  return pending;
}

/**
 * Per-request memoized NODE-CONTENT read check for a single memory (#781). Backs
 * the Edge.source/target CROSS-memory endpoint gate: a cross-memory edge (source
 * in memory A, target in memory B) must NOT let a caller who can read only A
 * resolve the B-side node — `edge`/`edges` authorize on the denormalized
 * `Edge.memoryId` and Node.incomingEdges reaches edges whose memoryId the caller
 * never authorized, while the endpoint resolvers historically loaded the node by
 * FK with no re-check.
 *
 * Uses the NODE-CONTENT gate `getAccessibleMemoryIds` — the same predicate
 * nodeById / memoryAccessFilter use — deliberately NOT Query.memory's
 * record-level org-member fast-path (which admits app/system memory RECORDS to
 * org members but must not expose their node CONTENT — getOrgReadableMemoryIds
 * excludes app-scoped rows via `appId: null`). Consequence (security-first,
 * fail-safe): a cross-memory endpoint reachable ONLY via appNodes' App-install
 * grant is nulled rather than leaked; folding the App-install scope into a
 * complete node-read gate is the tracked follow-up (#781). Memoized per distinct
 * memory since a graph response's edges share a few endpoint memories.
 */
export function isMemoryReadableCached(ctx: ContextBase, memoryId: string): Promise<boolean> {
  const cache = (ctx.memoryReadCache ??= new Map<string, Promise<boolean>>());
  let pending = cache.get(memoryId);
  if (!pending) {
    pending = getAccessibleMemoryIds(ctx, memoryId).then(
      (ids) => ids.includes(memoryId),
    );
    cache.set(memoryId, pending);
    // A rejection is not an answer: drop it so a one-shot fault is not replayed (#1327).
    pending.catch(() => { if (cache.get(memoryId) === pending) cache.delete(memoryId); });
  }
  return pending;
}

/**
 * #5412 section 5: the memories this caller reads ONLY through `branch` grants, each with its loc prefixes. A memory the caller
 * also reaches whole (any route of {@link getAccessibleMemoryIds}) is never in it: the whole route wins. These memories are NOT in
 * the per-memory reach set, so every per-memory gate refuses them; only the node surfaces (point read, listing, search) consult
 * this map. A node whose memory is a key here is a branch-only node: its derived fields are filtered or empty.
 */
export function nodeBranchScopes(ctx: ContextBase): Promise<BranchScopes> {
  if (ctx.branchScopeCache) return ctx.branchScopeCache;
  const pending = (async (): Promise<BranchScopes> => {
    const detail = await memoryAccessRules().readGrantReach.reachDetail({ db: ctx.db, caller: ctx });
    if (detail.branches.size === 0) return NO_BRANCHES;
    const whole = await getAccessibleMemoryIds(ctx, undefined, { publicTargetIds: [...detail.branches.keys()] });
    return branchOnly(detail.branches, whole);
  })();
  ctx.branchScopeCache = pending;
  // A rejection is not an answer: drop it so a one-shot fault is not replayed (#1327).
  pending.catch(() => { if (ctx.branchScopeCache === pending) ctx.branchScopeCache = undefined; });
  return pending;
}

/** #5412 section 5: is `memoryId` read only in part by this caller (a branch-only memory)? */
export async function isBranchOnlyMemory(ctx: Context, memoryId: string): Promise<boolean> {
  return (await nodeBranchScopes(ctx)).has(memoryId);
}

// #6153: `withoutRequestCaches` moved to `auth/lib/auth/authRequest.ts`; re-exported so existing importers are unchanged.
export { withoutRequestCaches };

/**
 * {@link isMemoryReadableCached}, but ALWAYS re-asked, and the fresh answer
 * replaces the request's memoized one. For a check that must reflect the state
 * at a later point in the same request — a re-check inside a write's
 * transaction — where the memoized answer from the pre-check would make it a
 * no-op, and where later reads in the request must not reuse the stale
 * decision either (#1360 review).
 *
 * The gate runs on a copy of the context with EVERY request memo removed (each
 * `*Cache` key), not just `memoryReadCache`: `getAccessibleMemoryIds` consults
 * nested ones too (`appDerivedMemoryIdCache` for App-derived access, App rows),
 * and bypassing only the outer one re-used the inner answer (#1360 review,
 * round 4). Stripping by suffix keeps a memo added later from quietly
 * re-staling this path. Inside a transaction, pass its client as `tx` (see
 * {@link withoutRequestCaches}).
 */
export function isMemoryReadableFresh(ctx: ContextBase, memoryId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
  const uncached = withoutRequestCaches(ctx, tx);
  const cache = (ctx.memoryReadCache ??= new Map<string, Promise<boolean>>());
  const pending = getAccessibleMemoryIds(uncached, memoryId).then((ids) => ids.includes(memoryId));
  cache.set(memoryId, pending);
  pending.catch(() => { if (cache.get(memoryId) === pending) cache.delete(memoryId); });
  return pending;
}

/**
 * Resolve a memory ref (ID or URN) to its id IFF the caller may read it; returns
 * null when the ref does not resolve OR the caller lacks read access — so a
 * ref-scoped surface answers with an empty page and discloses neither the
 * memory's nor its org's existence (the `conventions:multi-ref-scope-args`
 * drop-unreadable posture). Uses the SCOPED `getAccessibleMemoryIds` point-read,
 * so it stays an indexed check and stays in lockstep with the shared predicate
 * by construction rather than by a hand-rolled copy of it.
 *
 * A MALFORMED ref still throws. Silence is for EXISTENCE, not for shape: a bad
 * URN is caller error and a DB failure is operational, and swallowing either
 * hands back a partial page that looks complete.
 *
 * **When NOT to use this.** It costs a full authorization round PER REF — the
 * ref resolution is itself a DB round trip (two on a miss, via the legacy-alias
 * fallback) and the scoped `getAccessibleMemoryIds` issues one or more of its
 * own depending on the caller's principal shape. That is the right trade only
 * for a surface that does not already hold the caller's accessible set. A
 * surface that computes the full set anyway for its default
 * scope — `listAssets` is the live example — should intersect in memory against
 * that set instead. `listAssets` additionally narrows by `orgRef` before checking
 * refs, so swapping this helper in there would also drop that narrowing and
 * WIDEN the result. Unify the two only if you keep both checks.
 */
export async function resolveReadableMemoryId(
  ctx: Context,
  memoryRef: string,
): Promise<string | null> {
  const resolvedId = await resolveMemoryIdOrNull(ctx, memoryRef);
  return resolvedId === null ? null : readableMemoryIdOrNull(ctx, resolvedId);
}

/**
 * The resolve half of {@link resolveReadableMemoryId}: the memory's id, or null for a genuine miss. Only a miss
 * collapses (no existence disclosure); a malformed URN or an unexpected DB/runtime error propagates rather than
 * masquerade as "empty graph", mirroring the Query.memory(id:) resolver. Split out so the graph view's cursor path
 * (#471), which must name its cursor's binding before it gates, resolves exactly as the offset path does.
 */
export async function resolveMemoryIdOrNull(ctx: Context, memoryRef: string): Promise<string | null> {
  try {
    return (await resolveMemoryRef(ctx.db, memoryRef)).id;
  } catch (e) {
    if (e instanceof MemoryNotFoundError) return null;
    throw e;
  }
}

/** The gate half of {@link resolveReadableMemoryId}: the id when the caller may read the memory's nodes, else null. */
export async function readableMemoryIdOrNull(ctx: Context, resolvedId: string): Promise<string | null> {
  const accessible = await getAccessibleMemoryIds(ctx, resolvedId);
  return accessible.includes(resolvedId) ? resolvedId : null;
}

/**
 * Resolve a memory ref for a surface that reads the memory's NODE data, and
 * answer an unreadable memory exactly as `resolveMemoryRef` answers a missing
 * one: `MemoryNotFoundError(ref)`, carrying the caller's own ref (#1316).
 *
 * The throwing twin of {@link resolveReadableMemoryId}, for surfaces whose
 * missing-memory contract is the typed `MEMORY_NOT_FOUND` error rather than an
 * empty page. Before this, each such surface resolved first (only a MISSING
 * memory throws there) and then applied its own gate with its own denial —
 * `[]`, `NOT_FOUND`, `null`, `FORBIDDEN` — so "exists but unreadable" differed
 * from "no such memory". Memory URNs are guessable, which made each one a
 * cross-tenant name oracle.
 *
 * The gate is the node-content gate (`isMemoryReadableCached`, i.e.
 * `getAccessibleMemoryIds`) — the one these surfaces already used, so this
 * moves only the response, not the access decision. It is deliberately NOT the
 * record gate: an org member may open an app/system memory RECORD whose nodes
 * that gate excludes, and these surfaces return node data.
 *
 * Malformed refs and DB faults propagate from `resolveMemoryRef` unchanged.
 */
export async function resolveNodeReadableMemoryRef(
  ctx: Context,
  ref: string,
): Promise<{ id: string }> {
  const { id } = await resolveMemoryRef(ctx.db, ref);
  if (!(await isMemoryReadableCached(ctx, id))) throw new MemoryNotFoundError(ref);
  return { id };
}

/**
 * Run a memory-targeted mutation's EXISTING authorization, and when it denies
 * a caller who cannot even open the memory's record, answer as the missing
 * branch does: `MemoryNotFoundError(ref)` (#1316).
 *
 * A caller who CAN open the record (via `Query.memory`) already knows the
 * memory exists, so their denial stays exactly what the surface threw —
 * readable-but-not-permitted remains FORBIDDEN, which is the actionable
 * answer. Only an ordinary denial ({@link isAuthorizationDenial}) is
 * classified; every other error, and every success, passes through untouched,
 * so no permitted caller is ever narrowed. The record read here selects every
 * field `canReadMemoryRecord` requires (omitting one can fail it open —
 * #1104).
 *
 * `authorize` must perform authorization ONLY — no writes — since it runs
 * before classification and its side effects would not be concealed.
 */
export async function concealUnreadableDenial(
  ctx: ContextBase,
  memoryId: string,
  ref: string,
  authorize: () => Promise<void>,
  // #1381 — the surface's own missing-memory error, for the surfaces whose
  // miss is not `MemoryNotFoundError` (the `<label>Ref` arguments answer
  // `refArgNotFoundError`). Only an identical answer conceals anything.
  missing: () => Error = () => new MemoryNotFoundError(ref),
): Promise<void> {
  try {
    await authorize();
  } catch (error) {
    if (!isAuthorizationDenial(error)) throw error;
    if (await canOpenMemoryRecordById(ctx, memoryId)) throw error;
    throw missing();
  }
}

/**
 * A door that names a target calls this before any lookup, so a signed-out
 * caller (no user, no App) gets one answer for every target.
 */
export function requireCallerIdentity(ctx: Pick<Context, 'userId' | 'appId'>): void {
  if (!ctx.userId && !ctx.appId) throw unauthenticatedError();
}

/**
 * The capability an `AgentMemoryItem` row confers (`cor:dmo:050:09`). `read`
 * admits the memory's node CONTENT to the agent's audience; `read-write` is
 * additionally the sole write cap for a knowledge memory.
 *
 * Validated rather than free-form (#1349): the column is a plain `String`, so
 * an unrecognised value used to be stored silently. Read surfaces now skip
 * those legacy rows through isGrantedAgentMemoryRole rather than treating
 * an unknown value as read-only.
 */
export const AGENT_MEMORY_ROLES = ['read', 'read-write'] as const;
export type AgentMemoryRole = (typeof AGENT_MEMORY_ROLES)[number];

/** Parse an `AgentMemoryItem.role` argument, defaulting to the narrower cap. */
export function parseAgentMemoryRole(role?: string | null): AgentMemoryRole {
  const value = role ?? 'read';
  if (!(AGENT_MEMORY_ROLES as readonly string[]).includes(value)) {
    throw new GraphQLError(
      `Unknown role "${value}" — expected one of: ${AGENT_MEMORY_ROLES.join(', ')}.`,
      { extensions: { code: 'BAD_USER_INPUT', role: value } },
    );
  }
  return value as AgentMemoryRole;
}

/**
 * #6352 / hadron-internal#149: does this GraphQL context get no share arm? The refusal half of MCP's principal rule
 * ({@link refusedShareArm}: an impersonation, an App key, a run, a bound or refused session), or a context
 * {@link userPrincipalOnly} narrowed from one (it drops the binding and keeps the refusal as `shareArmRefused`). Every
 * GraphQL door that asks `granteeShareAccess`, the shared-with-me list (`Query.memories`) and the share fold ask this one
 * predicate, so no door can ask only half of it (cor:acl:010:01 "Stays out", cor:acl:100:03).
 */
export function shareArmRefusedTo(ctx: ContextBase): boolean {
  return ctx.shareArmRefused === true || refusedShareArm(ctx);
}

/**
 * hadron-internal#150: the one GraphQL way to ask whether the caller holds a share on a memory. The refusal
 * ({@link shareArmRefusedTo}) is inside it, so a door cannot ask the share half of the gate and forget the refusal half:
 * a context the refusal names, and a context with no user, hold no share. Resolver code never calls the raw
 * `granteeShareAccess` (MCP's gate does, behind `actsAsThemselves`); `shareArmGuard150.test.ts` fails on a new caller.
 */
export async function granteeShareAccessFor(
  ctx: ContextBase,
  memory: Parameters<typeof granteeShareAccess>[2],
  opts?: Parameters<typeof granteeShareAccess>[3],
): Promise<boolean> {
  if (!ctx.userId || shareArmRefusedTo(ctx)) return false;
  return granteeShareAccess(ctx.db, ctx.userId, memory, opts);
}

/**
 * The caller's OWN user principal, with every App-derived reach stripped
 * (#1349).
 *
 * An attach is a grant TO an App audience, so the capability it hands over has
 * to be one the human calling holds themselves. Evaluated on the request
 * context as-is, an App-keyed or session-bound caller would have
 * `getAccessibleMemoryIds` union in whatever THAT App already reaches — which
 * is exactly how one App's grant would launder into another App's audience.
 * Dropping `appId`/`sessionId` (and the caches primed under the wider
 * principal) asks the narrower question the grant needs: what may this *user*
 * reach?
 */
export function userPrincipalOnly(ctx: ContextBase): ContextBase {
  return {
    db: ctx.db,
    userId: ctx.userId,
    clientId: ctx.clientId,
    roles: ctx.roles,
    organizationId: ctx.organizationId,
    apiKeyId: ctx.apiKeyId,
    signInId: ctx.signInId,
    oauthScopes: ctx.oauthScopes,
    impersonation: ctx.impersonation,
    workerCredential: ctx.workerCredential,
    // #6352: the binding is dropped, its share refusal is not (Rook's P3-B on #6774).
    ...(shareArmRefusedTo(ctx) ? { shareArmRefused: true as const } : {}),
  };
}

/**
 * Does this caller hold CONTENT-READ on the memory **in their own right** —
 * excluding anything they can only reach through an App (#1349)?
 *
 * Dropping `ctx.appId` is NOT enough, and the first version of this gate was
 * wrong to claim it was (@codex, PR #1357). `getAccessibleMemoryIds`' user
 * branch folds in `appDerivedMemoryIds`, which for a user principal enumerates
 * EVERY App that user can reach — so a memory readable only through App B still
 * passed, and attaching it to an agent in App A laundered B's grant into A's
 * audience, which is precisely what this gate exists to stop. Stripping the
 * active App made the reach broader, not narrower.
 */
export function holdsContentReadIndependently(ctx: ContextBase, memoryId: string): Promise<boolean> {
  return memoryIdsHeldIndependently(ctx, memoryId).then((ids) => ids.includes(memoryId));
}

/**
 * #5393: the memories this caller holds CONTENT-READ on in their own right, enumerated — the set
 * `holdsContentReadIndependently` asks about one memory at a time. Both go through this one function, so the attachable-memory
 * picker (`attachableMemories`) and `attachMemoryToApp` read the same judgment and cannot drift
 * (hrn:node:hadronmemory.com:specs:cor:dmo:060:22). `onlyMemoryId` narrows the lookup to that one row.
 */
export function memoryIdsHeldIndependently(ctx: ContextBase, onlyMemoryId?: string): Promise<string[]> {
  return getAccessibleMemoryIds(userPrincipalOnly(ctx), onlyMemoryId, { excludeAppDerived: true });
}

/**
 * The record gate by id: may this caller open the memory's record? A
 * soft-deleted or absent memory is never openable. Reads EVERY field
 * `canReadMemoryRecord` requires — omitting one can fail it open (#1104).
 * `batch` (#8600) is a list's per-caller snapshot, as {@link filterReadableMemoryRecords} uses one; a point read passes none.
 */
export async function canOpenMemoryRecordById(ctx: ContextBase, memoryId: string, batch?: MemoryRecordReadBatch): Promise<boolean> {
  const record = await ctx.db.memory.findUnique({
    where: { id: memoryId },
    select: {
      id: true,
      class: true,
      userId: true,
      ownerUserId: true,
      organizationId: true,
      appId: true,
      userMemoryOfAgentId: true,
      createdBy: true,
      deletedAt: true,
    },
  });
  return !!record && !record.deletedAt && (await canReadMemoryRecord(ctx, record, batch));
}

/**
 * Resolve a memory ref that a mutation will WRITE, concealing it at the moment
 * it resolves (#1381): a memory this caller can neither write nor open answers
 * `MemoryNotFoundError(ref)`, exactly as `resolveMemoryRef` answers a miss.
 *
 * For surfaces that resolve SEVERAL refs before authorizing any of them
 * (`moveNode`, `mergeMemories`, …). Wrapping only the later write gate is not
 * enough there: a missing ref refuses at resolution, so the ORDER in which the
 * refs refuse becomes the oracle — an unreadable source paired with a missing
 * destination answered differently from a missing source.
 *
 * A caller who may open the record gets the memory back and meets the
 * surface's own write denial later, in the same order as before; a writer is
 * never narrowed. Malformed refs and faults propagate.
 */
export async function resolveMemoryRefForWrite(ctx: Context, ref: string): Promise<{ id: string }> {
  const { id } = await resolveMemoryRef(ctx.db, ref);
  if (await isMemoryHiddenForWrite(ctx, id, 'record')) throw new MemoryNotFoundError(ref);
  return { id };
}

/**
 * True when this caller can neither write the memory nor read it — the only
 * case an existence-concealing surface may answer as "missing" (#1381).
 * `gate` picks the read half: `'record'` for a memory-addressed surface,
 * `'node'` (the node-content gate `Query.node` uses) for a node-addressed one.
 * Only an ordinary denial counts as "cannot write"; any other error propagates.
 */
export async function isMemoryHiddenForWrite(
  ctx: Context,
  memoryId: string,
  gate: 'record' | 'node',
): Promise<boolean> {
  try {
    await requireMemoryWriteAccess(ctx, memoryId);
    return false;
  } catch (error) {
    if (!isAuthorizationDenial(error)) throw error;
  }
  return gate === 'node'
    ? !(await isMemoryReadableCached(ctx, memoryId))
    : !(await canOpenMemoryRecordById(ctx, memoryId));
}

/**
 * The NODE-addressed twin of {@link concealUnreadableDenial} (#1316): run a
 * node-targeted mutation's existing authorization, and when it denies a caller
 * who cannot read the node's memory, throw `missing()` — the surface's own
 * missing-node error, since each spells that miss its own way (a
 * `NODE_NOT_FOUND` GraphQLError, a bare `NodeNotFoundError`, …) and only an
 * identical answer conceals anything.
 *
 * These surfaces resolve the node BEFORE authorizing, so without this a caller
 * who cannot read the memory learned three things by probing: the memory
 * exists, the node exists, and (by a missing loc answering differently) that
 * the loc is free.
 *
 * The classifier is the node-content gate (`isMemoryReadableCached`), NOT the
 * record gate: a caller who may open an app/system memory's RECORD but not its
 * nodes must not learn which nodes exist in it — the same line `Query.node`
 * draws. Ordinary denials only ({@link isAuthorizationDenial}); every other
 * error and every success passes through, so no permitted caller is narrowed.
 *
 * `authorize` must perform authorization ONLY — no writes.
 */
export async function concealUnreadableNodeDenial(
  ctx: ContextBase,
  memoryId: string,
  missing: () => Error,
  authorize: () => Promise<void>,
): Promise<void> {
  try {
    await authorize();
  } catch (error) {
    if (!isAuthorizationDenial(error)) throw error;
    if (await isMemoryReadableCached(ctx, memoryId)) throw error;
    throw missing();
  }
}

/**
 * The typed `NODE_NOT_FOUND` answer the node-addressed mutations give for a
 * ref that resolves to nothing — shared so a concealed denial is byte-identical
 * to it (#1316).
 */
export function nodeNotFoundError(ref: string): GraphQLError {
  return new GraphQLError('Node not found', {
    extensions: { code: 'NODE_NOT_FOUND' },
  });
}

/** Per-list read snapshots; never shared with mutations or another request. */
export type MemoryRecordReadBatch = {
  memberOrgIds?: Promise<string[]>;
  accessibleIds?: Promise<string[]>;
  /**
   * #8600: the memories a list of NAMED memories asks about. The whole accessible set leaves out a PUBLIC memory the caller
   * has no tie to, where a point read of that memory admits it; naming the list's ids here (getAccessibleMemoryIds'
   * `publicTargetIds`) makes the batched answer for each of them the point read's answer. A list that names no memories
   * (a search, a listing) leaves it unset and keeps the whole-set narrowing.
   */
  publicTargetIds?: readonly string[];
  personalAppKeyIds?: Promise<readonly string[]>;
  /**
   * #1813: the caller's system-record lookups (`systemRecordAudience.batch`, opaque here), built from THIS list's ctx so it
   * cannot span principals.
   */
  systemGrants?: SystemRecordMemo;
  /**
   * #5418: the caller's whole `memory.read` grant reach (`readGrantReach.reach` with no id filter), judged once for THIS list so
   * the grant arm does not repeat the grant fold per row. A list that already holds the reach may seed it; a point read never
   * passes a batch, so each request still judges afresh.
   */
  grantReach?: Promise<ReadonlySet<string>>;
};

/**
 * #1880 (S4): the memories of a list a worker session's credential keeps for `record`, asked once for the list by
 * `filterReadableMemoryRecords` (one rule call, not one per row). It lives beside the batch, in a map only this module
 * can write, so a caller that builds a batch cannot hand the gate a set of its own and skip the per-row check. A batch
 * with no entry: the point gate asks the rule itself.
 */
const credentialKeptFor = new WeakMap<MemoryRecordReadBatch, ReadonlySet<string>>();

/** Gate a record list without repeating membership and access-set queries per row. */
export async function filterReadableMemoryRecords<T extends Parameters<typeof canReadMemoryRecord>[1]>(
  ctx: ContextBase,
  rows: T[],
): Promise<T[]> {
  const batch: MemoryRecordReadBatch = {};
  // #1880 (S4): a worker session's credential is narrowed once for the whole list (Bridget, blind delta P2 4).
  if (credentialIsNarrowed(ctx)) credentialKeptFor.set(batch, new Set(await narrowToCredentialReach(ctx.db, ctx, rows.map((row) => row.id), 'record')));
  const readable = await Promise.all(rows.map(row => canReadMemoryRecord(ctx, row, batch)));
  return rows.filter((_, index) => readable[index]);
}

/**
 * The fields `canReadMemoryRecord` reads (#1104). `MEMORY_RECORD_GATE_SELECT`
 * is keyed on this type in BOTH directions (`Record<keyof ..., true>`), so
 * adding a field here without selecting it, or selecting one the gate does not
 * read, fails type-checking; a caller that spreads the constant into its
 * Prisma `select` can never leave a gate field out and fail the gate OPEN.
 */
export type MemoryRecordGateRow = {
  id: string;
  class: string;
  userId: string | null;
  ownerUserId: string | null;
  organizationId: string | null;
  appId: string | null;
  userMemoryOfAgentId: string | null;
  createdBy: string | null;
};

/** The Prisma `select` that yields a {@link MemoryRecordGateRow}; spread it, then add your own fields. */
export const MEMORY_RECORD_GATE_SELECT = {
  id: true, class: true, userId: true, ownerUserId: true,
  organizationId: true, appId: true, userMemoryOfAgentId: true, createdBy: true,
} as const satisfies Record<keyof MemoryRecordGateRow, true>;

/**
 * The RECORD-level memory read gate — "may this caller open this memory's
 * record (its scalars: name, description, data)?", as distinct from
 * `isMemoryReadableCached` above, which answers "may they read its NODES?".
 *
 * The two are deliberately different (see that function's note): the record
 * gate keeps an org-member fast-path for ordinary knowledge memory RECORDS which
 * `getOrgReadableMemoryIds` excludes from the node-content set. App-class
 * records use their shape-aware content audience; system records use the
 * installed/licensed Agent or manager audience (#1807).
 * Using the node gate for a record-level question silently drops memories the
 * caller can open directly via `Query.memory` — the #759 review finding
 * (Codex P1 / Copilot on PR #846).
 *
 * Extracted from `Query.memory` so the two callers cannot drift (AGENTS.md:
 * "reuse the shared access gate; a bespoke per-resolver gate drifts"). Order is
 * load-bearing:
 *   1. personal/private → strict owner, or a MemoryShare grantee (#778).
 *   2. system → shared Agent/App read grants, or the scoped content gate.
 *   3. spec 047 user-owned → owner, or a Worker row's current holder under
 *      cor:acl:010:01, BEFORE the platform-admin path (#676).
 *   4. app class → the shared node gate (team, Worker, session audiences).
 *   5. other non-strict classes → platform ADMIN/OWNER, a live org membership,
 *      or whatever the shared node gate already admits (PUBLIC, subscription).
 */
/** hadron-internal#122: a pure App key (no user, no impersonation) whose named session binding was refused. */
function refusedPureKeyBinding(ctx: Pick<Context, 'appId' | 'userId' | 'impersonation' | 'sessionBindingRefused'>): boolean {
  return isRefusedPureAppKeyBinding(ctx);
}

export async function canReadMemoryRecord(
  ctx: ContextBase,
  // EVERY field is required, and none of it is style (#1104, PR #1105 review —
  // @copilot). This gate reads all of them, and an `undefined` from a narrowly
  // `select`ed row does not fail loudly in any of the six cases — it changes the
  // ANSWER, and in three of them it changes it OPEN:
  //
  //   - `ownerUserId` — `memory.ownerUserId != null` is LOOSE, so `undefined`
  //     skips the spec-047 strict-owner branch entirely. The next line is the
  //     platform ADMIN/OWNER short-circuit, so a platform admin reads another
  //     user's user-owned memory — the exact bypass #676 put that branch ABOVE
  //     the admin path to prevent. Fails OPEN, for the admin alone: an ordinary
  //     org member is unaffected, because `chk_memory_owner_xor` makes a
  //     user-owned row's `organizationId` NULL, so the membership branch below
  //     is skipped and the `getAccessibleMemoryIds` fallback re-applies
  //     ownership from the stored row. (Scope corrected by @codex on PR #1105 —
  //     the first version of this comment named every org member.)
  //   - `organizationId` — `granteeShareAccess` compares it to `null` (so
  //     `undefined` misses the free-standing short-circuit) and then hands it to
  //     Prisma, which **silently drops an `undefined` where-filter**. The
  //     org-membership check becomes "is this caller a member of ANY org", so a
  //     grantee who is a member of some OTHER org is admitted to an org-owned
  //     personal memory. Fails OPEN, and this is the same Prisma behaviour
  //     `getOrgReadableMemoryIds` carries an explicit guard against. (On a
  //     free-standing row it fails CLOSED instead — a grantee in no org at all
  //     is refused a memory the share alone should admit.)
  //   - `class` — decides which branch runs at all.
  //   - `userMemoryOfAgentId` — `granteeShareAccess` reads it; `undefined !==
  //     null` is true, so EVERY share grantee is silently refused. Fails closed.
  //   - `userId` / `appId` — the owner and AppMember branches; both fail closed.
  //
  // Requiring them is what makes a wrong call a COMPILE error instead of a
  // quiet re-answer, which is why `granteeShareAccess` below is now called
  // without the `as never` that was hiding exactly this.
  memory: MemoryRecordGateRow,
  batch?: MemoryRecordReadBatch,
): Promise<boolean> {
  // #1880 (S4): a worker session's credential is narrowed FIRST, before any fast path below can admit the record; a list
  // asked the rule once for all its rows (`credentialKeptFor`).
  const kept = batch ? credentialKeptFor.get(batch) : undefined;
  if (kept ? !kept.has(memory.id) : !(await credentialReaches(ctx.db, ctx, memory.id, 'record'))) return false;
  // A full set and an indexed point read use the same shared predicate. Only
  // list filtering opts into a shared snapshot; point reads stay fresh.
  const accessible = () => batch
    ? (batch.accessibleIds ??= getAccessibleMemoryIds(ctx, undefined, batch.publicTargetIds ? { publicTargetIds: batch.publicTargetIds } : undefined))
    : getAccessibleMemoryIds(ctx, memory.id);
  const systemGrants = () => batch ? (batch.systemGrants ??= memoryAccessRules().systemRecordAudience.batch({ caller: ctx })) : undefined;
  if (memory.class === 'personal' || memory.class === 'private') {
    // Impersonation: personal-class records are invisible even though the
    // TARGET owns them — the shared-org scope excludes all identity-scoped
    // resources (the target-as-owner check below would otherwise admit them).
    if (ctx.impersonation) return false;
    if (memory.class === 'private' && isRunPrincipal(ctx) && !await canReadMemory(ctx.db, ctx, memory.id)) return false;
    // #9041 (QGV = A): a user's session of App B does not reach the person's own personal or private memory of App A.
    if (await outsideSessionApp(ctx, memory)) return false;
    if (isStrictOwner(ctx, memory.userId)) return true;
    // #9906: the rule names a private row only for the App key that reads private memory (its own live conditions), so both classes ask it.
    if ((memory.class === 'personal' || memory.class === 'private') && (await (batch
      ? (batch.personalAppKeyIds ??= memoryAccessRules().personalKeyReach.reach({ db: ctx.db, caller: ctx }))
      : memoryAccessRules().personalKeyReach.reach({ db: ctx.db, caller: ctx, onlyId: memory.id }))).includes(memory.id)) return true;
    // No `as never`: the cast is what let a caller omit the fields this reads.
    // hadron-internal#149: a context refused the share arm reads no shared record, as it lists none (getAccessibleMemoryIds).
    if (await granteeShareAccessFor(ctx, memory)) return true;
    // #5321: an attachment and an App read grant give no personal/private access. The #6055 personal-key arm above is read-only;
    // a userless run and all other callers still receive no access here.
    return false;
  }
  // System records follow the installed/licensed Agent or manager audience,
  // never the record-only org-member shortcut (#1807).
  if (memory.class === 'system') {
    // #2064 §10: a user's own session is NOT a different principal for an App's INSTALL
    // memory. Its record rights (a manager's, R45) are the user's, and binding a session
    // of some other App must not drop them. A pure App key (no user), a run principal and
    // an impersonation keep the hard-isolated content set below.
    if (ctx.sessionId && ctx.userId && !ctx.impersonation && !isRunPrincipal(ctx)
      && await ctx.db.memory.count({ where: { id: memory.id, isInstallMemory: true } }) > 0) {
      return memoryAccessRules().systemRecordAudience.opens({ db: ctx.db, caller: ctx, memoryId: memory.id, memo: systemGrants() });
    }
    if (ctx.sessionId || ctx.impersonation || isRunPrincipal(ctx) || !ctx.userId) {
      const ids = await accessible();
      return ids.includes(memory.id);
    }
    return memoryAccessRules().systemRecordAudience.opens({ db: ctx.db, caller: ctx, memoryId: memory.id, memo: systemGrants() });
  }
  if (memory.ownerUserId != null) {
    // Impersonation: user-owned (spec 047) records are identity-scoped —
    // invisible for the same reason as personal/private above.
    if (ctx.impersonation) return false;
    if (ctx.userId && memory.ownerUserId === ctx.userId) return true;
    // #5418 (hrn:node:hadronmemory.com:specs:cor:acl:140:02 form (b), hrn:node:hadronmemory.com:specs:cor:api:120:03): a pure App
    // key holding grant:read, or a userless run, opens a user-owned memory its App holds a live `memory.read` grant for, read
    // WHOLE (a branch-only grant leaves the record unreadable, #5412). The one judge, asked at use; it gives nothing to any other
    // shape (a person gains nothing from the App's grant), and its target rule admits only knowledge and group here.
    // In a list the reach is judged once for the whole list (`batch.grantReach`, #5418 SECOND P2), never per row.
    const reach = batch
      ? (batch.grantReach ??= memoryAccessRules().readGrantReach.reach({ db: ctx.db, caller: ctx }))
      : memoryAccessRules().readGrantReach.reach({ db: ctx.db, caller: ctx, onlyIds: [memory.id] });
    if ((await reach).has(memory.id)) return true;
    // A user-owned App's Worker row is also visible to its current holder.
    // The shared content gate checks the casting and excludes team/session rows.
    if (memory.class !== 'app') return false;
    const ids = await accessible();
    return ids.includes(memory.id);
  }
  // A per-user "holding" (userMemoryOfAgentId set, e.g. the startChat no-App downgrade) is read by its CREATOR alone
  // (cor:cht:010:02), the same identity the node-access set and the write gate use. It sits ABOVE the platform ADMIN/OWNER
  // short-circuit and the org-member fast path below, so neither can admit it; an impersonated session, an App key and a
  // run principal never read it. App-class records keep their own shape-aware audience (below).
  if (isUserHolding(memory)) return userHoldingCreatorMayRead(ctx, memory);
  // hadron-internal#122: a pure App key whose named binding was refused reads no record (see accessibleMemoryIdsWithin).
  if (refusedPureKeyBinding(ctx)) return false;
  if (ctx.appId && ctx.sessionId && !ctx.userId) {
    const ids = await accessible();
    return ids.includes(memory.id);
  }
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) return true;
  // All app-class shapes use their node-content audience. The historical
  // record fast paths below are wider: an org READER or AppMember could open
  // a Worker/session memory record even when their nodes were concealed.
  if (memory.class === 'app') {
    const ids = await accessible();
    if (ids.includes(memory.id)) return true;
    // hadron-internal#130: an organization's ADMIN keeps the record of a Worker's working memory, not its contents.
    return !!ctx.userId && !!memory.organizationId
      && await memoryAccessRules().workingMemoryReach.managesRecord({ db: ctx.db, caller: ctx, memoryId: memory.id, organizationId: memory.organizationId });
  }
  // findFirst (not findUnique) so a REVOKED (soft-deleted) membership no longer
  // grants access. A user-owned memory (org NULL) has no membership fast-path
  // and was already returned above. Under impersonation the fast-path only
  // applies inside the session's shared org.
  // #1208 / cor:acl:010:01: a GROUP record never takes the org-member fast
  // path — an org member without a MemoryMember row must fall through to the
  // shared gate below, which admits group only through memberships. (A
  // MemoryMember with no org role was already served by that same fallback.)
  const member =
    ctx.userId &&
    memory.organizationId &&
    memory.class !== 'group' && memory.class !== 'system' &&
    (!ctx.impersonation || ctx.impersonation.orgId === memory.organizationId)
      ? batch
        ? (await (batch.memberOrgIds ??= getMemberOrgIds(ctx.db, ctx.userId, ctx.impersonation?.orgId, ctx.membershipReadsCache))).includes(memory.organizationId)
        : await isLiveMember(ctx, ctx.userId, memory.organizationId)
      : null;
  if (member) return true;
  // #982 review (Codex P1): an App-scoped memory's record is readable by the
  // App's OWN members — the explicitly supported external/B2C shape where an
  // AppMember is NOT an org member. Such a member participates in the App's
  // shared memory (the team-chat and worklog gates both admit them, and the
  // MCP getMemoryAccess unions their App-derived reach), so refusing them the
  // RECORD here left App.sharedMemory null for exactly the CLI users it
  // exists for, and Query.memory out of step with effectiveAccess. AppMember
  // rows hard-delete on removal (no deletedAt column), so existence is
  // liveness. Identity-scoped — never via impersonation (#876 class).
  // #5027 (Holger R1, cor:acl:010:01): a GROUP made in an App is read through its MemoryMembers only, record and
  // nodes alike, so App membership alone does not open its record (the org-member fast path above skips group the
  // same way); a member reaches it through the shared gate below.
  // hadron-internal#96: and only a row of the App's own tenant (#92's comparison): a record carrying an organization App's id
  // under another organization is not that App's, so App membership does not open it (the shared gate below still decides).
  if (ctx.userId && memory.appId && memory.class !== 'group' && !ctx.impersonation) {
    const memberApp = await memoryAccessRules().appIdMemberRecord.memberApp({ db: ctx.db, userId: ctx.userId, appId: memory.appId });
    if (memberApp && isAppTenantRow(memory, memberApp)) return true;
  }
  // Scope the shared gate to THIS memory so it stays an indexed point-read.
  const accessibleIds = await accessible();
  return accessibleIds.includes(memory.id);
}

/**
 * #7093 — the batch a nested memory record is gated with, or none (the point gate, as before).
 *
 * `Node.memory` on a page of nodes asked the record gate once per distinct memory with no batch, and for a `system` row
 * that is the caller's whole App fold each time: 1,629 of the 1,669 statements of the portal's Task Nodes page. The gate
 * already takes a per-list batch (`MemoryRecordReadBatch`, what `Query.memories` hands it); a query's nested records now
 * share one. No rule is added: the batch only keeps the gate's own lookups for the length of the request.
 *
 * Three limits, each of which falls back to the point gate:
 * - **A query only.** The request plugin makes the batch for a query; a mutation has none, so a write to a memory, a grant
 *   or a membership is never followed by an answer taken before it.
 * - **A caller with a user only.** For a pure App key or a userless run the point gate also admits a PUBLIC memory that is
 *   NAMED (ruling 0114 B, #3306), which the list form of the gate does not enumerate. Their answers differ, so that
 *   caller keeps the point gate.
 * - **The context it was made for only.** A copy of the context (a transaction's, an uncached one) is another object:
 *   the batch's lookups were built from the first, and the gate must not answer one context from another's.
 *
 * A lookup that rejects (a database error) stays in the batch for the rest of the request, as the memories list keeps it.
 */
function nestedRecordBatch(ctx: ContextBase): MemoryRecordReadBatch | undefined {
  const held = ctx.memoryRecordBatchCache;
  return held && held.owner === ctx && ctx.userId ? held.batch : undefined;
}

/**
 * #2193 — a memory's RECORD as `Query.memory` would answer it to this caller:
 * the same full-row load, the same deleted check and the same
 * {@link canReadMemoryRecord}, so impersonation, App-key, run and session
 * scope match it by construction. Unreadable, deleted and missing are all
 * null (cor:api:140:03).
 *
 * For a nested entity field such as `Node.memory` (cor:acl:110): the parent
 * that admitted the node authorized the NODE, by its own rule, and never the
 * memory record. Memoized per memory under a `*Cache` key, so a node list
 * loads and gates each distinct memory once and `withoutRequestCaches` strips
 * the memo like the others. #7093: in a query the gate's lookups are shared by the
 * request's memories as well ({@link nestedRecordBatch}).
 */
export function loadReadableMemoryRecord(ctx: ContextBase, memoryId: string): Promise<unknown | null> {
  const cache = (ctx.memoryRecordCache ??= new Map<string, Promise<unknown | null>>());
  let pending = cache.get(memoryId);
  if (!pending) {
    pending = (async () => {
      const memory = await ctx.db.memory.findUnique({ where: { id: memoryId }, include: MEMORY_INCLUDE });
      if (!memory || memory.deletedAt) return null;
      return (await canReadMemoryRecord(ctx, memory, nestedRecordBatch(ctx))) ? memory : null;
    })();
    cache.set(memoryId, pending);
  }
  return pending;
}

// The ordering moved to src/lib/auth/orgRole.ts (#1196): this module imports
// from src/mcp/access-control.ts, so the MCP layer could not import the
// threshold back without a cycle and had to restate it. Re-exported so existing
// importers are unchanged (the `mentionTokenOf` precedent).
export { ROLE_ORDER };

// #6153: the platform-role predicates moved to `auth/lib/auth/platformRole.ts`; re-exported so existing importers are unchanged.
export { requireRole, isPlatformAdmin, mayWriteLedger, holdsBillingRole, mayAdministerOwnerLimits };

/**
 * Validate an edge-condition payload at GraphQL save-time. Throws a
 * GraphQLError with the contract's named extension codes on failure.
 * See specs/001-edge-condition-spec/contracts/graphql-edge-condition.md.
 */
export function throwOnInvalidCondition(condition: unknown): void {
  const result = validateEdgeCondition(condition);
  if (result.ok) return;
  const err: EvaluationError = result.error;
  throw new GraphQLError(err.message, {
    extensions: {
      code: 'INVALID_EDGE_CONDITION',
      reason: err.code,
      detail: err.detail,
    },
  });
}

// Lives in `core/lib/edge-conditions/throwOnInvalidEntryCondition.ts`, so the MCP error boundary can use it without this
// file's graph (#8004).
export { throwOnInvalidEntryCondition } from '../../../lib/edge-conditions/throwOnInvalidEntryCondition.js';

/**
 * Validate any extraction-spec arrays carried inside a node-data payload.
 * Rejects writes that try to land an extraction under
 * `message.data.exception(s)` (reserved per spec FR-013 for the future
 * agent-exceptions feature).
 */
export function throwOnReservedExtractionSpec(data: unknown): void {
  const result = validateNodeDataExtractionSpecs(data);
  if (result.ok) return;
  const err: EvaluationError = result.error;
  throw new GraphQLError(err.message, {
    extensions: {
      code: 'INVALID_EXTRACTION_SPEC',
      reason: err.code,
      detail: err.detail,
    },
  });
}

// #6153: `requireOrgRole` moved to `auth/lib/auth/requireOrgRole.ts`; re-exported so existing importers are unchanged.
export { requireOrgRole };

/**
 * Owner-or-org access gate for an entity that may be **user-owned** or
 * **org-owned** (spec 047: App / Agent / Memory carry
 * `organizationId`-XOR-`ownerUserId`). The keystone gate that replaces bare
 * `requireOrgRole(ctx, entity.organizationId, role)` on those entities so a
 * user-owned row is authorized by its owner, not by an org role.
 *
 *   - Platform ADMIN/OWNER: bypass only for org-owned entities. Memory
 *     personal/private strict ownership is handled by
 *     `requireMemoryManageAccess`, not by this tenant-only helper.
 *   - `ownerUserId` set (user-owned): owner-only — `ctx.userId === ownerUserId`;
 *     no org-role path, and the `required` role is moot (the owner has full
 *     authority over their own entity).
 *   - else `organizationId` set (org-owned): delegate to `requireOrgRole`.
 *
 * The XOR CHECK guarantees exactly one is set; a row with neither is denied
 * defensively. Throws `Forbidden` on denial (mirrors `requireOrgRole`).
 */
export async function requireOwnerOrOrgRole(
  ctx: ContextBase,
  entity: { organizationId: string | null; ownerUserId: string | null },
  required: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER',
): Promise<void> {
  // spec 047 (Holger 2026-07-14): a user-owned entity is STRICTLY owner-only —
  // NO platform-admin bypass, consistent with personal/private strict ownership
  // (cor:acl:010:02). The owner check runs BEFORE the admin/org path.
  if (entity.ownerUserId !== null) {
    // Impersonation: user-owned entities are identity-scoped — the target
    // owning it does NOT admit the impersonated (shared-org-only) session.
    if (ctx.impersonation) throw authorizationDenied();
    if (ctx.userId && ctx.userId === entity.ownerUserId) return;
    throw authorizationDenied();
  }
  if (isPlatformAdmin(ctx)) return;
  if (entity.organizationId !== null) {
    await requireOrgRole(ctx, entity.organizationId, required);
    return;
  }
  throw authorizationDenied();
}

/**
 * #5014 (Billing A6): may this caller read ONE PERSON's money records (their credit ledger), and which person is it?
 * Resolves `userRef` (cor:api:140:01: an id, a handle or a `hrn:user:` URN) and returns the user id. Admits the person
 * themselves in an ordinary user session, and a platform ADMIN/OWNER (hrn:node:hadronmemory.com:specs:cor:acl:100:03,
 * Proposed access notes of cor:api:010:01, ruling 3). Everyone else is refused with the one `FORBIDDEN`, and a caller who
 * is not a platform admin gets that SAME answer whether the named person exists, so the refusal is no user-existence
 * oracle (cor:api:140:02). A platform admin, for whom nothing is concealed, gets the typed not-found for a missing
 * person, and may name a soft-deleted one (their entries are kept, cor:dmo:170:08, so a dispute after deletion can still
 * be answered; ruling 4).
 *
 * Why this is NOT `requireOwnerOrOrgRole`: that gate is strictly owner-only for a user-owned entity, with no
 * platform-admin arm (spec 047). A ledger is a money record an operator must read for refunds and disputes; it holds no
 * content. A7a's `ownerLimits(userRef:)` and A13's `aiSpend(userRef:)` reuse this rule.
 *
 * Judged on the CREDENTIAL, before the ref is resolved: an impersonated session (the target's identity does not admit
 * the shared-org-only support session, cor:acl:100:03) and an App key (acts for an App, never for a person, even when its
 * context carries a userId) are refused first, so neither learns anything from the lookup.
 */
export async function requirePersonRecordRead(ctx: Context, userRef: string): Promise<string> {
  if (ctx.impersonation || ctx.appKeyId || ctx.appId) throw authorizationDenied();
  const admin = isPlatformAdmin(ctx);
  let id: string;
  try {
    ({ id } = await resolveUserRef(ctx.db, userRef, { includeDeleted: admin }));
  } catch (e) {
    if (e instanceof UserNotFoundError && !admin) throw authorizationDenied();
    throw e;
  }
  if (admin || isStrictOwner(ctx, id)) return id;
  throw authorizationDenied();
}

/**
 * The Agent-management gate (#1787, cor:dmo:050:13 — Holger, team chat #8895:
 * "we have to be able to shut down a rogue agent"). Whatever an org's
 * ADMIN/OWNER may do to an org-owned Agent, a platform ADMIN/OWNER may do to
 * a USER-owned one: read it (definition and prompt), update it, delete it.
 * One shared predicate every Agent caller of {@link requireOwnerOrOrgRole}
 * goes through — the arm is not re-derived per resolver. Everything else
 * keeps the tenant gate's shape: the owner and org arms unchanged,
 * org-owned behavior unchanged (platform admins already pass
 * requireOrgRole's bypass), and impersonation gains nothing (identity-scoped
 * like the owner arm it extends).
 *
 * NOT routed through here: the decrypted AI-config read (`resolveAIConfig`'s
 * user-owned arm) — a user's own provider key on their
 * own Agent is a user-owned credential and stays owner-only (Holger #8075,
 * the same split Ada ruled for Apps on #1734 at #9051: manage yes, read the
 * key no). Set/clear of the config IS management and uses this gate.
 */
export async function requireAgentAccess(
  ctx: ContextBase,
  agent: { organizationId: string | null; ownerUserId: string | null },
  required: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER',
): Promise<void> {
  if (agent.ownerUserId !== null && !ctx.impersonation && isPlatformAdmin(ctx)) return;
  return requireOwnerOrOrgRole(ctx, agent, required);
}

/**
 * #6114: does the caller pass `updateAgent`'s gate on this Agent (`requireAgentAccess(..., 'ADMIN')`)? The same gate as a
 * boolean, for a READ that shows a manager-only setting (the weight expression) and answers null to anyone else, so the
 * reader and the writer cannot drift. Only an authorization refusal is a false; any other failure propagates.
 * A worker session's credential is false (security review P3): `createAgent` and `updateAgent` are not on its surface
 * (`WORKER_CREDENTIAL_SURFACE`), so it cannot write the setting and does not read it either.
 */
export async function passesAgentManageGate(
  ctx: ContextBase & { workerCredential?: unknown },
  agent: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  if (ctx.workerCredential) return false;
  try {
    await requireAgentAccess(ctx, agent, 'ADMIN');
    return true;
  } catch (e) {
    if (e instanceof GraphQLError && (e.extensions?.code === 'FORBIDDEN' || e.extensions?.code === 'UNAUTHENTICATED')) return false;
    throw e;
  }
}

/**
 * The gate half of `resolveReadableAgentRef` (`platform/lib/auth/readableAgentRef.ts`), on a row the caller has
 * already read: a missing or retired row, or one the caller can't read (not
 * PUBLIC and no READER), throws `AgentNotFoundError(ref)`, by the same narrow
 * catch. For a surface that must serve a row read with its own shape (e.g.
 * `Query.agent`'s includes): gate THAT row, the one actually returned, never
 * an earlier read of it (Atilla's P2 on #1950: a visibility flip between two
 * reads would otherwise serve a row nobody authorized).
 */
export async function requireReadableAgent(
  ctx: ContextBase,
  agent: Pick<Agent, 'id' | 'visibility' | 'deletedAt' | 'organizationId' | 'ownerUserId'> | null,
  ref: string,
): Promise<void> {
  if (!agent || agent.deletedAt) throw new AgentNotFoundError(ref);
  if (!(await agentRowReadable(ctx, agent))) throw new AgentNotFoundError(ref);
}

/**
 * The visibility half of {@link requireReadableAgent}, as a boolean and with the row's `deletedAt` left to the caller: PUBLIC, or a READER
 * of the Agent (`requireAgentAccess`). The ONE predicate of "may this caller read this Agent's row", shared by the read gate and by the
 * projections that name an Agent (a node's author, a comment's author), which keep a retired Agent's name for its own readers.
 */
export async function agentRowReadable(
  ctx: ContextBase,
  agent: Pick<Agent, 'id' | 'visibility' | 'organizationId' | 'ownerUserId'>,
): Promise<boolean> {
  if (agent.visibility === 'PUBLIC') return true;
  try {
    await requireAgentAccess(ctx, agent, 'READER');
  } catch (e) {
    if (!(e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN')) throw e;
    return false;
  }
  // hadron-internal#203 (cor:dmo:050:12): a worker session's credential keeps only the Agents of its own App's owner, or
  // those installed in a live App of that owner; every other caller keeps the READER answer.
  return credentialReachesAgent(ctx.db, ctx, agent);
}

/**
 * Manage a Memory's settings and operational controls. Personal/private
 * memories have a strict owner in `userId` (cor:acl:010:02), independent of
 * the tenant owner in `ownerUserId`; every other class uses the tenant gate.
 */
export async function requireMemoryManageAccess(
  ctx: ContextBase,
  memory: {
    id: string;
    class: string;
    userId: string | null;
    organizationId: string | null;
    ownerUserId: string | null;
    userMemoryOfAgentId: string | null;
    createdBy: string | null;
    /** hadron-internal#272: a per-user holding is managed only while it has no App, as it is read only then (hadron-internal#141). */
    appId: string | null;
  },
  required: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER' = 'ADMIN',
): Promise<void> {
  // #1880 (S4): for a worker session's credential, managing a memory is judged as writing it (its reach); a READER-level
  // ask (seeing who may read it) as reading it.
  if (!(await credentialReaches(ctx.db, ctx, memory.id, required === 'READER' ? 'read' : 'write'))) throw authorizationDenied();
  if (memory.class === 'personal' || memory.class === 'private') {
    // hadron-internal#131 (cor:agt:010:01, #1719 R5a): no run reaches a private memory; an Agent's turn in a chat there happens live, in the
    // owner's own request. Every read and write gate already refuses the run there, so this one does too (a personal memory keeps the run's
    // authority within its App, cor:acl:040:02).
    if (memory.class === 'private' && isRunPrincipal(ctx)) throw authorizationDenied();
    if (!ctx.impersonation && ctx.userId && memory.userId === ctx.userId) return;
    throw authorizationDenied();
  }
  // hadron-internal#88: a per-user chat holding is managed by its creator alone, acting as themselves (the read rule's predicate: no
  // impersonated session, no run principal, no App key). No organisation role and no platform role reaches it through this gate (a
  // source and a push would publish it, a grant would serve it). Doors that do not call this gate (delete, the source-memory delete of a
  // merge) keep their own org-admin gates; a sweep of the other direct role checks is hadron-internal#89's residual (a private issue:
  // the tracker for the management-door class that #88 fixed through this gate).
  // hadron-internal#272: and only a holding with no App, as the read gates admit its creator only then (hadron-internal#141), so the creator
  // of an App-bound holding is refused here as there, whatever role they hold in the organisation.
  if (isUserHolding(memory) && !userHoldingCreatorMayManage(ctx, memory)) throw authorizationDenied();
  // #6961: a run holds the conjunction of its App's authority and its user's (cor:agt:010:01, cor:acl:040:02), and an App
  // that installs an Agent does not make its managers the Agent's managers (cor:dmo:050:13). The App has no right to
  // manage the Agent, so its run has none on the memory that holds the Agent's instructions, whoever it acts for: the
  // user's own authority there is theirs only signed in as themselves. This is the refusal `canManageAgentSystemMemory`
  // already gives a run on the write side. Only an Agent's definition memory: any other memory keeps the run's authority
  // (the same gate decides the ADMIN writer level of a role rule, `inAdminAudience`).
  if (memory.class === 'system' && isRunPrincipal(ctx) && await isAgentDefinitionRow(ctx.db, memory)) throw authorizationDenied();
  // #6715 (QMT A, QMX A; hrn:node:hadronmemory.com:specs:cor:dmo:050:13): managing the memory that holds an Agent's
  // instructions reaches the instructions themselves (a Git source and its token, a sync or a push, its visibility, its
  // owning organization), so the platform ADMIN/OWNER role admits no one to it: the caller is judged as the person they
  // are (a live ADMIN/OWNER of the owning organization keeps it). A person-owned Agent's memory never had a platform arm
  // (`requireOwnerOrOrgRole` is owner-only there), and a `system` row no live Agent points at keeps the arm, as the read
  // and write gates do. Jimmy's SECOND F2 on #6826.
  if (memory.class === 'system' && memory.ownerUserId === null && isPlatformAdmin(ctx) &&
      await isAgentDefinitionRow(ctx.db, memory)) {
    await requireOwnerOrOrgRole(withoutPlatformRole(ctx), memory, required);
    return;
  }
  await requireOwnerOrOrgRole(ctx, memory, required);
}

/**
 * Boolean form of {@link requireOwnerOrOrgRole} (graceful, no throw) — true for
 * a platform admin, the entity's user owner, or a live member of its owning org.
 * Mirrors `isOrgMemberOrAdmin` for user-or-org-owned entities. A user-owned
 * entity is strictly owner-only (no platform-admin bypass — see the throwing
 * form), so the owner check precedes the admin path.
 */
export async function isOwnerOrOrgMember(
  ctx: ContextBase,
  entity: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  // Impersonation: user-owned entities are identity-scoped and invisible.
  if (entity.ownerUserId !== null) {
    return !ctx.impersonation && !!ctx.userId && ctx.userId === entity.ownerUserId;
  }
  if (isPlatformAdmin(ctx)) return true;
  if (entity.organizationId !== null) return isOrgMemberOrAdmin(ctx, entity.organizationId);
  return false;
}

/**
 * The `AppMember.role` that MANAGES a user-owned App: "every member with the
 * owner role" has the App owner's rights on it (cor:dmo:050:12, Holger
 * #7790/#8130), except the AI configuration, which only the owning user holds.
 */
export const APP_OWNER_MEMBER_ROLE = 'owner';

/**
 * #5980: the ONE statement of "an organization's App whose organization is live" for the member arm (#5761 SEC10 P2-1: an
 * organization soft-delete does not cascade to its Apps). Says nothing about the App's own `deletedAt`: each caller does.
 */
export function liveOrgAppWhere(): Prisma.AppWhereInput {
  return { ownerUserId: null, organizationId: { not: null }, organization: { deletedAt: null } };
}

/**
 * #5761: does a real, non-impersonated user hold a CURRENT AppMember row (any role) on this live
 * ORGANIZATION's App of a live organization? ONE statement decides the live App, its live organization, its ownership class and
 * the membership together (the #2089 shape),
 * never a cached or token-carried role, so a deletion, demotion or removal committed before it refuses.
 */
export async function orgAppMemberRow(
  ctx: Context,
  app: { id: string; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  if (app.ownerUserId !== null || app.deletedAt) return false;
  if (ctx.impersonation || !ctx.userId) return false;
  const member = await ctx.db.appMember.findFirst({
    where: {
      appId: app.id,
      userId: ctx.userId,
      // SEC10 P2-1: a live organization too (an org soft-delete does not cascade to its Apps; isAppParticipant refuses it).
      app: { deletedAt: null, ...liveOrgAppWhere() },
    },
    select: { appId: true },
  });
  return member !== null;
}

/**
 * #5761 (Holger R1, 2026-11-30; cor:dmo:050:02, :04): is the caller a member (any role) of this live organization's App?
 * Admits to the App RECORD only; what an outside member then sees is {@link appViewIsMemberOnly}'s projection.
 */
export function isOrgAppMember(ctx: Context, app: { id: string; ownerUserId: string | null; deletedAt?: Date | null }): Promise<boolean> {
  return orgAppMemberRow(ctx, app);
}

/**
 * #5636 (Holger R1, 2026-11-30): is the caller a real, non-impersonated user holding a CURRENT AppMember row, of any role, on
 * this live USER-owned App? Same point query as {@link isUserOwnedAppOwnerMember} minus the role. Admits to the App RECORD
 * only; what a plain member then sees is {@link appViewIsMemberOnly}'s projection.
 */
export async function isUserOwnedAppMember(
  ctx: Context,
  app: { id: string; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  if (app.ownerUserId === null || app.deletedAt) return false;
  if (ctx.impersonation || !ctx.userId) return false;
  const member = await ctx.db.appMember.findFirst({
    where: { appId: app.id, userId: ctx.userId, app: { deletedAt: null, ownerUserId: { not: null } } },
    select: { appId: true },
  });
  return member !== null;
}

/**
 * #5965: how ONE read admitted an organization's App. The outcome of one admission statement for one returned object,
 * never a role to reuse: it is keyed on the App OBJECT that read returned (see {@link recordAppAdmission}), and it dies with it.
 */
export interface AppAdmission {
  /**
   * The arm that admitted: the platform role, the owning organization, or a member row of the App itself. A `member`
   * admission is of someone outside the organization, so no role on that row makes them a manager (cor:dmo:050:12).
   */
  via: 'platform' | 'organization' | 'member';
}

/**
 * The App READ gate (#2089, widened by #5636 and #5761): {@link requireOwnerOrOrgRole} plus the member arms, a member
 * (any role) of a user-owned App and a member (any role) of an organization's App. App-specific on purpose: the
 * generic helper also guards Agents, memories and the App's AI credentials,
 * which must stay owner-only.
 */
export async function requireAppRead(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<AppAdmission | undefined> {
  const admission = await holderAppRead(ctx, app);
  // hadron-internal#202 (cor:dmo:050:12): a caller the credential rule narrows keeps only the Apps it reaches; it is
  // refused with the denial an outsider gets, so the refusal says nothing the holder's arms would not.
  if (!(await credentialReachesApp(ctx.db, ctx, app))) throw authorizationDenied();
  return admission;
}

/** {@link requireAppRead}'s holder arms, before the credential rule narrows them. */
async function holderAppRead(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<AppAdmission | undefined> {
  if (app.ownerUserId !== null && ctx.userId !== app.ownerUserId && (await isUserOwnedAppMember(ctx, app))) return undefined;
  if (app.ownerUserId !== null) return requireOwnerOrOrgRole(ctx, app, 'READER').then(() => undefined);
  // #5761 (R1, cor:dmo:050:04): a member of an organization's App reads it whether or not they are in the organization.
  // The organization's own arm decides FIRST, unchanged, so every caller it admits is admitted as before at no extra
  // statement (the #3459 ceilings). Only ITS typed denial falls through to the member arm; a caller that arm refuses too
  // gets that same denial, rethrown byte-identical ({@link isAuthorizationDenial}), and any other error propagates untouched.
  try {
    await requireOwnerOrOrgRole(ctx, app, 'READER');
    // #5965: admitted by the organization's own arm (the platform role, or a live member of the organization): never member-only.
    return { via: isPlatformAdmin(ctx) ? 'platform' : 'organization' };
  } catch (denied) {
    if (!isAuthorizationDenial(denied)) throw denied;
    if (!(await isOrgAppMember(ctx, app))) throw denied;
    return { via: 'member' };
  }
}

/** Boolean form of {@link requireAppRead}. Mirrors {@link isOwnerOrOrgMember} plus the member arms (#5636, #5761). */
export async function canReadApp(
  ctx: Context,
  app: { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  const holderReads = (await isOwnerOrOrgMember(ctx, app)) || (await isUserOwnedAppMember(ctx, app)) || (await isOrgAppMember(ctx, app));
  // hadron-internal#202: narrowed as in {@link requireAppRead}.
  return holderReads && (await credentialReachesApp(ctx.db, ctx, app));
}

/**
 * Boolean form of the org-membership gate (`requireOrgRole` throws; this
 * returns a boolean). True for a platform ADMIN/OWNER, or a live (non-revoked)
 * member of `orgId` at any role. Used where no-access must degrade gracefully
 * rather than throw Forbidden — the Agent "who uses this agent" fields
 * (`appCount` / `orgGrants`) that are scoped to the agent's owning org (#551).
 * `findFirst` + `deletedAt: null` so a revoked membership no longer authorizes
 * (matches `requireOrgRole`).
 */
export async function isOrgMemberOrAdmin(ctx: ContextBase, orgId: string): Promise<boolean> {
  // Impersonation: only the session's shared org can admit (see requireOrgRole).
  if (ctx.impersonation && orgId !== ctx.impersonation.orgId) return false;
  if (isPlatformAdmin(ctx)) return true;
  if (!ctx.userId) return false;
  return isLiveMember(ctx, ctx.userId, orgId);
}

/** A current membership of `orgId`; a query operation reads the caller's memberships once (#6293). */
async function isLiveMember(ctx: ContextBase, userId: string, orgId: string): Promise<boolean> {
  if (ctx.membershipReadsCache) {
    const rows = await liveMembershipsOf(ctx.db, userId, ctx.impersonation?.orgId, ctx.membershipReadsCache);
    return rows.some((m) => m.organizationId === orgId);
  }
  return !!(await ctx.db.orgMember.findFirst({ where: { organizationId: orgId, userId, ...LIVE_ORG_MEMBERSHIP } }));
}


// ── Uniform find-many surface (#473) — Spec: cor:api:120 ───────────────

/**
 * #5062 (S4a of #2213) — the `take` of a bare list field that has no ceiling yet: omitted or null reads as the default of 20, a
 * negative limit reads as 0 (an empty list, like `clampListTake` and every `<field>Page` sibling), and anything else is
 * passed through, with NO upper bound (a ceiling needs client companions first, cor:api:120:04). Prisma reads a negative
 * `take` from the far end of the order, so an unguarded `limit ?? 20` returned the oldest rows.
 */
export function nonNegativeTake(limit?: number | null): number {
  return limit == null ? LIST_PAGE_DEFAULT : Math.max(0, limit);
}

/**
 * #2213 — size arguments of the `<field>Page` siblings (cor:api:120:04). An
 * omitted or null limit pages at 20; 0 is count-only (an empty page with the
 * real total); a negative limit is 0; a limit over 200 is served as 200, never a
 * refusal. A negative or omitted offset is 0. Same default as `clampListTake` since #2211.
 */
// #6153: pageArgs and pageEnvelope live in shared (auth's own type resolvers page with them); re-exported here so
// their callers keep this import path.
export { PAGE_ARGS_DEFAULT, PAGE_ARGS_MAX, pageArgs, pageEnvelope };

// `resolveOrgScope` is `auth`'s (`auth/lib/auth/orgScope.ts`, #6153); exported from here for the callers above `auth`.
export { resolveOrgScope } from '../../../../auth/lib/auth/orgScope.js';

// ── Memory access control ──────────────────────────────────────────────

// #6352: `granteeShareAccess` is core's lib (`lib/auth/granteeShareAccess.ts`), so the MCP gates ask the same predicate.
// It is NOT re-exported here (hadron-internal#150): a GraphQL door asks `granteeShareAccessFor` above, which carries the
// refusal, and `shareArmGuard150.test.ts` fails on any other non-MCP call of the raw predicate.

/**
 * The caller's APP-DERIVED memory ids for the node-content gate (#1092), memoized
 * per request.
 *
 * Delegates the reach question to the register's `appIdReach` (`getPrincipalAppMemoryAccess`, `platform`'s) — the one
 * predicate this and the MCP gate share, which enforces App scope, spec-047
 * strict ownership, and exclusion of personal/private folds for both. The
 * class filter below remains as defense in depth at this direct-enumeration
 * boundary.
 *
 * That filter is not defensive decoration. The MCP map is documented
 * personal-free, and when #1092 shipped NOTHING enforced the claim:
 * `addMemoryToAgent` rejected only class `system`, so an org ADMIN could attach
 * a `personal` memory as an agent memory item and it folded in. MCP survived
 * that because `canReadMemory` strict-gates personal/private ABOVE the map;
 * this gate has no such per-row check — its output becomes `memoryId IN (…)`
 * directly. Inheriting an invariant that the upstream does not enforce is how a
 * latent hole reaches a wider audience, and #1092 widened the audience.
 *
 * **#1101 has since closed that front door** — the attach gate now refuses
 * strict-owner classes outright. This filter STAYS anyway, and deliberately:
 *   - rows attached BEFORE that refusal existed are unaffected by it;
 *   - a read gate that depends on a write gate having done its job is one
 *     refactor away from being wrong, and this one guards a cross-tenant leak
 *     with five instances in three months behind it (#362 class);
 *   - it is one indexed predicate on a query this function already makes.
 * So do not delete it as now-redundant: "the writer prevents it" is an argument
 * about today's writers, and `AgentMemoryItem` gains one every few months.
 *
 * The filter is also what keeps this gate's own contract: `getAccessibleMemoryIds`
 * admits personal/private ONLY through its identity-scoped clauses (owner,
 * holdings, share grantee). Nothing App-derived may add to that set, EXCEPT the App's links for a pure key (#5185), which `getAccessibleMemoryIds` unions in after this filter through `src/modules/platform/lib/appMemoryLinks.ts`, the one judge of them.
 *
 * Both strict-owner axes live upstream as well (PR #1102 and #1260 reviews):
 * a map carrying rows the canonical point gate hard-denies is wrong for every
 * direct consumer, not just this one.
 */
async function appDerivedMemoryIds(ctx: ContextBase, isAsked: (id: string) => boolean): Promise<string[]> {
  const memo = (ctx.appDerivedMemoryIdCache ??= (async () => {
    const folded = [...(await memoryAccessRules().appIdReach.reach({ db: ctx.db, caller: ctx })).keys()];
    if (ctx.userId) folded.push(...await memoryAccessRules().workingMemoryReach.reach({ db: ctx.db, caller: ctx }));
    if (folded.length === 0) return [];
    const rows = await ctx.db.memory.findMany({
      where: {
        id: { in: folded },
        deletedAt: null,
        class: { notIn: ['personal', 'private'] as never },
      },
      select: { id: true },
    });
    return rows.map((m: { id: string }) => m.id);
  })());
  // A rejection is not an answer: drop it so a one-shot fold fault is not replayed (#1327).
  memo.catch(() => { if (ctx.appDerivedMemoryIdCache === memo) delete ctx.appDerivedMemoryIdCache; });
  const all = await memo;
  return all.filter(isAsked);
}

/**
 * #778 — personal memories shared WITH the caller (they are a grantee). Only `personal` is shareable, App personal memories
 * included (#5389, see granteeShareAccess). Org-owned shares are additionally membership-gated so a legacy/revoked cross-org
 * share can't admit a non-member — mirrors the create rule and keeps this node-read gate in lockstep with Query.memory.
 * #6561: only a share that has not ended. This path runs once per grant giver in a batch, so it reads the share's end time
 * with the row and asks the database clock only when one is set (keepLiveShared), never a round trip per call.
 * #6352: one fold for both of getAccessibleMemoryIds' user branches, the platform admin's and every other user's, and
 * the refusal half of MCP's principal rule in it (`refusedShareArm`, Rook's SECURITY P2): an impersonation, an App key, a
 * run, or a bound or refused session (a worker's call through its holder's key) gets no share, without a query. The
 * credential half stays MCP's: here a context the server builds for a person ({ db, userId, roles }) means that person.
 */
async function liveSharesWithCaller(ctx: ContextBase, scope: { id?: ReturnType<typeof memoryIdFilter> }): Promise<Array<{ id: string }>> {
  if (!ctx.userId || shareArmRefusedTo(ctx)) return [];
  const userId = ctx.userId!;
  const memberOrgIds = await getMemberOrgIds(ctx.db, userId, undefined, ctx.membershipReadsCache);
  const sharedCandidates = await ctx.db.memory.findMany({
    where: {
      ...scope,
      deletedAt: null,
      class: 'personal',
      shares: { some: { granteeId: userId } },
      OR: [{ organizationId: null }, { organizationId: { in: memberOrgIds } }],
    },
    select: { id: true, shares: { where: { granteeId: userId }, select: { endsAt: true } } },
  });
  return keepLiveShared(ctx.db, sharedCandidates);
}

/**
 * Returns the memory IDs accessible to the current caller: always a materialised list, never an "unrestricted"
 * sentinel (hrn:node:hadronmemory.com:specs:cor:acl:120:01, "A lens never grants"). A platform ADMIN/OWNER gets a
 * list too, which still leaves out another user's owner-owned memories. #3921 narrowed the type from
 * `string[] | null` once #3916 retired the operator principal, the last `return null`. A caller must not treat an
 * empty list or a missing value as read-all.
 *
 * The same-named `getAccessibleMemoryIds` in `src/modules/core/mcp/access-control.ts` is a different function, MCP's
 * gate. Since #7039 it too returns a list for every caller, through {@link filterReadableMemoryIds}.
 *
 * To ask about memories you already name, use {@link accessibleMemoryIdsAmong}: it answers the same rule without
 * building the whole set.
 *
 * With `onlyMemoryId` (the point form) a caller with no user is also admitted that memory when it is PUBLIC knowledge;
 * the full form admits one only when named in `publicTargetIds`.
 *
 * - Clients: memories from agent subscriptions only
 * - Users: memories from org memberships + cross-org subscriptions + public memories
 * - Unauthenticated: public memories only
 */
export async function getAccessibleMemoryIds(
  ctx: ContextBase,
  // Single-memory authorization (e.g. Query.memory(id:)) passes the target id
  // so every branch scopes its lookup to that one row — the result is `[id]`
  // or `[]`, with no enumeration of the whole accessible set (e.g. every PUBLIC
  // memory). The canonical predicates are unchanged, just narrowed, so a
  // scoped check stays in lockstep with the full-set node gate by construction.
  onlyMemoryId?: string,
  // #1349 — `excludeAppDerived` drops the App-participation fold from the USER
  // branch, leaving only the paths a user holds in their own right: ownership,
  // org membership, a share, a subscription, PUBLIC. Exactly one caller wants
  // this — the agent-attachment gate, which must not let a grant held through
  // one App be re-granted to another App's audience. Everywhere else the fold
  // is correct and the default keeps it.
  options?: { excludeAppDerived?: boolean; publicTargetIds?: readonly string[] },
): Promise<string[]> {
  return accessibleMemoryIdsWithin(
    ctx, onlyMemoryId, onlyMemoryId ? [onlyMemoryId] : (options?.publicTargetIds ?? []), options?.excludeAppDerived,
  );
}

/**
 * #7109: the set-limited access question, "of these memory ids, which may this caller read?". It answers exactly
 * the full set of {@link getAccessibleMemoryIds} restricted to the ids asked, without building that set.
 *
 * It follows the FULL form where the two forms differ: a caller with no user is admitted no PUBLIC knowledge memory
 * here (the full form admits one only when named in `publicTargetIds`, the point form admits the named id;
 * hrn:node:hadronmemory.com:specs:cor:acl:010:01 allows that read, and admitting it here would be a change of its own).
 * No caller has an "all" arm, a platform admin included (hrn:node:hadronmemory.com:specs:cor:acl:120:01).
 * Two things are still built whole and then narrowed: the App reach (memoized per request) and a bound session's ids.
 * The number of ids is not bounded here: each goes into the branch lookups' `IN` lists, so a caller that asks about
 * many must chunk them.
 */
export async function accessibleMemoryIdsAmong(ctx: Context, memoryIds: Iterable<string>): Promise<Set<string>> {
  const asked = [...new Set(memoryIds)].filter(Boolean);
  if (asked.length === 0) return new Set();
  const found = new Set(await accessibleMemoryIdsWithin(ctx, asked, []));
  return new Set(asked.filter((id) => found.has(id)));
}

/**
 * The one implementation behind both questions, so they cannot drift. `only` narrows every branch's lookup to those
 * memories (absent: the full set). `namedPublic` are the PUBLIC knowledge targets a caller with no user may be
 * admitted (0114 B).
 */
/**
 * #9041 (QGV = A, Holger 2026-12-14: a session confines, over MCP): a user's call bound to a session of App B reaches only what
 * App B reaches, as the MCP node tools already hold it (`strictOwnerCallAppId`, `core/mcp/access-control.ts`): the person's own
 * personal or private memory of App A is not reachable from it. The call-App rule is that one's, here for every GraphQL gate the
 * comment, object, scope-listing and signing tools go through.
 *
 * It narrows and never widens, and only the person's own such memory: a share, a pure App key (judged by `boundSessionReach`),
 * an impersonation and a run keep their own rules, and a call with no session is unchanged (an explicit reference to the
 * person's own memory of another App, ruling (c) of #1503, is allowed there).
 */
function userSessionConfines(ctx: ContextBase): boolean {
  return !!(ctx.userId && ctx.appId && ctx.sessionId && !ctx.impersonation && !isRunPrincipal(ctx)); // session-binding-sweep-ok: the USER shape (the opposite of the App-key shape that sweep guards); it only narrows
}

/** True if `memory` is the session user's own personal or private memory that belongs to an App other than the session's. */
async function outsideSessionApp(
  ctx: ContextBase,
  memory: { class: string; userId: string | null; appId: string | null; userMemoryOfAgentId: string | null },
  // A list passes the batched answer, so the App's installations are read once for all its legacy rows.
  legacyRowHeld: (userMemoryOfAgentId: string) => boolean | Promise<boolean> = (userMemoryOfAgentId) =>
    memoryAccessRules().strictOwnerHold.legacyRowHeld({ db: ctx.db, callAppId: ctx.appId!, userMemoryOfAgentId }),
): Promise<boolean> {
  if (!userSessionConfines(ctx) || (memory.class !== 'personal' && memory.class !== 'private') || !isStrictOwner(ctx, memory.userId)) return false;
  if (memory.appId !== null) return memory.appId !== ctx.appId;
  // A free-standing memory (no App, no Agent) is owner-only with no App scope; a legacy Agent-scoped row is the call App's
  // only when that App has the Agent installed.
  if (memory.userMemoryOfAgentId === null) return false;
  return !(await legacyRowHeld(memory.userMemoryOfAgentId));
}

/** `ids` without the session user's own memory of another App ({@link outsideSessionApp}); `ids` itself for any other caller. */
async function narrowToSessionApp(ctx: ContextBase, ids: string[]): Promise<string[]> {
  if (ids.length === 0 || !userSessionConfines(ctx)) return ids;
  const own = await ctx.db.memory.findMany({
    where: { id: { in: ids }, userId: ctx.userId, class: { in: ['personal', 'private'] }, deletedAt: null },
    select: { id: true, class: true, userId: true, appId: true, userMemoryOfAgentId: true },
  });
  const legacy = own.filter((row) => row.appId === null && row.userMemoryOfAgentId !== null);
  const held = legacy.length === 0 ? undefined : await memoryAccessRules().strictOwnerHold.batch({ db: ctx.db, appId: ctx.appId!, userId: ctx.userId!, rows: legacy });
  const out = new Set<string>();
  for (const row of own) if (await outsideSessionApp(ctx, row, held && ((agentId) => held.legacyRowHeld(agentId)))) out.add(row.id);
  return out.size === 0 ? ids : ids.filter((id) => !out.has(id));
}

async function accessibleMemoryIdsWithin(
  ctx: ContextBase,
  only: OnlyMemoryIds | undefined,
  namedPublic: readonly string[],
  excludeAppDerived?: boolean,
): Promise<string[]> {
  // #9074: after #9041's narrowing, the one refusal from the call's own session App (set by MCP code only; none for GraphQL).
  return withoutOtherAppOwnMemories(ctx.db, ctx, await narrowToSessionApp(ctx, await accessibleMemoryIdsBeforeSession(ctx, only, namedPublic, excludeAppDerived)));
}

async function accessibleMemoryIdsBeforeSession(
  ctx: ContextBase,
  only: OnlyMemoryIds | undefined,
  namedPublic: readonly string[],
  excludeAppDerived?: boolean,
): Promise<string[]> {
  const scope = only ? { id: memoryIdFilter(only) } : {};
  const asked = only ? (typeof only === 'string' ? [only] : [...only]) : undefined;
  const askedSet = asked && new Set(asked);
  const isAsked = (id: string): boolean => !askedSet || askedSet.has(id);
  const allAskedIn = (held: ReadonlySet<string>): boolean => asked !== undefined && asked.every((id) => held.has(id));
  // App Key with an active session — hard-isolate to the session's memory
  // plus the agent's system memory, with only the named PUBLIC-knowledge
  // exception below (0114 B). Other out-of-session IDs stay denied. This is the boundary for
  // multi-user agents — checked FIRST, so it can't be widened by an ADMIN role
  // riding on a session context.
  //
  // #945: the admissibility rule (which memory the session may actually reach)
  // lives in `sessionScopedMemoryIds` — ONE predicate shared with the MCP
  // node-search scope, which used to carry its own copy of this branch.
  //
  // #934: PURE App-key shape only (`!ctx.userId`) — user principals can now
  // carry a session binding too (the heartbeat attribution), and a hybrid
  // user+selection principal entering this branch would swap their user reach
  // for `sessionScopedMemoryIds`, which never consults the USER's rights: a
  // narrowing at best, a grant (a bound agent's system memory the user cannot
  // read) at worst. Same shape as `requireSessionWriteAccess`'s App branch
  // (#932) and the #967 narrow-never-grant rule.
  // hadron-internal#122 (cor:aut:020:02): a pure App key that named a session whose binding was refused (ended, dormant,
  // expired, unknown, another App's) reaches nothing, never what the key reaches bound to no session. The MCP twin is
  // `refusedKeyBinding` in `core/mcp/access-control.ts`; writes go through that gate (`requireMemoryWriteAccess`).
  if (refusedPureKeyBinding(ctx)) return [];
  if (ctx.appId && ctx.sessionId && !ctx.userId) {
    // #6153 S5: the register's `boundSessionReach` (it replaces: the session's ids are this branch's answer).
    const ids = await memoryAccessRules().boundSessionReach.ids({ db: ctx.db, appId: ctx.appId, sessionId: ctx.sessionId, caller: ctx });
    const scoped = ids.filter(isAsked);
    // 0114 B: admit only explicitly named PUBLIC targets, never enumerate PUBLIC memories.
    if (!readsPublicKnowledgeWithoutUser(ctx)) return scoped;
    return [...new Set([...scoped, ...await publicKnowledgeAmong(ctx.db, namedPublic)])];
  }

  // Platform ADMIN/OWNER: broad access EXCEPT another user's owner-owned
  // personal/private memory. 034-memory-class-access: we return an explicit id
  // list (not `null` = "no filter") so the owner-only carve-out flows through
  // every node read surface (memoryAccessFilter / nodeSearch) — otherwise an
  // operator could read another user's private memory's nodes.
  if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) {
    // #8991 (cor:acl:010:01): the filter below also drops the team space and install memory of a person's App the caller is a
    // member of; they come back as candidates in the same query and the row gate judges them (an admin who is no member gets none).
    const memberArm = memberAppSpaceWhere(ctx);
    const foreign = foreignIdentityScopedMemoryFilter(ctx.userId);
    const all = await ctx.db.memory.findMany({
      // #1217 — one predicate shared with MCP browse/task discovery and both global-search slices. The strict owner of
      // personal/private is userId; ownerUserId is only authoritative for the other classes.
      // #9051, #9307: the exclusion is a member of `AND`, next to any `AND` that `scope` carries, so a clause of `scope`'s
      // (an `OR` or an `AND`) is narrowed by this arm, never overwritten.
      where: adminCandidateWhere(scope, memberArm ? { OR: [{ NOT: foreign }, memberArm] } : { NOT: foreign }),
      select: { id: true },
    });
    const workerIds = (await memoryAccessRules().workingMemoryReach.reach({ db: ctx.db, caller: ctx, onlyIds: asked }))
      .filter(isAsked);
    const candidates = [...new Set([...all.map((memory) => memory.id), ...workerIds])];
    const readable = await filterReadableMemoryIds(ctx.db, ctx, candidates);
    // #6352 (Colin's QA F1 on #6774): the filter above leaves out other people's personal memories, so a share with this
    // caller comes in here exactly as in the branch for every other user (`liveSharesWithCaller`); without it an admin
    // grantee's findNodes, and the MCP find and search tools that delegate to it, left out a share they may read.
    // Who gets a share is the helper's (`refusedShareArm`): an impersonation, a run, a bound or refused session gets none.
    // The fold only adds, so a point read that already admits its one memory skips it (#6715's cost pin: a manager's
    // point read stays well under one access map).
    const kept = candidates.filter((id) => readable.has(id));
    if (allAskedIn(new Set(kept))) return kept;
    const shared = (await liveSharesWithCaller(ctx, scope)).map((m) => m.id);
    return [...new Set([...kept, ...shared])];
  }

  // App Key without an active session — the App's installed-agent reach:
  // its agent's system memory + linked memories, via the SAME predicate the
  // MCP read gates use (`getAppMemoryAccess`). This branch returned [] from
  // its pre-App-rename origin ("management-only context, no memory access") —
  // written when App keys had no GraphQL node reads at all. Once the MCP
  // search tools started delegating to Query.findNodes (#403), that stance
  // made this the one gate that disagreed with the MCP layer: the same key
  // could read every node via amalit_get_node / amalit_list_nodes but every
  // findNodes-backed search intersected to empty (amalit_find_nodes returned
  // "No nodes found" for all queries, survey mode included). One predicate,
  // shared — the sessionScopedMemoryIds lesson (#945) again.
  // #1092: this is a RETURN only for a principal whose entire reach IS the App
  // — a pure App key, or an impersonated context (whose identity-scoped reach is
  // deliberately dropped, #876 class, and whose behaviour this change leaves
  // exactly as it was). A HYBRID user+selection caller — the shape every MCP
  // tool builds once its user has an active App — falls THROUGH to the user
  // branch, which unions this fold with the user's own reach.
  //
  // Returning here for a hybrid caller was a silent narrowing: an org member who
  // selected an App lost their ORG memories from `findNodes`, while
  // `amalit_get_node` on a node in one still succeeded (MCP's `getMemoryAccess`
  // unions the App fold with `getOrgReadableMemoryIds`). A selection FOCUSES a
  // request; it never narrows what its driver may read (`cor:acl:020:03`).
  if (ctx.appId && (!ctx.userId || ctx.impersonation)) {
    // #1003: `callerUserId` gates only the App team-space fold — a user-owned
    // App's team space is owner-only, so a co-member must not receive it. A pure
    // App key passes null and acts for the App itself.
    //
    // Routed through `appDerivedMemoryIds` (#1092) for its STRICT-OWNER filter,
    // which this branch never had. Measured on the unmodified branch: an org
    // ADMIN may attach a `personal` memory as an agent memory item
    // (`addMemoryToAgent` rejects only class `system`), and this gate then
    // returned it to a pure App key — while MCP's `canReadMemory` refused the
    // same principal the same row. A pre-existing leak rather than one #1092
    // introduced, closed here because it is the same fold three lines away and
    // is now proven constructible. #1101 is the real fix — the ATTACH gate
    // should refuse a strict-owner class; this is the read gate that must not
    // depend on it having done so.
    // A principal whose ONLY reach is App-derived holds nothing in its own
    // right, so an attachment gate asking "what does this caller hold?" gets
    // the empty set rather than that App's fold (#1349).
    if (excludeAppDerived) return [];
    // #5321 (cor:acl:140:02, cor:agt:010:01): plus what the App's read grants let a pure key (holding grant:read) or a userless
    // run read, judged at use by the one judge MCP shares. An attachment adds nothing (cor:dmo:060:22).
    const derived = [...new Set([
      ...await appDerivedMemoryIds(ctx, isAsked),
      ...await memoryAccessRules().personalKeyReach.reach({ db: ctx.db, caller: ctx, onlyId: only }),
      ...await memoryAccessRules().readGrantReach.reach({ db: ctx.db, caller: ctx, onlyIds: asked }),
    ])];
    // #3306 / ruling 0104: a pure App key or userless run also reads PUBLIC knowledge (App-less, ownerless, live),
    // read-only. One shared predicate with the MCP point gate; reads only (no list surface returns these ids).
    if (!readsPublicKnowledgeWithoutUser(ctx)) return derived;
    // Named targets only, never a global lookup: a request that names no memory materializes no PUBLIC ids.
    if (namedPublic.length === 0) return derived;
    return [...new Set([...derived, ...await publicKnowledgeAmong(ctx.db, namedPublic)])];
  }

  // JWT user — org/public/subscription memories + owner-only personal/private
  // + the caller's own per-user holdings.
  if (ctx.userId) {
    // Org-visible (knowledge/group) + cross-org subscriptions + PUBLIC are
    // computed by the shared getOrgReadableMemoryIds helper so this gate and
    // the MCP gate (mcp/access-control.ts getMemoryAccess) stay in lockstep —
    // a freshly-onboarded org member must see the same org memories over MCP
    // as in the portal (the 2026-06-13 Micromentor onboarding incident).
    // 035-visibility-enum-cleanup rationale for `class IN (knowledge, group)`
    // (app/system reached via AppMember/the agent surface, not this node
    // query) now lives in that helper's header.
    const orgPublicIds = await getOrgReadableMemoryIds(ctx.db, ctx.userId, {
      onlyMemoryId: only,
      restrictToOrgId: ctx.impersonation?.orgId,
      memo: ctx.membershipReadsCache,
    });
    // Impersonation: the identity-scoped clauses below (personal/private,
    // per-user holdings, user-owned, shares) are all dropped — the shared-org
    // scope admits ONLY the org/public/subscription set computed above.
    if (ctx.impersonation) return orgPublicIds;
    // Identity-scoped clauses stay local — owner-only, not org-wide:
    //   - 034: owner-owned personal/private memories (only the owner).
    //   - the caller's own per-user "holding" memories (userMemoryOfAgentId
    //     set — e.g. the startChat no-App knowledge downgrade), gated on
    //     creator identity (mirrors the chathistory-knowledge-class-auth-gap
    //     finding).
    const ownAndHoldings = await ctx.db.memory.findMany({
      where: {
        ...scope,
        deletedAt: null,
        OR: [
          { class: { in: ['personal', 'private'] as any }, userId: ctx.userId },
          // hadron-internal#88: a run principal carrying the creator's id does not read a holding by virtue of it.
          ...(isRunPrincipal(ctx) ? [] : [{ class: 'knowledge' as const, appId: null, userMemoryOfAgentId: { not: null }, createdBy: ctx.userId }]),
          // spec 047: a user-owned memory is readable ONLY by its owner.
          //
          // NON-personal classes, for the reason MCP's `getMemoryAccess` states
          // as "the map is personal-free by design" — and this copy did not have
          // it (found reviewing PR #1215, @codex on the sibling clause in
          // `Query.memories`). The two owner columns are independent and no
          // constraint ties them, so `ownerUserId = A, userId = B` is a legal
          // personal row; `canReadMemory` and `canReadMemoryRecord` both branch
          // on personal/private FIRST and admit only `userId`, so an
          // unrestricted clause here put B's personal memory into A's
          // node-enumeration set — the NODE CONTENTS, which is strictly worse
          // than the record metadata the list exposed.
          //
          // User-owned Apps routinely have ownerUserId != userId on member
          // holdings. The App owner owns the tenant namespace, not the member's
          // private content. Only the strict userId owner arm may admit those
          // rows, independent of historical production counts.
          // #2044: not an install memory — that kind has its own audience below, so
          // a user-owned App's owner keeps no blanket read once the App is deleted.
          { class: { notIn: ['personal', 'private'] as any }, ownerUserId: ctx.userId, isInstallMemory: false },
        ],
      },
      select: { id: true },
    });
    const sharedWithMe = await liveSharesWithCaller(ctx, scope);
    const accessibleIds = new Set(orgPublicIds);
    for (const g of ownAndHoldings as { id: string }[]) accessibleIds.add(g.id);
    for (const g of sharedWithMe as { id: string }[]) accessibleIds.add(g.id);
    // #1092 — the APP-derived half, through the SAME predicate the MCP gate
    // uses, for the same reason getOrgReadableMemoryIds is shared: the two
    // surfaces answer one question and a second copy is how they drifted. This
    // branch had no App arm at all, so an external AppMember (an AppMember with
    // no org role — the supported B2C shape) was admitted to the App's memories
    // by `Query.memory` (#982), by `appNodes` (#1070) and by MCP's point read,
    // and got NOTHING from `findNodes` scoped to those same memories. Its
    // user-visible face was `Edge.source`/`Edge.target` resolving to null for
    // endpoints the same response had just authorized (PR #1093, Codex P2) —
    // a rule that quietly nulls authorized data is not a narrower scope, it is
    // a wrong answer.
    //
    // No new AUDIENCE is created here. `cor:acl:010:01` already states the
    // team space's audience as App PARTICIPATION and names no narrower
    // enumeration audience, so the absent branch was an incomplete
    // implementation of a stated rule, not a decision to enumerate less. What
    // changes is that material already readable BY URN becomes FINDABLE.
    //
    // Skipped when a SCOPED check has already admitted the target: the fold
    // cannot change an answer that is already `true`, and skipping it keeps the
    // common point-read (an org member reading their own org memory) at exactly
    // its previous query cost. The fold is several queries per App and this gate
    // runs on nearly every read surface, so the shortcut is worth stating.
    if (!excludeAppDerived && !allAskedIn(accessibleIds)) {
      for (const id of await appDerivedMemoryIds(ctx, isAsked)) accessibleIds.add(id);
    }
    // #2044: install memories — content for the live App's participants only.
    if (!excludeAppDerived) {
      for (const id of await memoryAccessRules().installedRow.readable({ db: ctx.db, caller: ctx, onlyIds: asked })) {
        if (isAsked(id)) accessibleIds.add(id);
      }
    }
    if (isRunPrincipal(ctx)) {
      const privateCandidates = await ctx.db.memory.findMany({ where: { id: { in: [...accessibleIds] }, class: 'private' }, select: { id: true } });
      const readable = await filterReadableMemoryIds(ctx.db, ctx, privateCandidates.map(m => m.id));
      for (const m of privateCandidates) if (!readable.has(m.id)) accessibleIds.delete(m.id);
    }
    // #1880 (S4): a worker session's credential keeps only what the register's `sessionCredentialReach` leaves it.
    return narrowToCredentialReach(ctx.db, ctx, [...accessibleIds], 'read');
  }

  // Unauthenticated — public memories only. #653: exclude app-scoped rows — an
  // app-scoped knowledge/group memory is App-internal even if its visibility was
  // changed to PUBLIC (mirrors getOrgReadableMemoryIds' PUBLIC clause).
  // #758: `ownerUserId: null` for the same reason as that clause — spec 047
  // makes a USER-owned memory owner-only regardless of visibility, and an
  // anonymous caller is never its owner. This branch is a SECOND copy of the
  // PUBLIC predicate, so it needs the guard independently of orgReadableMemory.
  const publicMemories = await ctx.db.memory.findMany({
    where: { ...scope, visibility: 'PUBLIC', appId: null, ownerUserId: null, deletedAt: null },
    select: { id: true },
  });
  return publicMemories.map((g) => g.id);
}

/** Prisma `where` clause that restricts nodes to accessible memories. */
export async function memoryAccessFilter(ctx: ContextBase): Promise<Record<string, unknown>> {
  const ids = await getAccessibleMemoryIds(ctx);
  return { memoryId: { in: ids } };
}

/**
 * Resolve a BARE LOC to a node the caller may read — the safe replacement for
 * `db.node.findFirst({ where: { loc } })` (#825).
 *
 * `Node.loc` is unique per MEMORY, not globally (`@@unique([loc, memoryId])`),
 * so an unscoped lookup silently returns an arbitrary tenant's node. Short
 * conventional locs collide heavily — `preflight` exists in five memories at
 * once — which is how usage rows came to be attributed to strangers' memories.
 *
 * Contract:
 *   - The candidate set is scoped by the SHARED read gate (`memoryAccessFilter`),
 *     so nothing outside the caller's readable set can ever be returned.
 *   - A loc that names nothing readable resolves to `null`. Denied and missing
 *     are indistinguishable, so a caller can't probe for existence.
 *   - An AMBIGUOUS loc — readable in more than one memory — also resolves to
 *     `null` rather than guessing. Silently picking one is the bug this exists
 *     to prevent; a caller that needs a specific node should name it by PK or
 *     fully-qualified URN (`resolveNodeRef`), which is self-scoping.
 *   - A real node beats a link at the same loc, preserving the previous
 *     preference order.
 *
 * Prefer a PK or URN over a bare loc wherever the surface allows it. This
 * helper exists for the surfaces whose input shape is a loc and cannot change
 * without breaking their published contract.
 */
export async function resolveReadableNodeByLoc(
  ctx: Context,
  loc: string,
): Promise<{ id: string; memoryId: string } | null> {
  const access = await memoryAccessFilter(ctx);
  const candidates = await ctx.db.node.findMany({
    // loc-scope-ok: scoped by the shared read gate (memoryAccessFilter) on the
    // line below; ambiguity across readable memories resolves to null.
    where: { loc, deletedAt: null, ...access },
    select: { id: true, memoryId: true, isLink: true },
  });
  if (candidates.length === 0) return null;
  const real = candidates.filter((c) => !c.isLink);
  const pool = real.length > 0 ? real : candidates;
  // More than one readable match ⇒ genuinely ambiguous. Refuse to choose.
  if (pool.length > 1) return null;
  return { id: pool[0].id, memoryId: pool[0].memoryId };
}

// Note (PR-227 review, Gemini): a `deduplicateNodes` helper lived here
// pre-2026-06-02 to collapse rows by `(memoryId, loc)` and prefer the
// canonical (isLink=false) over the link variant. The schema's
// `@@unique([loc, memoryId])` on Node makes this a structural no-op
// for any direct `findMany` result — Prisma cannot return two rows for
// the same (memoryId, loc) pair, so the canonical-vs-link tiebreak
// never fires. The function was removed and call sites use the
// findMany result directly. Cross-memory same-loc preservation is
// pinned by src/test/integration/dedup-cross-memory-loc.test.ts so a
// future query shape that re-introduces row duplication (e.g. a UNION
// across memories) would surface there.

/**
 * hadron-internal#94: an app-class row that carries an organization App's id under another organization (the read fold's
 * comparison, `isAppTenantRow`). The platform-role shortcuts of {@link requireMemoryWriteAccess} skip it, so it reaches the
 * shared gate, which refuses it; a user-owned App matches by id (ruling B on #92), so its rows are never foreign here.
 */
function isForeignTenantAppRow(memory: { class: string; organizationId: string | null; app: { organizationId: string | null } | null }): boolean {
  return memory.class === 'app' && memory.app !== null && !isAppTenantRow(memory, memory.app);
}

/**
 * The GraphQL form of {@link isShareTakeOut}: every door that moves or merges content from one memory into another asks
 * it for the source, after the source's write check, and again inside its transaction where the write check is repeated.
 */
export async function refuseShareTakeOut(ctx: Pick<ContextBase, 'db' | 'userId'>, sourceMemoryId: string): Promise<void> {
  if (await isShareTakeOut(ctx.db, ctx.userId, sourceMemoryId)) throw forbiddenError(SHARE_TAKE_OUT_REFUSAL);
}

/**
 * Verify the caller has write access to a specific memory.
 *
 * #6383 (hrn:node:hadronmemory.com:specs:cor:dmo:010:04, ruling 0195): a SOFT-DELETED memory takes no writes, whoever
 * the caller is. Both paths refuse it with `memoryWriteForbidden()` before any arm below can return, the owner's and
 * the platform roles' included. That is the answer the concealing wrappers (`concealUnreadableNodeDenial` and the rest)
 * recognise: a soft-deleted memory is readable by nobody, so at the door a node of it answers exactly as a node that
 * does not exist (Vera's answer on #6383: not the person path's `P2025` for a missing id, which no wrapper conceals and
 * which surfaced as an internal error). The signer check (`mayWriteIn`,
 * hrn:node:hadronmemory.com:specs:cor:dmo:130:09) inherits it. A soft-deleted NODE in a live memory is not this gate's
 * question.
 *
 * Checks (most restrictive wins):
 * 0. The memory is live: a soft-deleted memory is refused to everyone (#6383, above), before any check below
 * 1. Global ADMIN/OWNER — allowed on a live memory (except for personal/private memories,
 *    where strict ownership applies per FR-016)
 * 2. App-keyed callers: write resolved by canWriteToMemory which folds
 *    AppAgent.role + AgentMemoryItem.role + AgentSubscription gates
 * 3. Users: app-class rows through the MCP shape/participation gate; other
 *    shared classes through their own membership, org, or subscription rules
 *
 * `destination` (#2484) is the node a create/update is about to write; it is what an App's write grant for its
 * userless runs is judged against, and no other caller passes it.
 */
export async function requireMemoryWriteAccess(ctx: ContextBase, memoryId: string, destination?: WriteDestination): Promise<void> {
  // #1880 (S4): a worker session's credential writes only within its reach, whichever arm below would admit the holder
  // (the install memory's own audience returns early, before the row write gate is asked).
  if (!(await credentialReaches(ctx.db, ctx, memoryId, 'write'))) throw memoryWriteForbidden();
  // App-keyed callers: delegate to the class-aware MCP gate. The ADMIN/OWNER
  // shortcut applies only to non-strict org memories. A platform-admin USER
  // with an active App still cannot write another user's personal/private
  // memory (#1492); ownerUserId is null on those org-anchored rows.
  if (ctx.appId) {
    // #6383: live rows only; a soft-deleted memory is refused here exactly as a missing one.
    const memory = await ctx.db.memory.findUnique({
      where: { id: memoryId, deletedAt: null },
      select: { id: true, ownerUserId: true, userId: true, class: true, appId: true, organizationId: true, installOfAgentId: true, isInstallMemory: true, userMemoryOfAgentId: true, createdBy: true, app: { select: { organizationId: true } } },
    });
    if (!memory) throw memoryWriteForbidden();
    // #2044: an install memory has its own write audience; no platform-role
    // shortcut below may reach it (a deleted App's memory takes no write at all).
    if (isInstallMemoryRow(memory)) {
      if ((await memoryAccessRules().installedRow.fencedAudience({ ctx, row: memory })).write) return;
      throw memoryWriteForbidden();
    }
    const strictOwner = memory.class === 'personal' || memory.class === 'private';
    // A strict owner's rights under App selection are decided by the shared
    // gate below, the same rule MCP applies (#1503, ruling (c)): an explicit
    // reference to the owner's memory in another App is evaluated as that App,
    // with isolation and the subscription check. An inline identity shortcut
    // here (#1500) let GraphQL drift from MCP, so there is no second copy.
    // hadron-internal#88: the platform role does not reach another user's chat holding (it would read it back).
    // hadron-internal#94: nor an app-class row outside its App's tenant; the shared gate below refuses it.
    // #6715 (QMX A, cor:dmo:050:13): nor an Agent's instructions (a `system` row a live Agent points at), whose writers
    // the shared gate decides (its managers). A `system` row no live Agent points at keeps the shortcut.
    if (!strictOwner && memory.ownerUserId === null && !isForeignUserHolding(memory, ctx.userId) &&
        !isForeignTenantAppRow(memory) &&
        !(ctx.appId && ctx.sessionId && !ctx.userId) &&
        (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) &&
        !await isAgentDefinitionRow(ctx.db, memory)) return;
    // A write always names its target: an explicit reference (#1503).
    // #2484: only the node write door names a destination, which is what lets an App's prefix-scoped write grant
    // answer for a userless run; every other write verb leaves it unset and never reaches that arm.
    if (await canWriteToMemory(ctx.db, ctx, memoryId, destination ? { ...EXPLICIT_REF, destination } : EXPLICIT_REF)) return;
    throw memoryWriteForbidden();
  }

  // JWT user path
  if (!ctx.userId) throw unauthenticatedError();

  const memory = await ctx.db.memory.findUniqueOrThrow({
    where: { id: memoryId },
    select: {
      id: true,
      organizationId: true,
      ownerUserId: true,
      userId: true,
      class: true,
      appId: true,
      userMemoryOfAgentId: true,
      createdBy: true,
      installOfAgentId: true,
      isInstallMemory: true,
      app: { select: { organizationId: true } },
      deletedAt: true,
    },
  });
  // #6383: a soft-deleted memory takes no writes, whoever the caller is; refused before any arm below returns.
  if (memory.deletedAt !== null) throw memoryWriteForbidden();

  // #2044: see the App-keyed branch above.
  if (isInstallMemoryRow(memory)) {
    if ((await memoryAccessRules().installedRow.fencedAudience({ ctx, row: memory })).write) return;
    throw memoryWriteForbidden();
  }

  // 034-memory-class-access: owner-owned personal/private memories are
  // owner-only to write — no ADMIN/OWNER bypass, no org-role path — EXCEPT a
  // #778 `writer` MemoryShare grantee on a personal memory (private is never
  // shareable, so this only widens personal).
  if (memory.class === 'personal' || memory.class === 'private') {
    if (memory.class === 'private' && isRunPrincipal(ctx) && !await canWriteToMemory(ctx.db, ctx, memory.id)) throw memoryWriteForbidden();
    // #9074: nor is it written from a session of another App.
    if (isStrictOwner(ctx, memory.userId) && refusedBySessionApp(ctx, memory)) throw memoryWriteForbidden();
    if (isStrictOwner(ctx, memory.userId)) return;
    // hadron-internal#149: a context refused the share arm writes through no share; it is refused as anyone with none is.
    if (await granteeShareAccessFor(ctx, memory, { requireWrite: true })) return;
    throw memoryWriteForbidden();
  }

  // spec 047: user-owned non-strict memories are owner-only, with the narrow
  // cor:acl:010:01 exception for a Worker's current holder. This runs BEFORE
  // the ADMIN/OWNER bypass: a platform admin does not gain another user's
  // user-owned memory merely from that role.
  if (memory.ownerUserId !== null) {
    if (ctx.userId === memory.ownerUserId) return;
    if (memory.class === 'app' && await canWriteToMemory(ctx.db, ctx, memoryId)) return;
    // #2206 case 2: a user-owned Agent's system memory, by whoever manages the Agent (the shared predicate).
    if (memory.class === 'system' && await memoryAccessRules().definitionManagers.manages({ db: ctx.db, caller: ctx, memoryId })) return;
    throw memoryWriteForbidden();
  }

  // Non-personal/private, org-owned: global ADMIN/OWNER bypass, except another user's chat holding (hadron-internal#88:
  // it falls through to the creator-only holding rule below, which refuses it).
  // hadron-internal#94: nor an app-class row outside its App's tenant (it falls to the shared gate below, which refuses it).
  // #6715 (QMX A, cor:dmo:050:13): nor an Agent's instructions (a `system` row a live Agent points at): they are written
  // only by whoever manages the Agent, through the shared predicate below; the platform role is no such arm. A `system`
  // row no live Agent points at is nobody's instructions and keeps the shortcut.
  if (!isForeignUserHolding(memory, ctx.userId) && !isForeignTenantAppRow(memory) &&
      (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) &&
      !await isAgentDefinitionRow(ctx.db, memory)) return;

  // The app class contains team, Worker, and session rows with distinct
  // audiences. Use the same shape-aware gate as MCP rather than allowing a
  // blanket org-CONTRIBUTOR write below.
  if (memory.class === 'app') {
    if (await canWriteToMemory(ctx.db, ctx, memoryId)) return;
    throw memoryWriteForbidden();
  }

  // #653: an APP-SCOPED knowledge/group memory is App-internal — it must NOT be
  // writable via the org-member CONTRIBUTOR / cross-org-subscription grants
  // below (which key on organizationId, ignoring app_id). App-scoped write goes
  // through the App-key/agent path (canWriteToMemory via getAppMemoryAccess); a
  // JWT org contributor who isn't ADMIN gets no write here (codex review, #660).
  // #5027 (Holger R1): an App-scoped GROUP is written by its MemoryMember writers, so a group row falls through to
  // the shared writable set below, whose group arm is MemoryMember-only; the org and subscription arms keep
  // `appId: null` (knowledge only), so an org role still adds nothing.
  if (memory.appId !== null && memory.class === 'knowledge') {
    throw memoryWriteForbidden();
  }

  if (memory.organizationId === null) {
    throw memoryWriteForbidden();
  }

  // Identity-scoped records do not inherit shared org grants. Match the
  // existing creator-scoped read audience, with impersonation excluded.
  if (memory.class === 'knowledge' && memory.userMemoryOfAgentId !== null) {
    if (!ctx.impersonation && memory.createdBy === ctx.userId) return;
    throw memoryWriteForbidden();
  }

  // Definition authoring follows whoever manages the Agent (#2206, cor:dmo:050:13), through the one predicate MCP
  // shares: a live Agent's own system memory with matching tenant, never a class-only org-ADMIN shortcut (a system
  // row no live Agent points at is nobody's definition), and never the platform role (#6715). User-owned rows were
  // decided above.
  if (memory.class === 'system') {
    if (await memoryAccessRules().definitionManagers.manages({ db: ctx.db, caller: ctx, memoryId })) return;
    throw memoryWriteForbidden();
  }

  // One shared predicate for GraphQL and MCP: free-standing knowledge via
  // live org CONTRIBUTOR+, group via its MemoryMember writer/owner grant.
  if ((await getOrgWritableMemoryIds(ctx.db, ctx.userId, memoryId)).includes(memoryId)) return;

  // A subscription grants writes only to ordinary shared knowledge — the SAME
  // exported list the audit and getSubscribedWritableMemoryIds use, so the
  // writable class cannot drift between the copies. Group membership stays the
  // exclusive group-write arm (cor:acl:010:01).
  if ((SUBSCRIPTION_WRITE_CLASSES as readonly string[]).includes(memory.class) && memory.userMemoryOfAgentId === null) {
    const userOrgs = await ctx.db.orgMember.findMany({
      where: {
        userId: ctx.userId,
        ...LIVE_ORG_MEMBERSHIP,
        role: { in: ['CONTRIBUTOR', 'ADMIN', 'OWNER'] as any },
      },
      select: { organizationId: true },
    });
    for (const uo of userOrgs) {
      const memorySub = await ctx.db.memorySubscription.findUnique({
        where: { memoryId_organizationId: { memoryId, organizationId: uo.organizationId } },
      });
      if (memorySub && memorySub.deletedAt === null && (ROLE_ORDER[memorySub.role] ?? -1) >= ROLE_ORDER['CONTRIBUTOR']) return;
    }
  }

  throw memoryWriteForbidden();
}

/**
 * #606 — the non-throwing twin of `requireMemoryWriteAccess`: "would a write to this memory be refused for this caller?"
 * It RUNS the gate and maps only its own refusal to false, so it cannot drift from it (no branch is copied here). Any
 * other failure (a DB error, a missing row) propagates from here instead of reading as "cannot write"; the
 * `Memory.canWrite` field turns it into null (unknown) so one memory cannot null a list. A caller with no
 * identity at all (no user, no App) cannot write, which is the gate's own unauthenticated answer.
 *
 * NOT the raw gate answer: it answers the `Memory.canWrite` FIELD, so it is false for any read-only impersonation
 * session even where `requireMemoryWriteAccess` alone would allow the target. A caller that needs the gate's own
 * answer calls the gate. Its only caller is the field resolver.
 *
 * Memoised per request context: a list of N memories asks the gate once per distinct memory, and a memory that
 * appears twice in one response (list item and a nested copy) is answered once. The memo lives only on the request's
 * context object, so it is never shared across principals or requests.
 */
const memoryCanWriteMemo = new WeakMap<object, Map<string, Promise<boolean>>>();
export function canWriteMemoryRecord(ctx: Context, memoryId: string): Promise<boolean> {
  // A read-only impersonation session refuses every mutation but stopImpersonation (impersonationReadOnlyPlugin), so
  // no write to any memory would be allowed: the gate alone would say true, which is not what the field promises.
  if (isReadOnlyImpersonation(ctx)) return Promise.resolve(false);
  let perRequest = memoryCanWriteMemo.get(ctx);
  if (!perRequest) {
    perRequest = new Map();
    memoryCanWriteMemo.set(ctx, perRequest);
  }
  let answer = perRequest.get(memoryId);
  if (!answer) {
    answer = requireMemoryWriteAccess(ctx, memoryId).then(
      () => true,
      (err: unknown) => {
        if (isMemoryWriteRefusal(err)) return false;
        throw err;
      },
    );
    const memo = perRequest;
    memo.set(memoryId, answer);
    // A thrown (non-refusal) answer must not be remembered as the memory's answer.
    answer.catch(() => memo.delete(memoryId));
  }
  return answer;
}

/**
 * #606 — the errors `memoryWriteForbidden()` made. Classification is by IDENTITY (this set), never by the denial's
 * prose, so rewording the message cannot turn a refusal into a failure; every refusal the gate throws comes from
 * `memoryWriteForbidden()`.
 */
const memoryWriteRefusals = new WeakSet<object>();

/** True for the gate's own write refusal (made by `memoryWriteForbidden`) and for its no-identity answer. */
export function isMemoryWriteRefusal(err: unknown): boolean {
  if (!(err instanceof GraphQLError)) return false;
  return memoryWriteRefusals.has(err) || err.extensions?.code === 'UNAUTHENTICATED';
}

/**
 * The shared memory-write denial. Keep the established prose and GraphQL
 * partial-response transport, but make the authorization classification
 * explicit so Apollo does not report an ordinary denial as a server fault.
 */
export function memoryWriteForbidden(): GraphQLError {
  const err = new GraphQLError('Forbidden: no write access to this memory', {
    extensions: { code: 'FORBIDDEN' },
  });
  memoryWriteRefusals.add(err);
  return err;
}

export const MEMORY_INCLUDE = {
  // #2238: live rows only, matching ORG_INCLUDE.subscriptions.
  // #2557: the parent read authorized this Memory, but the non-null nested
  // MemorySubscription.memory still needs its full row for GraphQL resolution.
  subscriptions: { where: { deletedAt: null }, include: { memory: true, organization: true }, orderBy: { createdAt: 'asc' as const } },
};

/** #8736: a linked memory that is live: not deleted, and not owned by a soft-deleted organization (cor:api:140:03). */
export { AGENT_LINK_MEMORY_LIVE };

export const AGENT_INCLUDE = {
  memoryItems: {
    // #8736: a memory of a soft-deleted organization is left out too, in this filter and not on a loaded row: a nested include
    // costs the list a statement of its own, and #6293 holds the organizations list to its budget. A relation filter is a join.
    where: { deletedAt: null, memory: AGENT_LINK_MEMORY_LIVE },
    include: { memory: true },
    // #6666: a total order; the rows had none.
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  },
};

export const ORG_INCLUDE = {
  // `auth`'s own part: what its doors preload with an organization (#6153, `auth/api/graphql/schema/orgInclude.ts`).
  ...ORG_OWN_INCLUDE,
  // User memories (per-user, per-agent) and agent system memories are
  // excluded from the org memories listing. User memories live in a
  // separate "Users" view; system memories are surfaced through the
  // agent detail page. This keeps the main memory list focused on
  // regular knowledge memories.
  memories: {
    where: {
      deletedAt: null,
      userMemoryOfAgentId: null,
      // #653: an app-scoped knowledge/group memory is App-internal, not an "org
      // memory" — keep it out of the org's main list (surfaced via the App).
      appId: null,
      // 034-memory-class-access: owner-owned personal/private are never "org
      // memories" — they're owner-only and surfaced via the owner's own views.
      // 035-visibility-enum-cleanup: system memories (was `type !=
      // AGENT_SYSTEM`) are excluded by class — surfaced via the agent surface.
      class: { notIn: ['personal', 'private', 'system'] as any },
    },
    include: MEMORY_INCLUDE,
    orderBy: { name: 'asc' as const },
  },
  agents: { where: { deletedAt: null }, include: AGENT_INCLUDE, orderBy: { name: 'asc' as const } },
  // 023-app-shape Phase 2b: App↔Agent moved from direct FK to the
  // AppAgent N:M join. Eager-load the AppAgent rows (with each Agent's
  // memoryItems) so the GraphQL `App.agent` / `App.agents` /
  // `App.installedAgentUrn` field resolvers can compute their result
  // without re-querying. #8875: the primary Agent of the legacy
  // single-Agent reads is the row of the App's main Agent (`mainAgentId`), not the first row.
  apps: {
    where: { deletedAt: null },
    include: {
      keys: { where: { revokedAt: null } },
      appAgents: {
        orderBy: { createdAt: 'asc' as const },
        include: { agent: { include: AGENT_INCLUDE } },
      },
    },
    orderBy: { name: 'asc' as const },
  },
  // #2566: a memory soft-delete does not tombstone its subscriptions, and the platform-admin
  // read shortcut leaves the memory tombstone to callers, so exclude deleted memories here
  // (the lazy Organization.subscriptions path reuses this where).
  subscriptions: { where: { deletedAt: null, memory: { deletedAt: null } }, include: { memory: true, organization: true }, orderBy: { createdAt: 'asc' as const } },
  // No exchangeConnections here: Organization.exchangeConnections resolves
  // through listOrgExchangeConnections, never from an eager row (hadron-internal#18).
};

// 023-app-shape Phase 2b: APP_INCLUDE eager-loads the AppAgent rows
// (with each Agent's memoryItems) so the GraphQL `App.agent` /
// `App.agents` / `App.installedAgentUrn` field resolvers can compute
// their result without re-querying. The legacy `agent: { ... }` key
// is gone because the direct FK was dropped. #8875 (#6382 W2): consumers
// that need the "primary" Agent read the App's main Agent: the row of
// `mainAgentId` among the eager appAgents (readPrimaryAppAgent) or
// `getPrimaryAgent` / `getPrimaryAgentId`, never the first appAgents row.
export const APP_INCLUDE = {
  keys: { where: { revokedAt: null }, orderBy: { createdAt: 'desc' as const } },
  appAgents: {
    orderBy: { createdAt: 'asc' as const },
    include: { agent: { include: AGENT_INCLUDE } },
  },
};

// ─── 023-app-shape Phase 2b — App field-resolver helpers ────────────────
//
// `App.agent` / `App.agentId` / `App.installedAgentUrn` / `App.mainAgent`
// are soft-deprecated convenience reads of the App's main Agent. They first
// try the main Agent's row among the eager-loaded `appAgents` (populated by
// APP_INCLUDE / ORG_INCLUDE) and fall back to `getPrimaryAgent` / `getPrimaryAgentId` re-fetches when
// the field-resolver is invoked on a parent that wasn't loaded with the
// include.

export type EagerAppAgentRow = { agent: { id: string; urn?: string } & Record<string, unknown> };

/**
 * #8875 (#6382 W2, QAFU = a): the App's main Agent from an eagerly loaded parent: the `appAgents` row of `mainAgentId`, `null`
 * when the App has none, `undefined` when the parent does not carry both (the caller re-reads `apps.main_agent_id`). Never the
 * first `appAgents` row: the main Agent is named on the App, and after it is uninstalled the App has none until
 * `setAppMainAgent` names one. The main Agent always has its own row (the uninstall trigger clears it with the row, and
 * `setAppMainAgent` names only a row install), so it is found among the rows the include already loads, at no statement of
 * its own (#6293's budget); a row that is not there falls back to the re-read rather than answer from a guess.
 */
export function readPrimaryAppAgent(parent: { appAgents?: unknown; mainAgentId?: unknown }): EagerAppAgentRow['agent'] | null | undefined {
  const rows = parent.appAgents;
  if (!Array.isArray(rows) || parent.mainAgentId === undefined) return undefined;
  if (parent.mainAgentId === null) return null;
  const row = (rows as Array<EagerAppAgentRow & { agentId?: string }>).find((r) => (r.agentId ?? r.agent?.id) === parent.mainAgentId);
  return row ? row.agent : undefined;
}

// ─── 023-app-shape US3 — MemoryShare caller-authority guard ────────────
//
// createMemoryShare / updateMemoryShareRole share the v1 rule: caller
// MUST be the Memory's principal (`memory.userId`). deleteMemoryShare
// widens that to principal-OR-self (#785) — a grantee may delete their
// OWN row, mirroring requireMemoryMemberOwnerOrSelf — so it consumes
// the boolean `isMemorySharePrincipal` instead of the throwing guard.
// The Agent-mediated path (App backend acting on behalf via MCP) is
// supported by the access-control predicate but not by this GraphQL
// surface — see joinApp.ts header for the broader policy discussion.

// ─── 023-app-shape US4 — MemoryMember caller-authority guards ──────────
//
// addMemoryMember / updateMemoryMemberRole require an existing OWNER on
// the memory. removeMemoryMember accepts either an owner OR the member
// being removed (self-removal).

/**
 * The single uniform FORBIDDEN for the member-management surface. Missing,
 * soft-deleted, wrong-class, and not-owner all collapse to this one shape
 * (don't-leak-metadata) — and #764 routes a memory-ref resolution miss here
 * too, so an unknown ref is indistinguishable from an unauthorized real memory.
 */
export function memoryMemberForbidden(): GraphQLError {
  return new GraphQLError('You are not authorized to manage members on this memory.', {
    extensions: { code: 'FORBIDDEN' },
  });
}

/**
 * Boolean form of {@link requireMemoryMemberOwner}: is the caller an OWNER of a
 * live group-class memory? A missing/soft-deleted/wrong-class memory is never
 * "owner". Lets the owner-OR-self surface decide how to fail BEFORE it resolves
 * the target user (so a non-owner can't turn user resolution into an oracle).
 */
export async function isMemoryMemberOwner(ctx: ContextBase, memoryId: string): Promise<boolean> {
  if (!ctx.userId) return false;
  const memory = await ctx.db.memory.findUnique({
    where: { id: memoryId },
    select: { class: true, deletedAt: true },
  });
  if (!memory || memory.deletedAt || memory.class !== 'group') return false;
  const member = await ctx.db.memoryMember.findUnique({
    where: { memoryId_userId: { memoryId, userId: ctx.userId } },
    select: { role: true },
  });
  return member?.role === 'owner';
}

/**
 * Is the caller a member, in any role, of a live memory whose organization (if it has one) is live? The judgement of
 * the caller on the memory for a surface that lets a member act on their own row: a memory that is missing, deleted or
 * in a deleted organization, and a memory the caller is not a member of, all read false alike, so the refusal built from
 * it is one answer (cor:api:140:02).
 */
export async function isLiveMemoryMember(ctx: ContextBase, memoryId: string): Promise<boolean> {
  if (!ctx.userId) return false;
  const memory = await ctx.db.memory.findUnique({
    where: { id: memoryId },
    select: { deletedAt: true, organization: { select: { deletedAt: true } } },
  });
  if (!memory || memory.deletedAt || memory.organization?.deletedAt) return false;
  const member = await ctx.db.memoryMember.findUnique({
    where: { memoryId_userId: { memoryId, userId: ctx.userId } },
    select: { role: true },
  });
  return member !== null;
}

/**
 * #801 (QJP = B, hrn:node:hadronmemory.com:specs:cor:dmo:060:07): the organization-OWNER arm of the member-management
 * gate. The account deletion of a group memory's last owner member goes through, so such a memory can be left with no
 * owner member; its organization's OWNERs then manage it and may name a new owner. The arm is deliberately narrow, and
 * each condition is a binding constraint of the gate (P1-P4):
 *  - P1: it exists only while the memory has NO owner member, counted on `ctx.db`. Each of the three mutations rechecks
 *    it inside `withAuthorizedMemoryTx` on the transaction's client, under the memory's exclusive authority lock at
 *    Serializable isolation (`resolvers.mutation.memory.ts`). The guarantee is serial equivalence, not a fresher read:
 *    the recheck's snapshot is taken before the lock wait, so an act racing the naming of an owner member behaves as if
 *    it ran just before it (an OWNER who held the authority at that snapshot makes one more edit), or fails to serialize
 *    and retries (`retryOnSerializationFailure`). Once the naming has committed, a later act is refused.
 *  - P2: the OWNER may name themself the owner (no extra check; pinned in the test).
 *  - P3: only a person acting as themself, by the shared gate `requirePersonAsThemselves` (no impersonation, run
 *    principal, worker-bound or refused session binding, or ambiguous MCP actor), plus no App key or App context.
 *  - P4: only a LIVE organization membership of a LIVE organization (`LIVE_ORG_MEMBERSHIP`), role OWNER exactly.
 *    Deliberately not `requireOrgRole`: its platform ADMIN/OWNER short-circuit would make a platform admin an
 *    organization OWNER here, and an organization ADMIN is not enough (R2 of cor:acl:010:01: admin adds no read).
 * An organization-less group memory never matches (P-U2: no path makes one; no spec covers it).
 */
async function isOrgOwnerOfOwnerlessGroupMemory(ctx: ContextBase, memoryId: string): Promise<boolean> {
  if (!ctx.userId || ctx.appKeyId || ctx.appId || ctx.sessionId) return false;
  const notAPerson = new Error('not a person acting as themself');
  try {
    await requirePersonAsThemselves(ctx, () => notAPerson);
  } catch (e) {
    if (e === notAPerson) return false;
    throw e; // an unexpected failure is not a denial
  }
  const memory = await ctx.db.memory.findUnique({
    where: { id: memoryId },
    select: { class: true, deletedAt: true, organizationId: true },
  });
  if (!memory || memory.deletedAt || memory.class !== 'group' || !memory.organizationId) return false;
  const owner = await ctx.db.orgMember.findFirst({
    where: { organizationId: memory.organizationId, userId: ctx.userId, role: 'OWNER', ...LIVE_ORG_MEMBERSHIP },
    select: { id: true },
  });
  if (!owner) return false;
  return (await ctx.db.memoryMember.count({ where: { memoryId, role: 'owner' } })) === 0;
}

/**
 * Boolean form of {@link requireMemoryMemberManager}: may the caller add, re-role or remove the members of this group
 * memory? An owner member always; an organization OWNER only through {@link isOrgOwnerOfOwnerlessGroupMemory}.
 */
export async function isMemoryMemberManager(ctx: ContextBase, memoryId: string): Promise<boolean> {
  return (await isMemoryMemberOwner(ctx, memoryId)) || (await isOrgOwnerOfOwnerlessGroupMemory(ctx, memoryId));
}

/** The member-management gate of addMemoryMember, updateMemoryMemberRole and removeMemoryMember (#801). */
export async function requireMemoryMemberManager(ctx: ContextBase, memoryId: string): Promise<void> {
  if (!ctx.userId) {
    throw new GraphQLError('Authenticated user required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  if (!(await isMemoryMemberManager(ctx, memoryId))) throw memoryMemberForbidden();
}

export async function requireMemoryMemberOwner(
  ctx: Context,
  memoryId: string,
): Promise<void> {
  if (!ctx.userId) {
    throw new GraphQLError('Authenticated user required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  // Don't-leak-metadata rule: surface a uniform FORBIDDEN for any
  // unauthorized path (missing/soft-deleted/wrong-class/not-owner all look
  // the same). Membership rows persist past Memory soft-delete, so the class +
  // deletedAt checks live in isMemoryMemberOwner too.
  if (!(await isMemoryMemberOwner(ctx, memoryId))) {
    throw memoryMemberForbidden();
  }
}

/**
 * #764 review — resolve a memory ref for a member-management surface WITHOUT a
 * memory-existence oracle. A resolution miss (unknown/soft-deleted memory) maps
 * to the same uniform FORBIDDEN {@link requireMemoryMemberOwner} throws, so an
 * authenticated non-owner can't distinguish "no such memory" (NOT_FOUND) from
 * "real memory you don't own" (FORBIDDEN). Malformed-input errors
 * (BAD_USER_INPUT) still surface — they reveal nothing about existence.
 */
export async function resolveMemoryRefForMemberGate(
  ctx: Context,
  ref: string,
): Promise<string> {
  return resolveMemoryRefConcealed(ctx, ref, memoryMemberForbidden);
}

/**
 * The shared memory-ref resolution for the existence-hiding mutations
 * (cor:api:140:02): the memory resolves BEFORE its gate, so every expected
 * resolution refusal that depends on what exists folds into the gate's uniform
 * FORBIDDEN, classified by TYPE (#3275, never by words in a message): an unknown or
 * soft-deleted memory, and an ambiguous legacy URN (`Memory.legacyUrn` is
 * non-unique by design, so one legacy ref can name two rows; #4761 section 10
 * P2-1). A blank ref or a relative URN depends only on the input's shape, never on
 * existence, so it propagates as `BAD_USER_INPUT` / `URN_NOT_QUALIFIED`
 * (cor:api:140:01).
 *
 * The folded set is CLOSED: `resolveMemoryRef` (src/lib/entityRef/memoryRef.ts) throws
 * only `MemoryNotFoundError` (unknown or soft-deleted), `AmbiguousLegacyUrnError`
 * (`resolveLegacyAlias`, more than one live legacy match) and the shape errors
 * (`UrnNotQualifiedError`, `UrnParseError`), never a `GraphQLError` for a miss. The
 * class of each is pinned in resolvers.memoryShareRefs4137.test.ts (#4761 blind P2-1).
 */
export async function resolveMemoryRefConcealed(
  ctx: Context,
  ref: string,
  forbidden: () => GraphQLError,
  options?: { includeDeleted?: boolean },
): Promise<string> {
  const chosen = ref?.trim();
  if (!chosen) {
    throw new GraphQLError('memoryRef is required.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  try {
    return (await resolveMemoryRef(ctx.db, chosen, options)).id;
  } catch (e) {
    if (e instanceof MemoryNotFoundError || e instanceof AmbiguousLegacyUrnError) throw forbidden();
    throw e;
  }
}

/**
 * The refusals of the target reference of a member surface that depend on its text alone (blank, unstorable characters,
 * not an id or a fully qualified URN), judged BEFORE the memory is looked up, so one malformed reference gets one answer
 * whatever the memory is. An email has no URN shape to check, but its unstorable characters are refused too.
 */
export function assertMemberTargetRefShape(ref: string): void {
  const chosen = ref?.trim();
  if (!chosen) {
    throw new GraphQLError('userRef is required.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  assertUserRefOrEmailShape(chosen);
}

/**
 * #764 review — resolve the TARGET user for a member surface that only permits
 * self-action to a non-owner caller. Any resolution miss maps to the uniform
 * member FORBIDDEN, and the caller must verify `resolved === ctx.userId`
 * afterwards, so an unknown handle/email is indistinguishable from a known one
 * the caller may not act on (no user-enumeration oracle).
 */
export async function resolveSelfUserRefForMemberGate(
  ctx: Context,
  ref: string,
): Promise<string> {
  const chosen = ref?.trim();
  if (!chosen) {
    throw new GraphQLError('userRef is required.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  try {
    return (await resolveUserRefOrEmail(ctx.db, chosen)).id;
  } catch (e) {
    // By type (#3275): an unknown user and two accounts differing only by email
    // case both fold, or the ambiguity would tell a non-owner the user exists
    // (#4761 section 10 P3-1). A relative URN is shape-only and propagates.
    if (e instanceof UserNotFoundError || e instanceof AmbiguousUserRefError) throw memoryMemberForbidden();
    throw e;
  }
}

export async function requireMemoryMemberOwnerOrSelf(
  ctx: ContextBase,
  memoryId: string,
  targetUserId: string,
): Promise<void> {
  if (!ctx.userId) {
    throw new GraphQLError('Authenticated user required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  if (ctx.userId === targetUserId) return; // self-removal always permitted.
  await requireMemoryMemberManager(ctx, memoryId);
}

/**
 * Is the caller the Memory's principal (`memory.userId`)? Boolean form of
 * `requireMemorySharePrincipal`, for the one surface that must know the
 * answer BEFORE it decides how to fail (deleteMemoryShare, #785).
 * A soft-deleted or missing memory is never "principal".
 */
export async function isMemorySharePrincipal(
  ctx: ContextBase,
  memoryId: string,
): Promise<boolean> {
  if (!ctx.userId) return false;
  const memory = await ctx.db.memory.findUnique({
    where: { id: memoryId },
    select: { userId: true, deletedAt: true },
  });
  return !!memory && !memory.deletedAt && memory.userId === ctx.userId;
}

export function memoryShareForbidden(): GraphQLError {
  // Uniform message + code for every unauthorized share path — the
  // don't-leak-metadata rule: "memory doesn't exist", "memory is
  // soft-deleted", "not personal-class", and "you're not the principal"
  // are indistinguishable to the caller.
  return new GraphQLError('You are not authorized to manage shares on this memory.', {
    extensions: { code: 'FORBIDDEN' },
  });
}

export async function requireMemorySharePrincipal(
  ctx: ContextBase,
  memoryId: string,
): Promise<void> {
  if (!ctx.userId) {
    throw new GraphQLError('Authenticated user required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  if (!(await isMemorySharePrincipal(ctx, memoryId))) {
    throw memoryShareForbidden();
  }
}

// encryptToken/decryptToken moved to src/lib/tokenCrypto.ts (spec 036) so
// the AI-config lib and this resolver layer share one implementation.

// Edge-condition memory layer construction lives in
// `lib/edge-conditions/prisma-memory-layer.ts` (the Prisma adapter).
// It's imported above as `buildPrismaMemoryLayer`.

// ── Asset upload helpers (spec 004-asset-upload) ──────────────────────────

/**
 * Pluggable admin check used by `setAgentAssetUploadEnabled`, `softDeleteAsset` and `restoreAsset`. Returns
 * true for platform-level ADMIN/OWNER roles or for org-level ADMIN/OWNER
 * via OrgMember.
 *
 * #7701 item 8 (#1880 QMD): the platform role is read from the user row, so it is skipped for a caller that carries
 * none (`carriesNoPlatformRole`: an impersonated session, a worker session's credential). `caller` is required for that
 * reason: a call site binds it (`isOrgAdminForCaller(ctx)`), so none can drop it.
 */
export async function isOrgAdminFor(
  db: DbClient,
  userId: string,
  organizationId: string,
  caller: { impersonation?: unknown; workerCredential?: unknown },
): Promise<boolean> {
  const user = carriesNoPlatformRole(caller) ? null : await db.user.findUnique({
    where: { id: userId },
    select: { roles: true },
  });
  if (user && (user.roles.includes('ADMIN') || user.roles.includes('OWNER'))) {
    return true;
  }
  // Same soft-revocation rule as requireOrgRole: a deleted membership row
  // must not keep granting org-admin authority.
  const member = await db.orgMember.findFirst({
    where: { organizationId, userId, ...LIVE_ORG_MEMBERSHIP },
  });
  return !!member && (member.role === 'ADMIN' || member.role === 'OWNER');
}

/** {@link isOrgAdminFor} bound to the request's caller, in the shape the asset operations take. */
export function isOrgAdminForCaller(caller: { impersonation?: unknown; workerCredential?: unknown }) {
  return (db: DbClient, userId: string, organizationId: string): Promise<boolean> => isOrgAdminFor(db, userId, organizationId, caller);
}

export function assetUrn(memoryUrn: string, assetId: string): string {
  return `${memoryUrn}:assets:${assetId}`;
}

// The published-revision reader that lived here is `loadChatScript` (src/lib/chatScript.ts, #4034).

// Rank runnable candidates against a loose hint: case-insensitive, matching
// name/alias/loc/description, exact > prefix > substring.
// Extracted from amalit_run_task (spec cor:api:060).
export function rankByHint<
  T extends { name: string; alias?: string | null; loc: string; description?: string | null },
>(items: T[], hint: string): T[] {
  const h = hint.trim().toLowerCase();
  if (!h) return [];
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const name = item.name.toLowerCase();
    const alias = (item.alias ?? '').toLowerCase();
    const loc = item.loc.toLowerCase();
    const desc = (item.description ?? '').toLowerCase();
    let score = 0;
    if (name === h || alias === h) score = 100;
    else if (
      name.startsWith(h) ||
      alias.startsWith(h) ||
      loc === h ||
      loc.endsWith(`:${h}`)
    )
      score = 80;
    else if (name.includes(h) || alias.includes(h) || loc.includes(h))
      score = 60;
    else if (desc.includes(h)) score = 40;
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}

// ── Shared GraphQL input types (moved from resolvers.ts, split step 2) ──
export interface NodeEdgeInput {
  targetId: string;
  name?: string | null;
  loc?: string | null;
  description?: string | null;
  isRunnable?: boolean | null;
  /** #721: the edge's type; omitted/null = `relation`. */
  type?: string | null;
}

/**
 * Legacy bulk-import node shape retained by the refused replaceSubtree field.
 * Single-node writes use CreateNodeInput / UpdateNodeInput below.
 */
export interface NodeInput {
  id?: string;
  memoryId: string;
  nodeType?: string;
  /** Internal copy paths may preserve this legacy Node field. */
  isLink?: boolean;
  /** #725 — collection discriminator (e.g. "competitor"). Omit preserves; null clears. */
  objectType?: string | null;
  isRunnable?: boolean | null;
  /**
   * #1201 — what this node is FOR (open string). Distinct from `nodeType` (the
   * platform-kind axis) and `objectType` (the collection discriminator). A
   * GOVERNED value routes the write to that kind's door; anything else is
   * inert. Omit preserves on update; null clears.
   */
  role?: string | null;
  loc: string;
  name: string;
  alias?: string | null;
  /** Nullable on the wire (CreateNodeInput/UpdateNodeInput `description: String`); `null` clears. */
  description?: string | null;
  /** Paragraph-length summary. Spec 031. Optional; `null` clears, omitted preserves. */
  abstract?: string | null;
  /** Nullable on the wire (`content: String`); `null` clears. */
  content?: string | null;
  /**
   * MIME type of `content` (#476, spec cor:cnv:010:01). 'text/markdown'
   * (default) stores as-is; 'text/html' converts to Markdown via
   * hadrontool-pdf before storage (the extracted title lands in
   * properties.title when the caller didn't set one). Consumed at the write
   * seam — never persisted.
   */
  contentType?: string | null;
  data?: Record<string, unknown> | null;
  seq?: number;
  tags?: string[];
  properties?: Record<string, unknown> | null;
  llmModel?: string | null;
  aiAgent?: string | null;
  ownerRepo?: string;
  edges?: NodeEdgeInput[];
  /** Why this change was made — stored in revision history (NodeRevision.revLabel, #620). Issue #88. */
  reason?: string | null;
  /** #1328 — the author task this write worked from. Consumed at the write seam, never persisted. */
  authoredWith?: AuthoredWith | null;
}

/**
 * createNode input (spec 039 Phase 0 D1/D4): memoryId/loc/name required;
 * `id` is only ever a forced create-PK (importer/sync), never a selector.
 */
export type CreateNodeInput = NodeInput;

/**
 * updateNode input (spec 039 Phase 0 D2–D4): the target is `id` (PK or
 * fully-qualified node URN) XOR (`memoryId` + `loc`); every content field
 * (name included) is optional = preserve-on-omit. Never creates, never moves.
 */
export interface UpdateNodeInput
  extends Omit<NodeInput, 'id' | 'memoryId' | 'loc' | 'name'> {
  id?: string;
  memoryId?: string;
  loc?: string;
  /** Optional positive Node.revision compare-and-swap precondition (#937). */
  expectedRevision?: number | null;
  name?: string;
}

/**
 * #5080: the GraphQL (wire) shape of a node write names its refs `memoryRef`, `ref` and `targetRef`. The write core keeps
 * `memoryId`, `id` and `targetId` (internal names, and every Prisma key), so each door maps at the edge and nothing below it moves.
 */
export interface NodeEdgeDoorInput extends Omit<NodeEdgeInput, 'targetId'> {
  targetRef: string;
}
export type CreateNodeDoorInput = Omit<CreateNodeInput, 'memoryId' | 'edges'> & {
  memoryRef?: string | null;
  edges?: NodeEdgeDoorInput[] | null;
};
export type UpdateNodeDoorInput = Omit<UpdateNodeInput, 'id' | 'memoryId' | 'edges'> & {
  ref?: string | null;
  memoryRef?: string | null;
  edges?: NodeEdgeDoorInput[] | null;
};

function edgesFromDoor(edges: NodeEdgeDoorInput[] | null | undefined): NodeEdgeInput[] | undefined {
  return Array.isArray(edges) ? edges.map(({ targetRef, ...e }) => ({ ...e, targetId: targetRef })) : (edges as undefined);
}

/** A wire create input to the core's shape: `memoryRef` -> `memoryId`, `edges[].targetRef` -> `targetId`. Absent stays absent. */
export function toCreateNodeInput<R extends { memoryRef?: string | null; edges?: NodeEdgeDoorInput[] | null }>(
  input: R,
): Omit<R, 'memoryRef' | 'edges'> & { memoryId?: string; edges?: NodeEdgeInput[] } {
  const { memoryRef, edges, ...rest } = input;
  return {
    ...rest,
    ...(memoryRef !== undefined ? { memoryId: memoryRef as string } : {}),
    ...(edges !== undefined ? { edges: edgesFromDoor(edges) } : {}),
  };
}

/** A wire update input to the core's shape: `ref` -> `id`, `memoryRef` -> `memoryId`, `edges[].targetRef` -> `targetId`. */
export function toUpdateNodeInput<R extends { ref?: string | null; memoryRef?: string | null; edges?: NodeEdgeDoorInput[] | null }>(
  input: R,
): Omit<R, 'ref' | 'memoryRef' | 'edges'> & { id?: string; memoryId?: string; edges?: NodeEdgeInput[] } {
  const { ref, memoryRef, edges, ...rest } = input;
  return {
    ...rest,
    ...(ref !== undefined ? { id: ref as string } : {}),
    ...(memoryRef !== undefined ? { memoryId: memoryRef as string } : {}),
    ...(edges !== undefined ? { edges: edgesFromDoor(edges) } : {}),
  };
}

export type NodeTextField = 'content' | 'name' | 'alias' | 'description' | 'abstract' | 'tags';

export interface SearchReplaceInNodesInput {
  /** #1328 — one claim for every changed governed node. */
  authoredWith?: AuthoredWith | null;
  oldText: string;
  newText: string;
  nodeRefs?: string[];
  memoryRefs?: string[];
  prefix?: string;
  fields: NodeTextField[];
  caseInsensitive?: boolean;
  regex?: boolean;
  dryRun?: boolean;
  /** Why this change was made — stored in revision history (NodeRevision.revLabel, #620). Issue #88. */
  reason?: string | null;
}

export interface EdgeInput {
  sourceLoc: string;
  targetLoc: string;
  name?: string | null;
  loc?: string | null;
  description?: string | null;
  isRunnable?: boolean | null;
}

/**
 * Fields mergeNodes can fold from the source node into the target node.
 * Text fields concatenate (target first), TAGS unions, DATA/PROPERTIES
 * shallow-merge with the target winning on key collisions, and EDGES
 * re-points the source's relationships onto the target. See the
 * `mergeNodes` resolver for the per-field merge strategy.
 */
export interface MergeNodesInput {
  /** #1328 — the claim for the surviving target. */
  authoredWith?: AuthoredWith | null;
  /** Source node — ID or fully-qualified URN. Folded into `target`. */
  source: string;
  /** Target node — ID or fully-qualified URN. The surviving node. */
  target: string;
  /** Which fields to merge. Omitted/null = every mergeable field. */
  include?: NodeMergeField[] | null;
  /** Hard-delete the source node after a successful merge. */
  deleteSource?: boolean | null;
}

export interface MergeMemoriesInput {
  /** Source memory — ID or fully-qualified URN. Emptied into `target`. */
  source: string;
  /** Target memory — ID or fully-qualified URN. The surviving memory. */
  target: string;
  /** Field strategy for source nodes that collide (same loc) in the target. Omitted/null = every mergeable field. */
  include?: NodeMergeField[] | null;
  /** Delete the (now-empty) source memory after a successful merge. */
  deleteSourceMem?: boolean | null;
}

export interface UsageEventInput {
  type: string;
  nodeLoc?: string;
  actionArgs?: Record<string, unknown>;
  sessionId?: string;
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
}

/**
 * #5203 S1 — a slug the CALLER supplied is not derived (cor:urn:010:01): it is validated, and a reserved word, an empty
 * string or any other bad slug is refused BAD_USER_INPUT (UrnParseError, formatError). A taken one is refused by the
 * door's own existing check. Lowercase is required, as at every create boundary.
 */
export function suppliedSlug(slug: string): string {
  try {
    validateUserSlug(slug);
  } catch (err) {
    if (!(err instanceof UrnParseError)) throw err;
    // The reason is the contract (#5168); the slug is the caller's own text and is not relayed.
    throw new GraphQLError('Invalid slug.', { extensions: { code: 'BAD_USER_INPUT', reason: err.reason } });
  }
  return slug;
}

/**
 * #5149 / #5203 S3 — the slug BASE a new memory takes from the caller's display name, or a typed BAD_USER_INPUT before
 * any write. The name itself has no grammar (hrn:node:hadronmemory.com:specs:cor:dmo:060:01) and reaches no path: the
 * mirror checkout is placed by the memory's URN, so only the slug is judged (hrn:node:hadronmemory.com:specs:cor:urn:010:02).
 *
 * A supplied slug is validated and returned as is (S1). Otherwise the NAME is judged first: one that cannot be stored
 * (a NUL or an unpaired surrogate) or that is empty or blank is refused, as an invalid name. Then the base is derived,
 * and a name that yields no slug gets the fallback base: the derivation never refuses (hrn:node:hadronmemory.com:specs:cor:urn:010:01).
 * The base may still be a reserved word or taken; the door mints the final slug from it ({@link nextFreeDerivedSlug},
 * or `mintMemoryUrnV2`, which skip both).
 * Call it after the authorization gates and before the door's first write.
 */
export function deriveMemorySlug(name: string, supplied?: string | null): string {
  assertStorableText({ name });
  if (supplied != null) return suppliedSlug(supplied);
  assertNameNotBlank(name, 'Memory');
  return derivedSlugBase(name);
}

/** #5203 S3: an empty or whitespace-only name is an invalid NAME, refused before any slug is derived from it. */
export function assertNameNotBlank(name: string, entity: 'Memory' | 'Agent' | 'App'): void {
  if (!name.trim()) {
    throw new GraphQLError(`${entity} name must not be empty.`, { extensions: { code: 'BAD_USER_INPUT' } });
  }
}
