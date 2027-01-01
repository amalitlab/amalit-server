/**
 * The field resolvers of `core`'s own types (hadron-server#6898, slice 34 of #6864). Cut out of the composition's
 * `resolvers.types.ts` with no statement changed, except where a comment here says so.
 *
 * A type `core` owns can have fields that only a module above can answer (`Memory.app`, `Node.specLint` …). Those stay
 * in the composition, which adds them to the maps below; {@link NODE_FIELDS_FROM_ABOVE} names `Node`'s. `Organization`
 * is `auth`'s type: `core` states here the two fields it adds to it.
 *
 * `Node` leaves this file guarded (`nodeFieldGuards.ts`): the unguarded map is not exported, so no address can serve it.
 */
import { guardMetadataOnlyFields, isMetadataOnlyRecord } from '../../../lib/auth/metadataOnlyRecord.js';
import { coreTypeDefs } from './typeDefs.js';
import { isClosedOrganization } from '../../../../auth/lib/auth/closedOrganization.js';
import { attachOrganizationMembers } from '../../../../auth/lib/auth/userOrganizationMemberships.js';
import { GraphQLError, type GraphQLResolveInfo, type SelectionSetNode } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { createdAtThen, pageOfField, sameValueThen } from '../../../../../shared/api/graphql/pageBounds.js';
import { deserializeTags } from '../../../../../shared/integrations/db/provider.js';
import { portalUrlForUrn } from '../../../../../shared/lib/portalUrl.js';
import type { TaskUsedRecord } from '../../../../../shared/lib/taskUsedScope.js';
import { emitEdgeUrnV2, emitAssetUrnV2, bestEffortFlatNodeUrn } from '../../../../../shared/lib/urnEmit.js';
import { emitEntityUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { urnPrefix } from '../../../../../shared/lib/urnScheme.js';
import { isReadOnlyImpersonation } from '../../../../auth/api/graphql/impersonationReadOnlyPlugin.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { projectAuthContext } from '../../../../auth/lib/auth/principalProjection.js';
import { isStrictOwner } from '../../../../auth/lib/auth/strictOwner.js';
import { publicAssetUrl, isPublicHotlinkEnabled } from '../../../api/assetPublic.js';
import { canManageAssetPublicLink, PUBLIC_LINK_MEMORY_SELECT } from '../../../lib/asset/publicLink.js';
import { canListMemoryMembers } from '../../../lib/auth/memoryMembersAudience.js';
import { projectGovernedKind } from '../../../lib/edgeGovernedKind.js';
import { attachedEdgeSetMark } from '../../../lib/edgeSetMark.js';
import { composeNodeRevUrn } from '../../../lib/entityRef/nodeRevRef.js';
import { resolveNodeContent } from '../../../lib/includes/resolveNodeContent.js';
import type { InheritedFrom } from '../../../lib/inheritedFrom.js';
import { inheritedEndpointInEffect } from '../../../lib/memoryInheritance.js';
import { databaseNow, liveShareWhere } from '../../../lib/memoryShareEnd.js';
import { revisionApprovalOf } from '../../../lib/nodeApproval.js';
import { type SnapshotSourceNode } from '../../../lib/nodeRevisionSnapshot.js';
import { effectiveMaxRevCount } from '../../../lib/platformRevCap.js';
import { canReadMemory } from '../../../mcp/access-control.js';
import { edgeSetMarkFor, outgoingRowsAfterMark } from './edgeSetMarkRead.js';
import { guardCoreNodeFields } from './nodeFieldGuards.js';
import { vectorIndexErrorCode } from '../../../lib/embedding/errorCode.js';
import { commentFieldResolvers, isConcealedCommentHistory } from './resolvers.comments.js';
import {
  type Context,
  loadEdgeEndpointNode,
  isMemoryReadableCached,
  loadReadableMemoryRecord,
  filterReadableMemoryRecords,
  loadMemoryUrn,
  requireOrgRole,
  safeCanonicalUrn,
  ORG_INCLUDE,
  assetUrn,
  getAccessibleMemoryIds,
  canWriteMemoryRecord,
  CONTENT_RAW_DEFAULT,
} from './resolvers.helpers.js';
import { memoryConfigFieldResolvers } from './resolvers.memoryConfig.js';
import { isUndeletableSystemMemory, requireMemoryDeleteAccess } from './resolvers.memoryDeleteAccess.js';
import { memoryVectorIndexFieldResolvers } from './resolvers.memoryVectorIndex.js';
import { memoryRemoteImagesFieldResolvers } from './resolvers.memoryRemoteImages.js';
import { nodeApprovalFieldResolvers } from './resolvers.nodeApproval.js';
import { nodeAttributionFieldResolvers } from './resolvers.nodeAttribution.js';
import { batchReadEdges, batchInheritedEndpoint, edgeAdmittedMemories, nodeEdgesPage } from './resolvers.nodeBatchEdges.js';
import { reconciledNodeForParent, resolveNodeRevision } from './resolvers.nodeRevision.js';
import { signingFieldResolvers } from './resolvers.signing.js';
import { resolveContentValidation, resolveNodeUrnField, resolveRevisionEditor } from './resolvers.typeFields.js';
import { loadValidationTaskSet } from './resolvers.validationTaskSet.js';
import { tickBatch } from './tickBatch.js';

/**
 * #956 (QJJ = B): the owner's user id of a person-owned item, for a caller who passes THAT item's own read gate and for no other.
 * The id is the whole answer (no profile). A parent object reached through another entity's field authorized the OTHER entity, so
 * each type repeats its own item gate here (hrn:node:hadronmemory.com:hadron-server:findings:broadening-read-gate-leaks-nested-objects):
 * an organization-owned row has no person to name (null, no statement). `null` therefore means "an organization owns it", "gone" or
 * "withheld from you" (the SDL says so). A parent object that did not carry the column (`undefined`: a partial select, a cache) is
 * never read as organization-owned: it goes through the item gate, which re-reads the row. A caller is always shown its own id on
 * its own live row: nothing to disclose, and the lists of a person's own items stay free of a per-row read. An impersonated session
 * never takes that shortcut.
 */
export function ownIdIfCaller(ctx: Context, row: { ownerUserId?: string | null; deletedAt?: Date | null }): string | null {
  // Only a parent known to be live: a partial or stale object goes through the item gate, which re-reads the row.
  return row.ownerUserId && row.deletedAt === null && !ctx.impersonation && ctx.userId === row.ownerUserId ? row.ownerUserId : null;
}

/**
 * #5797: the ONE rule behind `Memory.shares` and `Memory.canSeeShares` (cor:dmo:060:08, Proposed; cor:acl:010:02): the caller is the STRICT
 * owner (`memory.userId`, acting as themselves) of a PERSONAL memory. No platform-admin or org-admin branch, no impersonation; a grantee reads
 * their own row through `myShare`. Partial-select-safe: a parent loaded without `class` or `userId` has them fetched, never defaulted; a
 * non-personal or missing memory answers false.
 */
async function callerMayReadShares(
  ctx: Context,
  parent: { id: string; class?: string; userId?: string | null },
): Promise<boolean> {
  // Fast path: a loaded, non-personal class needs no scoping fields.
  if (parent.class !== undefined && parent.class !== 'personal') return false;
  let memoryClass = parent.class;
  let ownerUserId = parent.userId;
  if (memoryClass === undefined || ownerUserId === undefined) {
    // #5858: a rejected lookup propagates as an error from both fields (never read as false); pinned in resolvers.canSeeShares5858.test.ts.
    const m = await ctx.db.memory.findUnique({ where: { id: parent.id }, select: { class: true, userId: true } });
    if (!m) return false;
    memoryClass = m.class;
    ownerUserId = m.userId;
  }
  if (memoryClass !== 'personal') return false;
  return isStrictOwner(ctx, ownerUserId);
}

/**
 * #6293: the organization rows raised in the same tick share one query. Decides nothing about who may see them. A deleted
 * organization is no row (#8588): `organization(ref:)` does not resolve one, and a platform admin passes the role gate for it.
 */
const organizationRowOf = tickBatch<string, Prisma.OrganizationGetPayload<object> | null>(
  async (ctx, ids) => new Map((await ctx.db.organization.findMany({ where: { id: { in: ids }, deletedAt: null } })).map((row) => [row.id, row])), null);

/**
 * An organization reached through another entity's field answers as `organization(ref:)` does for this caller
 * (cor:acl:110:02): the row for a READER of it, null for anyone else and for a deleted organization. #8588: the roster is
 * attached as a function only after the gate passed, so `Organization.members` answers on every nested door and reads
 * nothing unless the client selects it.
 */
export async function loadReadableNestedOrganization(ctx: Context, orgId: string) {
  try {
    await requireOrgRole(ctx, orgId, 'READER');
  } catch (error) {
    if (error instanceof GraphQLError && error.extensions.code === 'FORBIDDEN') return null;
    throw error;
  }
  const row = await organizationRowOf(ctx, orgId);
  return row && attachOrganizationMembers(ctx, row);
}

/**
 * #2793(a): only these identity fields need no body-dependent Node resolver.
 * Unknown selections (and calls without GraphQL info) retain the full-row path.
 * Inspect all merged field nodes and fragments; aliases do not rename the schema field.
 * Conservatively include skipped selections too: they can only cause a full read.
 */
function identityOnlyEdgeEndpoint(info?: GraphQLResolveInfo): boolean {
  if (!info) return false;
  const seen = new Set<string>();
  const identity = new Set(['id', 'loc', 'name', 'urn', 'eventCodeUrn', 'actionUrn', '__typename']);
  function walk(set: SelectionSetNode): boolean {
    return set.selections.every(selection => {
      if (selection.kind === 'Field') return identity.has(selection.name.value);
      if (selection.kind === 'InlineFragment') return walk(selection.selectionSet);
      const name = selection.name.value;
      if (seen.has(name)) return true;
      seen.add(name);
      const fragment = info!.fragments[name];
      return !!fragment && walk(fragment.selectionSet);
    });
  }
  return info.fieldNodes.every(field => !!field.selectionSet && walk(field.selectionSet));
}

/** An edge endpoint's memoryId (preloaded relation, or a memoized FK load). */
async function edgeEndpointMemoryId(
  ctx: Context,
  preloaded: unknown,
  endpointId: string,
): Promise<string | null> {
  const pre = preloaded as { memoryId?: string } | null | undefined;
  if (pre && typeof pre.memoryId === 'string') return pre.memoryId;
  const node = (await loadEdgeEndpointNode(ctx, endpointId, true)) as { memoryId?: string } | null;
  return node && typeof node.memoryId === 'string' ? node.memoryId : null;
}

/**
 * #781 — resolve an edge endpoint (source/target), gating a CROSS-memory
 * endpoint on the caller's read access.
 *
 * Every surface that hands the caller this Edge authorized the memory it was
 * scoped to — `edges`/`edge` and Node.outgoingEdges authorize on `Edge.memoryId`
 * (the source-side memory), Node.incomingEdges via the parent (target) node's
 * read, appNodes via the App. So the skip-the-check fast path is valid ONLY when
 * BOTH endpoints AND the edge all sit in one memory (`src == tgt == e.memoryId`):
 * that single memory is the authorized one, so both endpoints are safe (this is
 * the overwhelming majority, and it keeps appNodes system/app same-memory graphs
 * working). Crucially this also refuses the shortcut when `Edge.memoryId` is
 * STALE relative to the endpoints — a cross-memory node move can leave an A→B
 * edge's memoryId at A while both endpoints now live in B; without the
 * `== e.memoryId` clause an A-only reader would get both B nodes.
 *
 * Otherwise the requested endpoint is gated on its OWN memory via the
 * node-content gate (getAccessibleMemoryIds, see isMemoryReadableCached).
 * Denied ≡ null. An edge listed on an `appNodes` row also admits the memories that row's App scope admitted (#2946, cor:dmo:060:03).
 */
async function resolveEdgeEndpoint(
  ctx: Context,
  e: { memoryId?: string; sourceId: string; targetId: string; source?: unknown; target?: unknown },
  side: 'source' | 'target',
  identityOnly = false,
): Promise<unknown | null> {
  const inherited = batchInheritedEndpoint(e, side);
  if (inherited) {
    const { endpoint, via } = inherited;
    // Metadata admission is not a body grant: recheck the exact effective
    // node when the endpoint object is selected, preserving the child view.
    const row = await loadEdgeEndpointNode(ctx, endpoint.id, identityOnly) as { id: string; memoryId: string; loc: string; role?: string | null; deletedAt: Date | null } | null;
    if (!row || row.deletedAt || row.memoryId !== endpoint.memoryId || row.loc !== endpoint.loc) return null;
    if ((endpoint.inheritedFrom || endpoint.memoryId === via) && !(await inheritedEndpointInEffect(ctx.db, via, endpoint, row))) return null;
    if (!endpoint.inheritedFrom && !(await isMemoryReadableCached(ctx, row.memoryId))) return null;
    return endpoint.inheritedFrom ? { ...row, inheritedFrom: endpoint.inheritedFrom } : row;
  }
  const wantId = side === 'source' ? e.sourceId : e.targetId;
  const wantPre = side === 'source' ? e.source : e.target;
  const otherId = side === 'source' ? e.targetId : e.sourceId;
  const otherPre = side === 'source' ? e.target : e.source;

  // The requested endpoint node — preloaded (even partially), else memoized FK.
  const pre = wantPre as { memoryId?: string; deletedAt?: Date | null } | null | undefined;
  const node =
    pre && typeof pre.memoryId === 'string' && pre.deletedAt !== undefined
      ? pre
      : ((await loadEdgeEndpointNode(ctx, wantId, identityOnly)) as { memoryId?: string; deletedAt?: Date | null } | null);
  if (!node || node.deletedAt || typeof node.memoryId !== 'string') return null;
  // #1893 — an endpoint stamped inherited was admitted through the child it
  // was read through (resolveInheritedEdges); its own memory is the base's,
  // which a child-only reader can't read, and must not be re-gated here.
  // The stamp is transient: no row loaded by FK ever carries it.
  if ((node as { inheritedFrom?: unknown }).inheritedFrom) return node;

  // Fast path: the edge and BOTH endpoints share one memory ⇒ that authorized
  // memory holds both endpoints, no per-endpoint check needed.
  const otherMem = await edgeEndpointMemoryId(ctx, otherPre, otherId);
  if (node.memoryId === e.memoryId && otherMem === e.memoryId) return node;

  // Cross-memory (or a stale/mismatched Edge.memoryId) → gate this endpoint on
  // its own memory's node-content access.
  // #2946: an edge listed on an `appNodes` row also resolves an end in a memory that row's App scope admitted.
  if (edgeAdmittedMemories(e)?.has(node.memoryId)) return node;
  return (await isMemoryReadableCached(ctx, node.memoryId)) ? node : null;
}

type AuthoredState = {
  authorshipKind?: 'TASK' | 'HUMAN' | null;
  authoredByTask?: string | null;
  authoredByRevision?: number | null;
  authoredByHuman?: string | null;
  authoredAt?: Date | null;
};

type PendingTaskRef = { id: string; resolve: (ref: string | null) => void; reject: (error: unknown) => void };

const authorshipTaskBatches = new WeakMap<Context, { pending: Map<string, PendingTaskRef>; scheduled: boolean }>();

async function flushAuthorshipTasks(ctx: Context, batch: { pending: Map<string, PendingTaskRef>; scheduled: boolean }) {
  const pending = [...batch.pending.values()];
  batch.pending.clear();
  batch.scheduled = false;
  if (pending.length === 0) return;
  try {
    const tasks = await ctx.db.node.findMany({
      where: { id: { in: pending.map(({ id }) => id) }, deletedAt: null },
      select: { id: true, loc: true, memoryId: true },
    });
    const accessible = await getAccessibleMemoryIds(ctx);
    const readable = new Set(accessible);
    const refs = new Map(await Promise.all(tasks.map(async (task) => [
      task.id,
      readable.has(task.memoryId) ? await resolveNodeUrnField(task, ctx) : null,
    ] as const)));
    for (const item of pending) item.resolve(refs.get(item.id) ?? null);
  } catch (error) {
    for (const item of pending) item.reject(error);
  }
}

async function readableTaskRef(ctx: Context, taskId: string | null | undefined): Promise<string | null> {
  if (!taskId) return null;
  // Sibling authorship fields can cite many tasks. Batch their gated
  // projections and memoize each result (including concealed misses).
  const cache = ctx.readableTaskRefCache ??= new Map<string, Promise<string | null>>();
  let pending = cache.get(taskId);
  if (!pending) {
    let batch = authorshipTaskBatches.get(ctx);
    if (!batch) {
      batch = { pending: new Map(), scheduled: false };
      authorshipTaskBatches.set(ctx, batch);
    }
    pending = new Promise<string | null>((resolve, reject) => {
      batch!.pending.set(taskId, { id: taskId, resolve, reject });
    });
    cache.set(taskId, pending);
    if (!batch.scheduled) {
      batch.scheduled = true;
      setImmediate(() => { void flushAuthorshipTasks(ctx, batch!); });
    }
  }
  return pending;
}

/** #6360 — `updatedUsing`, under the authorship stamp's task gate (`readableTaskRef`): the reason is the node's own text. */
async function resolveUpdatedUsing(row: Partial<TaskUsedRecord>, ctx: Context) {
  if (!row.updatedUsing && !row.updatedUsingReason) return null;
  const taskRef = await readableTaskRef(ctx, row.updatedUsing);
  return { taskRef, taskRevision: taskRef ? row.updatedUsingRevision : null, reason: row.updatedUsingReason ?? null };
}

async function resolveAuthorship(state: AuthoredState, ctx: Context) {
  if (!state.authorshipKind || !state.authoredAt) return null;
  const taskRef = state.authorshipKind === 'TASK'
    ? await readableTaskRef(ctx, state.authoredByTask)
    : null;
  return {
    kind: state.authorshipKind,
    taskRef,
    // Task identity and revision are a single claim; never reveal only half.
    taskRevision: taskRef ? state.authoredByRevision : null,
    human: state.authorshipKind === 'HUMAN'
      ? await resolveRevisionEditor(ctx, [state.authoredByHuman])
      : null,
    authoredAt: state.authoredAt,
  };
}

/**
 * #3006 — `Node.indexTruncated` for a parent whose projection omits `embeddingTruncatedChunks`, batched per
 * request: every such parent resolved in the same tick shares ONE `findMany`, instead of one `findUnique` each
 * (same shape as `lastEventAtBatched`). A parent that carries the column never reaches this, and the read is by
 * the parent's own id, so the node read gate that produced the parent is unchanged.
 */
const truncatedChunkBatches = new WeakMap<object, { ids: Set<string>; result: Promise<Map<string, number | null>> }>();

function truncatedChunksBatched(ctx: Context, nodeId: string): Promise<number | null | undefined> {
  let batch = truncatedChunkBatches.get(ctx);
  if (!batch) {
    const ids = new Set<string>();
    const result = Promise.resolve().then(async () => {
      truncatedChunkBatches.delete(ctx);
      const rows = await ctx.db.node.findMany({ where: { id: { in: [...ids] } }, select: { id: true, embeddingTruncatedChunks: true } });
      return new Map(rows.map((row) => [row.id, row.embeddingTruncatedChunks]));
    });
    batch = { ids, result };
    truncatedChunkBatches.set(ctx, batch);
  }
  batch.ids.add(nodeId);
  return batch.result.then((byId) => byId.get(nodeId));
}

/**
 * #5018 (hrn:node:hadronmemory.com:specs:cor:dmo:060:18) — a node's recorded size, for `Node.storedBytes` (when the parent's projection
 * omits it) and `Node.revisionBytes` (which the client leaves out of every default select): every node raised in the same tick shares ONE
 * query, which also returns the memories its revisions were taken in. The read is by the parent's own id, after the node read gate.
 */
const nodeBytesOf = tickBatch<string, { stored: number | null; revision: bigint | null; memoryIds: string[] } | null>(async (ctx, ids) => {
  const rows = await ctx.db.$queryRaw<Array<{
    id: string; stored: number | null; revision: bigint | null; current: string; memory_ids: string[];
  }>>`
    SELECT n.id, n.stored_bytes AS stored, n.revision_bytes AS revision, n.memory_id AS current,
           COALESCE(array_agg(DISTINCT r.memory_id) FILTER (WHERE r.memory_id IS NOT NULL), ARRAY[]::text[]) AS memory_ids
    FROM public.nodes n LEFT JOIN public.node_revisions r ON r.node_id = n.id
    WHERE n.id = ANY(${ids}::text[]) GROUP BY n.id`;
  // The node's current memory always counts (a legacy revision with no memory is read as it, as nodeRevisions does).
  return new Map(rows.map((r) => [r.id, { stored: r.stored, revision: r.revision, memoryIds: [...new Set([r.current, ...r.memory_ids])] }]));
}, null);

/**
 * #6153: an organization's memories, subscriptions and Apps, for the three `Organization` fields when the parent row
 * does not carry them. `auth`'s doors preload only the members (`auth/api/graphql/schema/orgInclude.ts`), so every
 * organization of a list reaches these; the organizations raised in the same tick share ONE query per field, with the
 * filter, the include and the order the per-organization query had, so each organization gets the rows it got, in the
 * order it got them. The read gate of each field runs after, per organization, as before.
 */
export const byOrganization = <Row extends { organizationId: string | null }>(rows: Row[]): Map<string, Row[]> => {
  const found = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.organizationId === null) continue;
    const list = found.get(row.organizationId);
    if (list) list.push(row); else found.set(row.organizationId, [row]);
  }
  return found;
};

