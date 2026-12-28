/**
 * The App-addressed node lists: `Query.appMemoryScope`, `Query.appNodes` and `Query.appNodesPage`.
 *
 * Moved verbatim out of `core`'s `nodeQueries` (resolvers.query.node.ts) (#6153), with the helpers only they use
 * (`AppNodesFilter`, `appNodesRead`, `ADMITTING_SOURCES`, `APP_NODES_INCLUDE`, `finishAppNodes`): they address an App and
 * read its scope through `platform`'s `resolveAppNodeScope` / `appMemoryScopePage`, and the memory layer imports nothing
 * from the modules above it. The composed `Query` map spreads this map; the fields, their gates, the order of their
 * refusals and their answers (the `nodesUsed` read included) are unchanged.
 */
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { tagsFilter } from '../../../../../shared/integrations/db/provider.js';
import { type Context, pageArgs, resolveOrgScope } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { nodeTypesOrRefuse } from '../../../../core/api/graphql/schema/resolvers.query.node.js';
import { recoveryMemoryIds } from '../../../../core/api/graphql/schema/resolvers.recovery.js';
import { markAdmittedMemories } from '../../../../core/api/graphql/schema/resolvers.nodeBatchEdges.js';
import { escapePrismaLikePattern } from '../../../../core/lib/literalLocPrefix.js';
import { approvalStatePrismaWhere, type NodeApprovalState } from '../../../../core/lib/nodeApproval.js';
import { COMMENT_NODE_TYPE } from '../../../../core/lib/comments/index.js';
import { contentScopeWhere, effectiveContentScope } from '../../../../core/lib/comments/scope.js';
import { edgeDisplayOrder, outgoingEdgeRows } from '../../../../core/lib/edgeOrder.js';
import { decryptNodesBatch } from '../../../../core/lib/nodeCrypto.js';
import { nodesUsed, toNodeRefs } from '../../../../core/lib/nodeUse.js';
import { markInherited, retainEffective } from '../../../lib/effectiveSystemMemory.js';
import { appMemoryScopePage, resolveAppNodeScope, type AppMemorySourceKind } from './resolvers.appMemoryScope.js';
import { listedChannelsWhere } from '../../../lib/listedChannels.js';

type AppNodesFilter = {
    hasOpenThreads?: boolean | null;
    // Memory-scope fields — NOT supported by appNodes (the App's scope is
    // authoritative). Present only so we can reject them explicitly.
    memoryRefs?: string[] | null;
    memoryClasses?: string[] | null;
    nodeType?: string | null;
    /** #3113 */
    nodeTypes?: string[] | null;
    /** #5637 — accepted and ignored: appNodes applies no node-type default. */
    allNodeTypes?: boolean | null;
    objectType?: string | null;
    tags?: string[] | null;
    isRunnable?: boolean | null;
    role?: string | null;
    locPrefix?: string | null;
    /** #2832 — findNodes only; rejected by both App list forms. */
    childrenOf?: string | null;
    /** #5556 — findNodes only; rejected by both App list forms. */
    locs?: unknown;
    /** #3427 — findNodes only; rejected by both App list forms (an empty `{}` counts as present). */
    where?: unknown;
    createdBy?: string | null;
    updatedAfter?: string | null;
    updatedBefore?: string | null;
    includeDeleted?: boolean | null;
    /** #1591 */
    approvalState?: NodeApprovalState | null;
    /** #8504: leave out the roots of the Channels `channels(filter: {appRef})` lists to this caller for this App. */
    excludeChannelRoots?: boolean | null;
};

/**
 * The admission, validation and `where` shared by `appNodes` and `appNodesPage` (#2212 A2): ONE
 * computation, so the list and the page cannot disagree about who may read what. An unknown or malformed
 * App ref and an unauthorized caller THROW from `resolveAppNodeScope`, exactly as `appNodes` always has;
 * `null` is returned only for its existing empty arms (a soft-deleted organization, an empty accessible
 * scope). The one `where` serves both the rows and `total`, so `total` counts exactly the rows the old
 * field would return without a limit (cor:api:120:04).
 */