type OrgMemoryRow = Prisma.MemoryGetPayload<{ include: typeof ORG_INCLUDE.memories.include }>;

const orgMemoriesOf = tickBatch<string, OrgMemoryRow[]>(async (ctx, organizationIds) => byOrganization(await ctx.db.memory.findMany({
  where: { organizationId: { in: organizationIds }, ...ORG_INCLUDE.memories.where },
  include: ORG_INCLUDE.memories.include,
  orderBy: ORG_INCLUDE.memories.orderBy,
})), []);

type OrgSubscriptionRow = Prisma.MemorySubscriptionGetPayload<{ include: typeof ORG_INCLUDE.subscriptions.include }>;

const orgSubscriptionsOf = tickBatch<string, OrgSubscriptionRow[]>(async (ctx, organizationIds) => byOrganization(await ctx.db.memorySubscription.findMany({
  where: { organizationId: { in: organizationIds }, ...ORG_INCLUDE.subscriptions.where },
  include: ORG_INCLUDE.subscriptions.include,
  orderBy: ORG_INCLUDE.subscriptions.orderBy,
})), []);

/**
 * #2309: the portal link of a Memory, Agent or App, built from the SAME rendered urn the `urn` field returns (never the stored column,
 * which is the bare, possibly legacy single-colon or v1 double-colon form). The urn field serves the RAW stored value when emission
 * throws (`safeCanonicalUrn`), and a raw value can itself start with `hrn:` (a stored `hrn:app:acme.com:::`), so the prefix does not
 * tell emission from fallback. This calls the strict emitter the field's wrapper calls and answers null when it throws: only a
 * successfully emitted canonical urn is a link. An unset or malformed portal origin is null too.
 *
 * Why the two cannot drift: for memory, agent and app `safeCanonicalUrn` delegates to `safeEntityUrnV2`, which is
 * `try { emitEntityUrnV2 } catch { raw stored value }`. This function calls the same `emitEntityUrnV2`, so the emitted string is
 * identical; the ONLY difference is the catch arm (the field serves the raw value, the link serves null).
 *
 * `portalUrlForUrn`'s `[/?#\\s]` guard is therefore unreachable from here: `emitEntityUrnV2` already throws on a space, `?`, `#`, `/` and `\`
 * in a stored value, so such a value takes the catch arm above before the guard sees it. The guard stays as defence in depth for
 * callers that pass an unvalidated urn (`bestEffortFlatNodeUrn`); `portalUrl.test.ts` pins it directly.
 */