async function appNodesRead(ctx: Context, appRef: string, filter: AppNodesFilter | null | undefined) {
  // #2190 (cor:dmo:050:17) — admission and the memory scope are ONE
  // computation, shared with appMemoryScope: a second copy would drift.
  // #3113 — validated before the scope, so an unknown or denied App refuses a bad list the same way.
  // #2832: reject an unsupported narrowing filter before any App lookup, in both list forms.
  if (filter?.hasOpenThreads != null) {
    throw new GraphQLError('appNodes: filter.hasOpenThreads is not supported. Use findNodes to filter open threads.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  if (filter?.childrenOf != null) {
    throw new GraphQLError('appNodes: filter.childrenOf is not supported. Use findNodes to read direct children.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  // #5556: the same kind of refusal, before the App lookup; the list is never echoed.
  if (filter?.locs != null) {
    throw new GraphQLError('appNodes: filter.locs is not supported. Use findNodes to read the nodes at a list of locs.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  // #3427: `where` is the same kind of refusal, before the App lookup and with a fixed message (the predicate is never echoed).
  if (filter?.where != null) {
    throw new GraphQLError('appNodes: filter.where is not supported. Use findNodes to filter on node properties.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  const nodeTypes = nodeTypesOrRefuse(filter, 'appNodes');
  const scope = await resolveAppNodeScope(ctx, appRef);
  if (!scope) return null;
  const { inheritance } = scope;
  const memoryIds = inheritance.memoryIds;

  // #525 — optional node-level NodeFilter, pushed server-side so callers
  // (e.g. an App's runnable-task picker) can request `{ isRunnable: true }`
  // without fetching everything and filtering client-side. The App's memory
  // scope stays authoritative, and unlike findNodes we do NOT impose the
  // default `nodeType != 'system'` exclusion — appNodes deliberately
  // surfaces the system memory (#524).
  const f = filter ?? {};
  const badInput = (msg: string) =>
    new GraphQLError(msg, { extensions: { code: 'BAD_USER_INPUT' } });
  // #526 review — NodeFilter carries memory-scope fields that appNodes can't
  // honor (its scope is the App's memories). Reject rather than silently
  // ignore them, so a caller who assumed they scoped fails fast instead of
  // getting a surprising superset. Use findNodes for cross-memory scoping.
  if (f.memoryRefs?.length || f.memoryClasses?.length) {
    throw badInput(
      'appNodes: filter.memoryRefs / filter.memoryClasses are not supported — ' +
        "the App's installed-agent memories are the authoritative scope. " +
        'Use findNodes for cross-memory scoping.',
    );
  }
  if (f.updatedAfter && Number.isNaN(Date.parse(f.updatedAfter))) {
    throw badInput('appNodes filter.updatedAfter must be a valid date string.');
  }
  if (f.updatedBefore && Number.isNaN(Date.parse(f.updatedBefore))) {
    throw badInput('appNodes filter.updatedBefore must be a valid date string.');
  }

  const recoverableAppMemoryIds = f.includeDeleted ? await recoveryMemoryIds(ctx, memoryIds) : [];
  // #8504 (cor:dmo:090:01; Petra's decision B): `true` leaves out the root of every Channel that `channels(filter: {appRef})`
  // lists to this caller for this App, through the same predicate (`listedChannelsWhere`), so a root is in exactly one of the
  // App page's two lists and the option shows nothing about a Channel the caller cannot list. It is part of the `where`, so
  // `total` and every page count only what remains. Only live Channels are listed, so a deleted Channel's root is not left
  // out under `includeDeleted`. `false`, null and omitted add nothing.
  // `channels(filter: {appRef})` with no orgRef: the same org-scope resolution, then the same predicate, read in the
  // database under NOT (no id list, so no bound on how many Channels the App has). The predicate is null-safe under NOT.
  const channelOrgScope = f.excludeChannelRoots === true ? await resolveOrgScope(ctx, null) : null;
  // No org scope: channels() answers nothing, so nothing is left out. Not reachable today: `resolveOrgScope(ctx, null)` returns
  // null only for a named org the caller is not in (pinned in resolvers.appNodesExcludeChannelRoots8504.test.ts). The branch
  // mirrors `channels`' early return, and keeps a later change to resolveOrgScope from widening what this option leaves out.
  const notListedChannelRoot: Prisma.NodeWhereInput | null = !channelOrgScope ? null
    : { NOT: { channel: { is: await listedChannelsWhere(ctx, { scopedOrgId: channelOrgScope.scopedOrgId, appId: scope.appId }) } } };
  const where: Prisma.NodeWhereInput = {
    memoryId: { in: memoryIds },
    ...(f.includeDeleted ? {} : { deletedAt: null }),
    ...(nodeTypes ? { nodeType: { in: nodeTypes } } : f.nodeType ? { nodeType: f.nodeType } : {}),
    ...(f.objectType ? { objectType: f.objectType } : {}),
    ...(f.isRunnable != null ? { isRunnable: f.isRunnable } : {}),
    ...(f.role != null
      ? {
          OR: [
            { role: f.role },
            { role: { startsWith: escapePrismaLikePattern(`${f.role}.`) } },
          ],
        }
      : {}),
    ...(f.tags?.length ? tagsFilter(f.tags) : {}),
    ...(f.locPrefix ? { loc: { startsWith: escapePrismaLikePattern(f.locPrefix) } } : {}),
    ...(f.createdBy ? { createdBy: f.createdBy } : {}),
    ...((f.updatedAfter || f.updatedBefore)
      ? { updatedAt: {
          ...(f.updatedAfter ? { gte: new Date(f.updatedAfter) } : {}),
          ...(f.updatedBefore ? { lte: new Date(f.updatedBefore) } : {}),
        } }
      : {}),
    ...approvalStatePrismaWhere(f.approvalState, ctx.db),
    // #1607 (cor:dmo:110:06) — approval and mint status sets never contain comments.
    // #1607 + #1608 — no comments in status sets; content, comments or
    // both by contentScope (CONTENT by default, cor:dmo:110:08).
    AND: [
      ...(f.includeDeleted ? [{ OR: [{ deletedAt: null }, { memoryId: { in: recoverableAppMemoryIds }, nodeType: { not: COMMENT_NODE_TYPE } }] }] : []),
      ...(f.approvalState != null ? [{ nodeType: { not: COMMENT_NODE_TYPE } }] : []),
      ...((sw) => (sw ? [sw] : []))(contentScopeWhere(effectiveContentScope(f))),
      ...(inheritance.excludeNodeIds.length > 0 ? [{ id: { notIn: inheritance.excludeNodeIds } }] : []),
      ...(notListedChannelRoot ? [notListedChannelRoot] : []),
    ],
  };
  const admitted = new Set([...scope.sources].filter(([, s]) => s.some((x) => ADMITTING_SOURCES.has(x.kind))).map(([id]) => id));
  return { where, inheritance, admitted };
}

/**
 * The scope sources that admit a memory itself; an inherited base is in scope through its child only. ATTACHED is left out
 * on purpose (#6563): the caller reads an attached memory in their own right, so the node-edge listing needs no widening
 * for it, and a scope source gives no access (cor:dmo:060:22).
 */
export const ADMITTING_SOURCES: ReadonlySet<string> = new Set<AppMemorySourceKind>(['AGENT_SYSTEM', 'AGENT_LINK', 'TEAM_SPACE', 'APP_MEMORY']);

/** Everything a returned `appNodes` / `appNodesPage` row carries. */
const APP_NODES_INCLUDE = {
  outgoingEdges: outgoingEdgeRows(),
  incomingEdges: { include: { source: true }, orderBy: edgeDisplayOrder() },
  memory: { select: { id: true, urn: true, name: true, organizationId: true } },
} satisfies Prisma.NodeInclude;

/** A row as `appNodes` / `appNodesPage` read it: the node plus `APP_NODES_INCLUDE`. */
type AppNodeRow = Prisma.NodeGetPayload<{ include: typeof APP_NODES_INCLUDE }>;

/**
 * Re-check what was read against the effective set now (P2-1), then decrypt, mark inherited and record
 * the reads, for the rows RETURNED only. Splices the dropped rows out of `rows`.
 */
async function finishAppNodes(
  ctx: Context, rows: AppNodeRow[], inheritance: Parameters<typeof retainEffective>[2], admitted: ReadonlySet<string>,
): Promise<AppNodeRow[]> {
  // The exclusion list was a snapshot: re-check what was read (P2-1).
  const kept = new Set((await retainEffective(ctx.db, rows, inheritance)).map((r) => r.id));
  for (let i = rows.length - 1; i >= 0; i--) if (!kept.has(rows[i]!.id)) rows.splice(i, 1);
  await decryptNodesBatch(ctx.db, rows);
  markInherited(rows, inheritance.inheritedFrom);
  markAdmittedMemories(rows, admitted);
  // #1061 — the App-scoped node list returns full node projections, so each one is a read. Scope is the
  // App's installed-agent memories, established by `appNodesRead`.
  nodesUsed(ctx.db, 'read', toNodeRefs(rows), ctx);
  return rows;
}

export const appNodeQueries = {
    /** #2190 (cor:dmo:050:17): the memories appNodes reads for this caller, one page. */
    appMemoryScope: (
      _: unknown,
      { appRef, limit, offset }: { appRef: string; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => appMemoryScopePage(ctx, appRef, limit, offset),

    appNodes: async (
      _: unknown,
      { appRef, filter, limit }: { appRef: string; filter?: AppNodesFilter | null; limit?: number },
      ctx: Context,
    ) => {
      // #2190 (cor:dmo:050:17) — admission and the memory scope are ONE computation, shared with
      // appMemoryScope and (#2212 A2) appNodesPage: a second copy would drift.
      const read = await appNodesRead(ctx, appRef, filter);
      if (!read) return [];
      const results = await ctx.db.node.findMany({
        where: read.where,
        orderBy: { loc: 'asc' },
        take: limit ?? 20,
        include: APP_NODES_INCLUDE,
      });
      return finishAppNodes(ctx, results, read.inheritance, read.admitted);
    },

    /**
     * #2212 A2 (cor:api:120:04) — `appNodes` as a page. The SAME admission, filter validation and `where`
     * (`appNodesRead`), so every refusal is the old field's and `total` counts exactly the rows the old
     * field would return without a limit. Order is `loc, id`: `loc` alone is not unique across the App's
     * memories, so ties would repeat or skip rows between pages. `hasMore` comes from the RAW rows read,
     * before the post-read `retainEffective` re-check, so a dropped row never ends paging early.
     * Count-only (`limit: 0`) reads no rows, so it decrypts, marks and records nothing.
     */
    appNodesPage: async (
      _: unknown,
      args: { appRef: string; filter?: AppNodesFilter | null; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => {
      const { take, skip } = pageArgs(args);
      const read = await appNodesRead(ctx, args.appRef, args.filter);
      if (!read) return { items: [], total: 0, hasMore: false };
      if (take === 0) {
        const total = await ctx.db.node.count({ where: read.where });
        return { items: [], total, hasMore: skip < total };
      }
      const [total, rows] = await ctx.db.$transaction([
        ctx.db.node.count({ where: read.where }),
        ctx.db.node.findMany({
          where: read.where,
          orderBy: [{ loc: 'asc' }, { id: 'asc' }],
          take,
          skip,
          include: APP_NODES_INCLUDE,
        }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      const rawRows = rows.length;
      const items = await finishAppNodes(ctx, rows, read.inheritance, read.admitted);
      return { items, total, hasMore: skip + rawRows < total };
    },
};