export function portalUrlOfEntity(kind: 'memory' | 'agent' | 'app', stored: string | null | undefined): string | null {
  if (!stored) return null;
  let rendered: string;
  try { rendered = emitEntityUrnV2(kind, stored); } catch { return null; }
  return portalUrlForUrn(rendered);
}

/** `Node`'s fields before the guards. Not exported: see the head of this file. */
const nodeFields = {
    /**
     * Why the last embed attempt failed, as a CODE from the closed list (`vectorIndexErrorCode`), never stored text
     * (cor:api:260:01): the same for every reader. A failed node whose stored value is blank reads `unknown`.
     */
    embeddingError: (n: { embeddingError?: string | null; embeddingFailedAt?: Date | null }) =>
      vectorIndexErrorCode(n.embeddingError) ?? (n.embeddingFailedAt ? 'unknown' : null),
    /** #5018 — the bytes this node takes as stored (content, description, data, properties); null = not measured yet. Any reader of the node. */
    storedBytes: async (n: { id: string; storedBytes?: number | null }, _: unknown, ctx: Context) =>
      n.storedBytes !== undefined ? n.storedBytes : ((await nodeBytesOf(ctx, n.id))?.stored ?? null),
    /**
     * #5018 — the same figure over this node's earlier revisions, as a base-10 string; null = not measured yet. A revision keeps the memory
     * it was taken in (a node moved from a private memory into a shared one carries snapshots from both), so the figure is shown only to a
     * reader who may read EVERY memory a counted revision was taken in (the `nodeRevisions` gate, #602) and for a node whose history is not
     * concealed (#1663); otherwise null, which discloses nothing about a memory the reader cannot read.
     */
    revisionBytes: async (n: { id: string }, _: unknown, ctx: Context) => {
      const row = await nodeBytesOf(ctx, n.id);
      if (!row || row.revision === null) return null;
      for (const memoryId of row.memoryIds) if (!(await isMemoryReadableCached(ctx, memoryId))) return null;
      if (await isConcealedCommentHistory(ctx, n.id)) return null;
      return row.revision.toString();
    },
    indexTruncated: async (n: { id: string; embeddingTruncatedChunks?: number | null }, _: unknown, ctx: Context) => {
      const count = n.embeddingTruncatedChunks !== undefined ? n.embeddingTruncatedChunks
        : await truncatedChunksBatched(ctx, n.id);
      return count != null && count > 0 ? { omittedChunks: count } : null;
    },
    // hadron-server#6049: with edgeSetSeq in the same selection, the edges are read after the marker (edgeSetMarkRead.ts).
    outgoingEdges: async (n: { id: string; memoryId: string }, _: unknown, ctx: Context, info?: GraphQLResolveInfo) =>
      batchReadEdges(n, ctx, 'out', await outgoingRowsAfterMark(n, ctx, info)),
    incomingEdges: (n: { id: string; memoryId: string }, _: unknown, ctx: Context) => batchReadEdges(n, ctx, 'in'),
    // #9342: a page of the same list, read for itself (never from `n.outgoingEdges`), by the same predicate.
    outgoingEdgesPage: (n: { id: string; memoryId: string }, args: { limit?: number | null; offset?: number | null }, ctx: Context) => nodeEdgesPage(n, ctx, 'out', args),
    incomingEdgesPage: (n: { id: string; memoryId: string }, args: { limit?: number | null; offset?: number | null }, ctx: Context) => nodeEdgesPage(n, ctx, 'in', args),
    /** hadron-server#6049 — the node's edge-set freshness marker (0 before any recorded edge write). */
    edgeSetSeq: (n: { id: string }, _: unknown, ctx: Context) => edgeSetMarkFor(n, ctx),
    /**
     * #2041 — the one place a node's include tags resolve for a reader
     * (cor:dmo:150:03), so every path that reaches `Node.content` is covered
     * and a new surface can't forget it. The row is never rewritten.
     */
    content: async (
      n: Parameters<typeof resolveNodeContent>[1],
      args: { raw?: boolean | null },
      ctx: Context,
    ) => resolveNodeContent(ctx, n, {
      raw: args.raw ?? (n as { [CONTENT_RAW_DEFAULT]?: boolean })[CONTENT_RAW_DEFAULT] ?? false,
    }),
    updatedUsing: (n: Partial<TaskUsedRecord>, _: unknown, ctx: Context) => resolveUpdatedUsing(n, ctx),
    authorship: async (n: SnapshotSourceNode & { revSeq: number }, _: unknown, ctx: Context) => {
      if (!n.authorshipKind || !n.authoredAt) return null;
      // Start the task lookup before per-node reconciliation so sibling list
      // fields contribute their distinct author tasks to one request batch.
      // A stale parent may lose its stamp; never return the prefetched claim
      // without checking the reconciled row below.
      const selectedTask = n.authorshipKind === 'TASK'
        ? readableTaskRef(ctx, n.authoredByTask).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        : null;
      // A raw writer can change authored content without refreshing its
      // fingerprint. Reconcile even when the client selects only authorship:
      // no other GraphQL field is guaranteed to run first. Compare the
      // parent's content after ignoring its stale stamp; a concurrent
      // supported edit must not lend its new authorship to this old parent.
      const current = await reconciledNodeForParent(n, ctx);
      // If the selected parent no longer matches a reconcilable live state,
      // its stamp cannot be verified here. An absent claim is safer than
      // attributing raw drift that a concurrent writer has since overwritten.
      if (!current) return null;
      if (selectedTask && current.authorshipKind === 'TASK' && current.authoredByTask === n.authoredByTask) {
        const selected = await selectedTask;
        if (!selected.ok) throw selected.error;
      }
      return resolveAuthorship(current, ctx);
    },
    contentValidation: async (
      n: SnapshotSourceNode & { revSeq: number; revisionContentHash: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      // Start the report lookup while sibling Node revisions reconcile. On a
      // list this lets the request loader collect all selected parents in one
      // turn. If raw drift advances this node's revision, re-query using the
      // corrected cutoff before returning its validation state.
      const selectedReport = resolveContentValidation(n, ctx).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      // Match Node.revision's lazy raw-writer reconcile, so a response cannot
      // display the advanced revision beside validation for the old number.
      // Called without Node.revision's guards: this field is guarded itself (guardCoreNodeFields), so they have already run.
      const revSeq = await resolveNodeRevision(n, _, ctx);
      if (revSeq !== n.revSeq) return resolveContentValidation({ ...n, revSeq }, ctx);
      const selected = await selectedReport;
      if (!selected.ok) throw selected.error;
      return selected.value;
    },
    validationTasks: (n: { id: string }, _: unknown, ctx: Context) => loadValidationTaskSet(ctx, n.id),
    revision: resolveNodeRevision,
    tags: (node: { tags: string | string[] }) => deserializeTags(node.tags),
    // The referenced asset for a `reference` node carrying data.asset
    // (createAssetReferenceNode / amalit_store_file). Resolves the soft
    // pointer and returns null when it dangles — there is no FK behind
    // data.asset.id (cor:dmo:060:10 reserves the schema-level link), so
    // the asset can be gone or soft-deleted while the node survives.
    //
    // Same-memory asset needs no extra gate: reaching this Node already
    // required its memory's read gate, and an Asset is bound to a
    // Memory, so an asset in that same memory is already in scope.
    //
    // A CROSS-memory pointer does need one. createAssetReferenceNode
    // permits referencing an asset from another memory (read there +
    // write here), and `data` is writable through ordinary node
    // mutations besides — so a hand-written data.asset.id could name an
    // asset in a memory the reader cannot see. Re-gate on the asset's
    // OWN memory in that case; null on failure, since a field that
    // throws would break the whole node read over a stale pointer.
    asset: async (
      n: { memoryId: string; data?: unknown },
      _: unknown,
      ctx: Context,
    ) => {
      // #876: never resolve an asset under impersonation. Every other
      // asset surface denies impersonation outright, and this field
      // would otherwise route around them. Impersonation must never expose an
      // asset identifier, even when the memory gate could read the target.
      //
      // The stakes here are higher than a normal metadata read: asset
      // ids are the credential for the unauthenticated GET /assets/:id
      // hotlink, so disclosing an id effectively grants the bytes.
      if (ctx.impersonation) return null;

      const data = n.data as { asset?: { id?: unknown } } | null | undefined;
      const assetId = data?.asset?.id;
      if (typeof assetId !== 'string' || !assetId) return null;
      const asset = await ctx.db.asset.findUnique({ where: { id: assetId } });
      if (!asset || asset.deletedAt || !asset.memoryId) return null;
      if (asset.memoryId !== n.memoryId) {
        const readable = await canReadMemory(
          ctx.db,
          // A readable parent grants no cross-memory asset access; project
          // the principal, including request binding and credential kind.
          projectAuthContext(ctx),
          asset.memoryId,
        );
        if (!readable) return null;
      }
      return asset;
    },
    // #2193 (cor:acl:110, cor:api:140:03): the memory RECORD, exactly as
    // Query.memory answers it to this caller, else null. The parent that
    // handed out this node authorized the node by its own rule (a Worker's
    // team-visible handoff, an App's install scope), never the memory record,
    // so the record is gated here, once per memory per request. A client that
    // only needs the address has Node.urn / Node.memoryId.
    //
    // A preloaded `memory` is deliberately ignored, never trusted (#474):
    // appNodes preloads a truncated row (id/urn/name/organizationId) for
    // Node.urn, and a preload is no authorization decision either.
    memory: (n: { memoryId: string }, _: unknown, ctx: Context) => loadReadableMemoryRecord(ctx, n.memoryId),
    // #481 — see resolveNodeUrnField.
    urn: (
      n: { id?: string; loc: string; memoryId: string; memory?: { urn?: string } | null },
      _: unknown,
      ctx: Context,
    ) => resolveNodeUrnField({ loc: n.loc, memoryId: n.memoryId, memory: n.memory, nodeId: n.id }, ctx),
    // #881 — the portal link for this node, so a client (the CLI's `node get`,
    // an agent citing a source to a human) hands over a URL instead of
    // assembling one out of a URN spelling the /app/u route may not resolve.
    // Nullable: no configured portal origin ⇒ no link (see lib/portalUrl.ts).
    // Built from the SAME URN the `urn` field returns, so the two can't diverge.
    portalUrl: async (
      n: { id?: string; loc: string; memoryId: string; memory?: { urn?: string } | null },
      _: unknown,
      ctx: Context,
    ) => portalUrlForUrn(await resolveNodeUrnField({ loc: n.loc, memoryId: n.memoryId, memory: n.memory, nodeId: n.id }, ctx)),
    // #1885 — stamped by the effective-system-memory reads (markInherited);
    // absent everywhere else, which reads as not inherited.
    inheritedFrom: (n: { inheritedFrom?: InheritedFrom }) =>
      n.inheritedFrom ? { agentId: n.inheritedFrom.agentId, agentUrn: emitEntityUrnV2('agent', n.inheritedFrom.agentUrn) } : null,
  };

export const coreTypeResolvers = {
  // #1591: approval status joins the node's own fields; #1610 the Worker / Agent attribution with it; #1632 signing.
  Node: guardCoreNodeFields({ ...nodeFields, ...nodeApprovalFieldResolvers.Node, ...nodeAttributionFieldResolvers.Node, ...commentFieldResolvers.Node, ...signingFieldResolvers.Node }),
  GraphEdge: {
    // #2124 — same strict projection as Edge.governedKind.
    governedKind: (e: { governedKind?: unknown }) => projectGovernedKind(e.governedKind),
  },
  Edge: {
    /** hadron-server#6049 — the marker the save that returned this Edge left; null on every other Edge read. */
    sourceEdgeSetSeq: (e: object) => attachedEdgeSetMark(e),
    // `Edge.source` / `Edge.target` are NULLABLE (`Node`) in the schema, for two
    // reasons:
    //   (1) callers preload only the relevant endpoint per direction (e.g.
    //       nodeById does `outgoingEdges: { include: { target: true } }` — source
    //       is NOT loaded — and the mirror for incomingEdges). The unloaded side
    //       is lazily loaded by FK, memoized per request (edges in a list share
    //       endpoints — e.g. every outgoing edge of one node shares its source),
    //       so each endpoint node is read at most once per request. #381.
    //   (2) #781 — cross-memory endpoint gate. A cross-memory edge (source in
    //       memory A, target in memory B) is reachable by a caller who can read
    //       only ONE side (e.g. Node.incomingEdges surfaces an edge whose source
    //       lives in a memory the caller never authorized). The endpoint
    //       resolvers previously loaded the node by FK with no re-check, leaking
    //       the far node's data across tenants. resolveEdgeEndpoint gates a
    //       CROSS-memory endpoint on the caller's read access to its OWN memory;
    //       a SAME-memory edge's endpoints sit in the already-authorized memory
    //       (every surface that surfaced this edge authorized that memory), so
    //       they need no per-endpoint check. Denied ≡ null.
    source: (e: { memoryId?: string; sourceId: string; targetId: string; source?: unknown; target?: unknown }, _: unknown, ctx: Context, info?: GraphQLResolveInfo) =>
      resolveEdgeEndpoint(ctx, e, 'source', identityOnlyEdgeEndpoint(info)),
    target: (e: { memoryId?: string; sourceId: string; targetId: string; source?: unknown; target?: unknown }, _: unknown, ctx: Context, info?: GraphQLResolveInfo) =>
      resolveEdgeEndpoint(ctx, e, 'target', identityOnlyEdgeEndpoint(info)),
    // #481 parity — edges are loc-addressed peers of nodes (spec 037), so
    // they carry their fully-qualified URN the same way. Edge.memoryId is the
    // denormalized SOURCE-side memory, which is exactly the URN's memory.
    // #2124 — the edge's own stored kind through the one strict projection.
    governedKind: (e: { governedKind?: unknown }) => projectGovernedKind(e.governedKind),
    urn: async (e: { loc: string; memoryId: string }, _: unknown, ctx: Context) => {
      const memUrn = await loadMemoryUrn(ctx, e.memoryId);
      if (!memUrn) return `${urnPrefix('edge')}unknown:${e.loc}`;
      try {
        return emitEdgeUrnV2(memUrn, e.loc);
      } catch (err) {
        console.warn(`[Edge.urn] failed to emit v2 edge urn for memory "${memUrn}":`, err);
        // Best-effort flat-v2 fallback (single colon, never throws) — see the
        // Node.urn note on not re-canonicalizing a malformed stored value.
        return bestEffortFlatNodeUrn('edge', memUrn, e.loc);
      }
    },
    // #1151: edge attribution, gated on the edge's own memory.
    ...nodeAttributionFieldResolvers.Edge,
  },
  NodeRevision: {
    // #1838 — the per-revision answer, from the one shared derivation.
    revisionApproval: async (nv: { nodeId: string; revNo: number | null }, _: unknown, ctx: Context) => {
      const { state, record } = nv.revNo == null
        ? { state: 'NOT_APPROVED' as const, record: null }
        : await revisionApprovalOf(ctx.db, nv.nodeId, nv.revNo);
      return {
        state,
        approved: state === 'APPROVED',
        recordedAtRevision: record?.revision ?? null,
        approvedBy: record?.approvedBy ?? null,
        approvedByInfo: record?.approvedByInfo ?? null,
        approvedAt: record?.approvedAt ?? null,
      };
    },
    authorship: (nv: AuthoredState, _: unknown, ctx: Context) => resolveAuthorship(nv, ctx),
    updatedUsing: (nv: Partial<TaskUsedRecord>, _: unknown, ctx: Context) => resolveUpdatedUsing(nv, ctx),
    contentValidation: (
      nv: { nodeId: string; memoryId: string | null; revNo: number | null },
      _: unknown,
      ctx: Context,
    ) => resolveContentValidation(nv, ctx),
    // #696 — the computed end-anchored noderev URN. Null for legacy rows with
    // no revNo, and for the rare multi-segment per-user memory the flat shape
    // can't express (the compose helper throws → served as null, never crashes).
    urn: async (
      nv: { loc: string; revNo?: number | null; memoryId?: string | null; nodeId: string },
      _: unknown,
      ctx: Context,
    ) => {
      if (nv.revNo == null) return null;
      // Reuse the request-memoized memory-urn loader (the same one Node.urn /
      // Edge.urn use) so a revision-list surface doesn't N+1 (#696 review).
      let memUrn: string | null = nv.memoryId ? await loadMemoryUrn(ctx, nv.memoryId) : null;
      if (!memUrn) {
        // Legacy rows (null memoryId) — fall back to the node's current memory.
        const node = await ctx.db.node.findUnique({
          where: { id: nv.nodeId },
          select: { memoryId: true },
        });
        memUrn = node?.memoryId ? await loadMemoryUrn(ctx, node.memoryId) : null;
      }
      if (!memUrn) return null;
      try {
        return composeNodeRevUrn(memUrn, nv.loc, nv.revNo);
      } catch {
        return null;
      }
    },
    // Prisma reads a NULL scalar list as [] already; belt-and-suspenders for
    // rows that arrive from raw queries (#620 legacy rows).
    changes: (nv: { changes?: string[] | null }) => nv.changes ?? [],
    // #617/#619/#620 — resolve the revision's editor to PUBLIC identifiers
    // only: handle + urn, never name/email. Candidates in preference order:
    //   1. editedBy — post-#620 this holds ONLY a User id;
    //   2. createdBy — legacy rows captured `userId ?? clientId` here (user
    //      preferred), which resolves history the #620 migration couldn't
    //      backfill (#619);
    //   3. editedByInfo — identity-string forms: 'github:<login>' resolves
    //      via the linked GitHub username (case-insensitive), 'email:<addr>'
    //      via the account email, 'user:<id>' by PK (#619).
    // A non-resolving principal, a deleted user, or a handle-less user all
    // yield null (the portal falls back to the raw strings). handle/urn are
    // the same public identifiers the `users` search exposes, so no
    // per-caller visibility gate is needed (and no PII can leak — none is
    // returned).
    editedByUser: async (
      nv: { editedBy?: string | null; createdBy?: string | null; editedByInfo?: string | null },
      _: unknown,
      ctx: Context,
    ) => resolveRevisionEditor(ctx, [nv.editedBy, nv.createdBy, nv.editedByInfo]),
    // #620 — same public-identifier resolution for the (reserved) approver.
    approvedByUser: async (nv: { approvedBy?: string | null }, _: unknown, ctx: Context) =>
      resolveRevisionEditor(ctx, [nv.approvedBy]),
    ...nodeAttributionFieldResolvers.NodeRevision,
  },
  Asset: {
    urn: async (a: { id: string; memoryId: string }, _: unknown, ctx: Context) => {
      const memory = await ctx.db.memory.findUnique({
        where: { id: a.memoryId },
        select: { urn: true },
      });
      if (!memory) return `${urnPrefix('asset')}unknown:assets:${a.id}`;
      try {
        return emitAssetUrnV2(memory.urn, a.id);
      } catch (err) {
        console.warn(`[Asset.urn] failed to emit v2 asset urn for memory "${memory.urn}":`, err);
        return assetUrn(memory.urn, a.id);
      }
    },
    // The unauthenticated hotlink (see src/api/assetPublic.ts). Mirrors
    // exactly what that route will actually serve — null whenever the
    // route would 404 — so a client never shows a "copy link" action
    // for a URL that cannot work: no canonical origin configured, a
    // non-CLEAN scan, or an encrypted memory (never hotlinkable, since
    // an anonymous request holds no session key to decrypt the
    // storage key with).
    publicUrl: async (
      a: { id: string; memoryId: string | null; scanStatus: string; deletedAt: Date | null; publicLinkEnabled: boolean },
      _: unknown,
      ctx: Context,
    ) => {
      if (a.deletedAt || !a.memoryId || a.scanStatus !== 'CLEAN') return null;
      const memory = await ctx.db.memory.findUnique({
        where: { id: a.memoryId },
        select: { isEncrypted: true, deletedAt: true },
      });
      // Soft-deleted memory: the route 404s these, so offering the link
      // would be offering a dead one.
      if (!memory || memory.deletedAt || memory.isEncrypted) return null;
      // #1667: the per-asset opt-in. OFF (the default) serves nothing.
      if (!a.publicLinkEnabled) return null;
      return publicAssetUrl(a.id);
    },
    // #1667 — exactly the deployment switch; see the SDL doc.
    publicLinkAvailable: () => isPublicHotlinkEnabled(),
    // #1667 — the caller's current manager capability for this asset's memory.
    canManagePublicLink: async (
      a: { memoryId: string | null; deletedAt: Date | null },
      _: unknown,
      ctx: Context,
    ) => {
      if (a.deletedAt || !a.memoryId || !ctx.userId || ctx.impersonation) return false;
      const memory = await ctx.db.memory.findUnique({ where: { id: a.memoryId }, select: PUBLIC_LINK_MEMORY_SELECT });
      return memory ? canManageAssetPublicLink(ctx, memory) : false;
    },
  },
  Memory: {
    // #956: the tenant owner's user id, behind this memory's own record read gate (PUBLIC readers included, as ruled).
    // A platform ADMIN reads a person-owned Agent (requireAgentAccess) but not a person-owned memory (the record gate, spec 047
    // strict owner), so the same admin sees an id on one and null on the other: the field follows each item's own gate.
    ownerUserId: async (m: { id: string; ownerUserId?: string | null; deletedAt?: Date | null }, _: unknown, ctx: Context) => {
      if (m.ownerUserId === null || m.deletedAt) return null;
      const own = ownIdIfCaller(ctx, m);
      if (own) return own;
      // #8700: the owner is part of a metadata record, admitted when `memory(ref)` marked it (the record gate refuses it).
      if (isMetadataOnlyRecord(m)) return m.ownerUserId ?? null;
      const memory = await loadReadableMemoryRecord(ctx, m.id) as { ownerUserId: string | null } | null;
      return memory?.ownerUserId ?? null;
    },
    // #5688: a row does not grant access to a nested memory; repeat the record read gate.
    canDelete: async (m: { id: string }, _: unknown, ctx: Context) => {
      try {
        // #8700: a metadata record's delete verdict is the delete gate's own, on the row `memory(ref)` admitted and marked.
        const memory = (isMetadataOnlyRecord(m) ? m : await loadReadableMemoryRecord(ctx, m.id)) as import('../../../../../generated/prisma/index.js').Memory | null;
        if (!memory) return null;
        if (isReadOnlyImpersonation(ctx) || (!ctx.userId && !ctx.appId)) return false;
        try { await requireMemoryDeleteAccess(ctx, memory); }
        catch (error) { if (isAuthorizationDenial(error)) return false; throw error; }
        return !isUndeletableSystemMemory(memory);
      } catch (error) {
        console.warn(`[Memory.canDelete] evaluation failed for ${m.id}:`, error);
        return null;
      }
    },
    // A nested Memory parent is not independent authorization to expose per-file locs.
    lastSyncReport: async (m: { id: string }, _: unknown, ctx: Context) => {
      const record = await loadReadableMemoryRecord(ctx, m.id) as { lastSyncReport: string | null } | null;
      return record?.lastSyncReport ?? null;
    },
    // #5431: the deployment's platform cap over the stored value, read per call. It says nothing about the memory
    // beyond `maxRevCount`, which the same parent already carries.
    effectiveMaxRevCount: (m: { maxRevCount: number }) => effectiveMaxRevCount(m.maxRevCount),
    // #606: whether a write would be allowed for THIS caller: the memory write gate's answer, and false under read-only
    // impersonation (resolvers.helpers canWriteMemoryRecord).
    // A failure that is not the gate's refusal answers null (unknown), logged, so one memory cannot null a list.
    canWrite: async (m: { id: string }, _: unknown, ctx: Context) => {
      // #9906: the App key that reads private memory writes nothing, so it is never told a write would be allowed.
      if (ctx.readOnlyKey) return false;
      try {
        return await canWriteMemoryRecord(ctx, m.id);
      } catch (err) {
        console.warn(`[Memory.canWrite] write gate failed for memory ${m.id}; answering null:`, err);
        return null;
      }
    },
    // A Memory reader may be external to its owning org. The nested object
    // exposes org policy and relations, so apply organization(ref:)'s gate.
    organization: (g: { organizationId: string | null }, _: unknown, ctx: Context) =>
      g.organizationId ? loadReadableNestedOrganization(ctx, g.organizationId) : null,
    // 005-agent-subscription FR-024: userId is gated. Resolves to the
    // actual User.id only for the memory owner or ADMIN/OWNER of the
    // memory's organization. End users querying other users' memories
    // get null even when the underlying value is non-null.
    userId: (
      g: { userId?: string | null; organizationId: string },
      _: unknown,
      ctx: Context,
    ) => {
      if (!g.userId) return null;
      // Memory owner can always see
      if (ctx.userId === g.userId) return g.userId;
      // ADMIN/OWNER of the memory's org can see (for governance)
      if (
        ctx.organizationId === g.organizationId &&
        (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER'))
      ) {
        return g.userId;
      }
      // Platform ADMIN/OWNER also see
      if (ctx.roles?.includes('ADMIN') || ctx.roles?.includes('OWNER')) {
        return g.userId;
      }
      return null;
    },
    // #766 — derived shareability signal. A memory can be shared with an
    // individual user via MemoryShare only when class = 'personal' (spec 023
    // FR-018); this lets the CLI/portal gate the share action up front instead
    // of surfacing InvalidMemoryClassForShareError at execution time.
    // #6909 part 1: and not encrypted (an encrypted memory is not shared yet; createMemoryShare refuses it).
    shareable: async (g: { id: string; class?: string; isEncrypted?: boolean }, _: unknown, ctx: Context) => {
      // Partial-select-safe: some query paths select Memory without `class`
      // (mirrors the `shares` resolver). Fetch it rather than defaulting to
      // false for a real personal memory.
      if (g.class !== undefined && g.isEncrypted !== undefined) return g.class === 'personal' && !g.isEncrypted;
      const m = await ctx.db.memory.findUnique({
        where: { id: g.id },
        select: { class: true, isEncrypted: true },
      });
      return m?.class === 'personal' && !m.isEncrypted;
    },
    // 023-app-shape US3: cross-user grants on this Memory. Empty for
    // non-personal-class memories. Visible to (a) the principal
    // (memory.userId) alone since #1647: no org-admin or platform-admin branch.
    // Grantees can read their own shares via User.memorySharesGranted
    // (out of scope here; can be added if a portal page needs it).
    shares: async (
      g: { id: string; class?: string; userId?: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      // #5797: ONE predicate, shared with `canSeeShares`, so the two cannot drift. Everyone else gets the empty list.
      if (!(await callerMayReadShares(ctx, g))) return [];
      const rows = await ctx.db.memoryShare.findMany({
        where: { memoryId: g.id },
        orderBy: { createdAt: 'asc' },
      });
      // #6561: `ended` for the whole list from ONE clock read, and none when no row has an end time.
      if (!rows.some((r) => r.endsAt !== null)) return rows.map((r) => ({ ...r, ended: false }));
      const now = (await databaseNow(ctx.db)).getTime();
      return rows.map((r) => ({ ...r, ended: r.endsAt !== null && r.endsAt.getTime() <= now }));
    },
    /**
     * #9342 (cor:api:120:04): a page of `shares` itself (called at request time, so the guarded resolver), in its order
     * (createdAt) with the grantee id breaking a tie. Everyone `shares` answers empty gets an empty page with total 0.
     */
    sharesPage: pageOfField('shares', (): unknown => coreTypeResolvers.Memory.shares, createdAtThen('granteeId')),
    /**
     * #9342: a page of `subscriptions`, which has no resolver of its own (the parent's preloaded rows, MEMORY_INCLUDE): the page
     * reads the same property, in its order (createdAt) with the subscription id breaking a tie.
     */
    subscriptionsPage: pageOfField('subscriptions', (): unknown => (coreTypeResolvers.Memory as Record<string, unknown>).subscriptions, createdAtThen('id')),
    // #5797 (cor:dmo:060:08, Proposed): whether the caller may read this memory's share list, derived by the predicate `shares` calls.
    canSeeShares: async (
      g: { id: string; class?: string; userId?: string | null },
      _: unknown,
      ctx: Context,
    ) => callerMayReadShares(ctx, g),
    // #778: the CALLER'S OWN share of this memory (they are the grantee),
    // or null. Grantee-readable, and safe where `shares` is not: it reads at
    // most the single row keyed on the composite PK (memoryId, ctx.userId), so
    // it can never surface a co-grantee. Row existence IS the gate — a row only
    // exists for a personal-class memory the caller was granted, so no class
    // check is needed. null for a non-grantee or an App-key caller (no userId).
    // Lets the portal render "Shared by @grantor" + the role on each
    // shared-with-me row (MemoryShare exposes grantor + role).
    myShare: async (g: { id: string }, _: unknown, ctx: Context) => {
      if (!ctx.userId) return null;
      // #6561: null once the share has ended, as after a revoke (QLH = A: the grantee sees nothing).
      return ctx.db.memoryShare.findFirst({
        where: { memoryId: g.id, granteeId: ctx.userId, ...(await liveShareWhere(ctx.db)) },
      });
    },
    // 023-app-shape US4: team membership rows on this memory. Empty
    // for non-group-class memories. Visible to current members (any
    // role), ADMIN/OWNER of the memory's owning org, and platform
    // ADMIN/OWNER. Non-members of a group memory get an empty list
    // even if they happen to be in the org but not on the team.
    members: async (
      g: { id: string; class?: string; organizationId?: string | null },
      _: unknown,
      ctx: Context,
    ) => {
      // Partial-select-safe: some query paths (e.g. `appNodes`)
      // select Memory with only { id, urn, name, organizationId }
      // or even less. Fetch the missing scoping fields rather than
      // silently returning `[]` for a real group memory.
      let cls = g.class;
      let orgId = g.organizationId;
      if (cls === undefined || orgId === undefined) {
        const m = await ctx.db.memory.findUnique({
          where: { id: g.id },
          select: { class: true, organizationId: true },
        });
        if (!m) return [];
        cls = m.class;
        orgId = m.organizationId;
      }
      if (cls !== 'group') return [];
      // #6784: the audience is the one predicate Query.memoryMembers shares.
      if (!(await canListMemoryMembers(ctx, { id: g.id, organizationId: orgId ?? null }))) return [];
      return ctx.db.memoryMember.findMany({
        where: { memoryId: g.id },
        orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
      });
    },
    // Emit the stored urn as canonical grammar v2 (`hrn:mem:<root>:<slug>`),
    // whatever shape it is stored in. `safeCanonicalUrn` routes root entity
    // types to `emitEntityUrnV2` (#697 Stage 2), which collapses `::` and
    // strips an `@` sigil itself — so a v1 chain, a legacy single-colon row and
    // an already-v2 row all land on the same output, and no pre-normalization
    // is needed here.
    //
    // This used to promote single-colon rows to the spec-021 `::` form via
    // `legacyMemoryUrnToCanonical` first, guarded by an `includes('::')` branch.
    // Both are now redundant: the emitter re-collapses whatever the promotion
    // produced. The branch was NOT dead, though — it was load-bearing FOR the
    // promotion, because `legacyMemoryUrnToCanonical` assumes single-colon
    // input and turns `acme.com::dev` into an empty atom. Removing the
    // promotion is what makes the branch removable. Pinned by
    // `resolvers.memoryUrnEmission.test.ts`. This also matches the sibling
    // Agent/App/Org resolvers, which have always called `safeCanonicalUrn`
    // directly.
    urn: (g: { urn?: string | null }) => {
      const urn = g.urn;
      if (!urn) throw new Error('Memory URN is required but not found (partial query?)');
      return safeCanonicalUrn('memory', urn);
    },
    portalUrl: (g: { urn?: string | null }) => portalUrlOfEntity('memory', g.urn),
    // #1325: the memory's config; and its vector index.
    ...memoryConfigFieldResolvers.Memory,
    ...memoryVectorIndexFieldResolvers.Memory,
    ...memoryRemoteImagesFieldResolvers.Memory,
  },
  // 023-app-shape US3: asymmetric cross-user grant on personal-class memory.
  MemoryShare: {
    // #6561: the share's end time has passed on the database clock. Read from the row at resolve time, never stored: no job
    // sets it. Only the owner's `Memory.shares` list and the mutation payloads reach it; the grantee's `myShare` is null once ended.
    ended: async (s: { memoryId: string; granteeId: string; endsAt?: Date | null; ended?: boolean }, _: unknown, ctx: Context) => {
      if (s.endsAt === null) return false;
      if (s.ended !== undefined) return s.ended; // `Memory.shares` judged the whole list against one clock read
      const rows = await ctx.db.$queryRaw<Array<{ ended: boolean }>>`
        SELECT (ends_at IS NOT NULL AND ends_at <= (clock_timestamp() AT TIME ZONE 'UTC')) AS ended FROM memory_shares
        WHERE memory_id = ${s.memoryId} AND grantee_id = ${s.granteeId}`;
      return rows[0]?.ended ?? false;
    },
    // #2509: the record as Query.memory answers it, else null; a preloaded `memory` is never trusted (#474).
    memory: (s: { memoryId: string }, _: unknown, ctx: Context) => loadReadableMemoryRecord(ctx, s.memoryId),
    grantee: async (s: { granteeId: string; grantee?: unknown }, _: unknown, ctx: Context) =>
      s.grantee ?? ctx.db.user.findUnique({ where: { id: s.granteeId } }),
    grantor: async (s: { grantorId: string; grantor?: unknown }, _: unknown, ctx: Context) =>
      s.grantor ?? ctx.db.user.findUnique({ where: { id: s.grantorId } }),
  },
  // 023-app-shape US4: symmetric team membership on group-class memory.
  MemoryMember: {
    // #2509: the record as Query.memory answers it, else null; a preloaded `memory` is never trusted (#474).
    memory: (m: { memoryId: string }, _: unknown, ctx: Context) => loadReadableMemoryRecord(ctx, m.memoryId),
    user: async (m: { userId: string; user?: unknown }, _: unknown, ctx: Context) =>
      m.user ?? ctx.db.user.findUnique({ where: { id: m.userId } }),
  },
  MemorySubscription: {
    // A readable Memory may list subscribers outside the caller's orgs. Ignore
    // the eager relation and apply organization(ref:)'s gate to each org.
    organization: (s: { organizationId: string }, _: unknown, ctx: Context) =>
      loadReadableNestedOrganization(ctx, s.organizationId),
  },
  /** The two fields `core` adds to `auth`'s `Organization`. */
  Organization: {
    /**
     * #2557: a subscription row is not itself a memory read grant. Filter its
     * memory through the shared record gate (cor:acl:010:01) before exposing
     * MemorySubscription.memory, whose non-null contract is preserved.
     */
    subscriptions: async (
      org: { id: string; subscriptions?: Prisma.MemorySubscriptionGetPayload<{ include: typeof ORG_INCLUDE.subscriptions.include }>[] },
      _: unknown,
      ctx: Context,
    ) => {
      if (isClosedOrganization(org)) return []; // closed to this caller (cor:acl:110:02 S3): lists nothing
      const rows = org.subscriptions ?? await orgSubscriptionsOf(ctx, org.id);
      const readable = await filterReadableMemoryRecords(ctx, rows.map(row => row.memory));
      const readableIds = new Set(readable.map(memory => memory.id));
      return rows.filter(row => readableIds.has(row.memoryId));
    },
    /** #9342 (cor:api:120:04): a page of `subscriptions` itself, in its order (createdAt) with the id breaking a tie. */
    subscriptionsPage: pageOfField('subscriptions', (): unknown => coreTypeResolvers.Organization.subscriptions, createdAtThen('id')),
    /** #9342: a page of `memories` itself, in its order (name) with the id breaking a tie. */
    memoriesPage: pageOfField('memories', (): unknown => coreTypeResolvers.Organization.memories, sameValueThen('name', 'id')),
    /** Every org-list record uses the point-read gate (cor:acl:010:01, #1626). */
    memories: async (
      org: { id: string; memories?: Prisma.MemoryGetPayload<{ include: typeof ORG_INCLUDE.memories.include }>[] },
      _: unknown,
      ctx: Context,
    ) => {
      if (isClosedOrganization(org)) return []; // closed to this caller (cor:acl:110:02 S3): lists nothing
      const rows = org.memories ?? await orgMemoriesOf(ctx, org.id);
      return filterReadableMemoryRecords(ctx, rows);
    },
  },
};

/**
 * #8700: core's `Memory` fields outside a metadata record's list, guarded once, here (`metadataOnlyRecord.ts`). Core's endpoint
 * and `/graphql` both serve these functions (#7871: one resolver for a field at both endpoints), and the composition guards
 * only the fields it adds. In place, so the literal above stays the one the cross-parent manifest reads.
 */
Object.assign(coreTypeResolvers, guardMetadataOnlyFields(coreTypeResolvers, coreTypeDefs));
