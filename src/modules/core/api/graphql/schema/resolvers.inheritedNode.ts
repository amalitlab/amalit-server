/**
 * #1885 (cor:dmo:050:14) — what an inherited node shows its reader.
 *
 * An inherited node is a base Agent's node read through a child's system
 * memory, by someone who may read the child's and need hold no access to the
 * base's (ruling 4). Its content is the child's effective memory, so it is
 * returned. Its other fields are the BASE tenant's records, and their
 * resolvers assume the node's own memory was gated before they run: a
 * same-memory edge's endpoint is loaded unchecked (resolveEdgeEndpoint), the
 * memory resolver loads the base Memory row, approvals and signatures name the
 * base tenant's people. Read through the child, those would hand out exactly
 * the "base's other content" the rule forbids, an overridden node among them
 * (AGENTS.md: relaxing a read gate re-derives the field surface it admits).
 *
 * So every Node field that returns another object, or names a person, reads
 * as empty on a node stamped `inheritedFrom`: no edges, no memory, no
 * authorship or actor refs, no comments, no signing requests, no asset; a
 * status keeps its state (an approved, minted or signed node says so) and
 * drops who and the records behind it. Wrapping the merged Node resolver map,
 * rather than each surface, keeps one place for it: a field added later is
 * either listed here or reviewed against this list.
 *
 * #1893: an inherited node's EDGES are the exception. Read through a child
 * (a stamp carrying `via`), they resolve through that child the way bare-loc
 * links do (inheritedEdges): an overridden endpoint becomes the
 * child's node, an endpoint not in effect drops the edge, and an endpoint
 * outside the chain shows only when the reader may read its memory. An
 * inherited node without `via` still reads as having none.
 *
 * #6898: moved down from `platform`, so that `core` serves its `Node` guarded wherever it is served. Which edges an
 * inherited node has is the Agent side's answer, asked through the slot `memoryInheritance` (`core/needs.ts`); a server
 * without the Agent side inherits nothing, so no node there carries the stamp.
 */

import { validateListPageInput } from '../../../../../shared/lib/listPage.js';
import type { InheritedFrom } from '../../../lib/inheritedFrom.js';
import { inheritedEdges } from '../../../lib/memoryInheritance.js';
import { isMemoryReadableCached } from './resolvers.helpers.js';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import type { Context } from './resolvers.helpers.js';
import { batchReadEdgeOverflow, loadBatchReadEdges, markBatchInheritedEndpoint } from './resolvers.nodeBatchEdges.js';

type Resolver = (parent: any, args?: any, ctx?: any, info?: any) => unknown;

const none = () => null;
const empty = () => [];

/** An inherited node's edges in one direction, resolved through its child. */
async function edgesThroughChild(parent: { id: string; inheritedFrom?: InheritedFrom }, ctx: Context, direction: 'out' | 'in') {
  const via = parent.inheritedFrom?.via;
  if (!via) return [];
  const load = async (remaining?: number) => {
    const args = {
      nodeId: parent.id, via, direction,
      canReadMemory: (memoryId: string) => isMemoryReadableCached(ctx, memoryId),
      onLimit: batchReadEdgeOverflow,
    };
    const resolved = remaining === undefined
      ? await inheritedEdges(ctx.db, { ...args, ends: 'whole' })
      : await inheritedEdges(ctx.db, { ...args, maxResults: remaining, ends: 'identity' });
    return resolved.map(({ edge, endpoint }) => {
      if (remaining === undefined) return direction === 'out'
        ? { ...edge, sourceId: parent.id, source: parent, targetId: endpoint.id, target: endpoint }
        : { ...edge, sourceId: endpoint.id, source: endpoint, targetId: parent.id, target: parent };
      // Retain admitted identities, not bodies. Edge.source/target lazily
      // recheck the effective identity if that endpoint object is selected.
      const result = direction === 'out'
        ? { ...edge, sourceId: parent.id, source: parent, targetId: endpoint.id }
        : { ...edge, sourceId: endpoint.id, targetId: parent.id, target: parent };
      markBatchInheritedEndpoint(result, direction === 'out' ? 'target' : 'source', endpoint, via);
      return result;
    });
  };
  return loadBatchReadEdges(parent as { id: string; memoryId: string }, direction, load) ?? load();
}

/**
 * #9342 — a page of an inherited node's edges: the finished list `edgesThroughChild` answers (so the same two questions about every
 * edge), sliced. It bounds the answer, not the work. That list is ordered by `loc` alone, so a run of equal locs is put in id order
 * here, which makes the page order total without moving any row the old field puts elsewhere.
 */
async function inheritedEdgesPage(parent: { id: string; inheritedFrom?: InheritedFrom }, ctx: Context, direction: 'out' | 'in', args?: { limit?: number | null; offset?: number | null }) {
  const rows = (await edgesThroughChild(parent, ctx, direction)) as Array<{ id: string; loc: string }>;
  const ordered: typeof rows = [];
  for (let i = 0; i < rows.length;) {
    let j = i + 1;
    while (j < rows.length && rows[j]!.loc === rows[i]!.loc) j++;
    ordered.push(...rows.slice(i, j).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
    i = j;
  }
  const { take, skip } = pageArgs(args ?? {});
  return pageEnvelope(ordered.slice(skip, skip + take), ordered.length, skip);
}

/** Field → what an inherited node returns, given the field's normal value. */
const INHERITED_PROJECTION: Record<string, (value: () => Promise<any>, parent: any, ctx: any, args?: any) => unknown> = {
  // Ordinary inherited reads admit only live nodes; recovery never inherits.
  deletedAt: none,
  memory: none,
  outgoingEdges: (_value, parent, ctx) => edgesThroughChild(parent, ctx, 'out'),
  // hadron-server#6049: the base node's marker does not describe the edges an inherited read lists.
  edgeSetSeq: none,
  incomingEdges: (_value, parent, ctx) => edgesThroughChild(parent, ctx, 'in'),
  outgoingEdgesPage: (_value, parent, ctx, args) => inheritedEdgesPage(parent, ctx, 'out', args),
  incomingEdgesPage: (_value, parent, ctx, args) => inheritedEdgesPage(parent, ctx, 'in', args),
  moveLinkWarnings: none,
  moveEdgeUrnChanges: none,
  // #2048: an inherited boot prompt's link state belongs to the base owner; the child never gets it computed here.
  lintWarnings: none,
  authorship: none,
  // #6360: the claim and its reason are the base node's authoring record, as authorship is.
  updatedUsing: none,
  createdByWorker: none,
  createdByAgent: none,
  updatedByWorker: none,
  updatedByAgent: none,
  updatedByUser: none,
  createdByUser: none,
  // #5018: a node's recorded size is the base owner's storage figure (and its revisions are the base owner's records): never served to a child's reader.
  storedBytes: none,
  revisionBytes: none,
  asComment: none,
  asset: none,
  signingRequests: empty,
  signingRequestsPage: (_value, _parent, _ctx, args) => {
    validateListPageInput(args ?? {});
    return { items: [], total: 0, hasMore: false, nextCursor: null };
  },
  commentSummary: () => ({ openThreads: 0, resolvedThreads: 0, comments: 0, viewerOpenThreadId: null, oldestOpenThreadAt: null }),
  approvalStatus: async (value) => {
    const s = await value();
    return { state: s.state, approval: null };
  },
  signatureStatus: async (value) => {
    const s = await value();
    return { state: s.state, signatures: [], integrityProblems: s.integrityProblems };
  },
  contentValidation: async (value) => {
    const s = await value();
    return { state: s.state, latestReport: null };
  },
  // #3659: the rules are the base memory's, and a report is recorded against the base node.
  validationTasks: none,
};

/** The fields {@link withInheritedNodeProjection} covers, for the drift pin. */
export const INHERITED_PROJECTION_FIELDS = Object.keys(INHERITED_PROJECTION);

/** Wrap the merged Node resolver map with the inherited projection. */
export function withInheritedNodeProjection<T extends Record<string, any>>(node: T): T {
  const out: Record<string, Resolver> = { ...node };
  for (const [field, project] of Object.entries(INHERITED_PROJECTION)) {
    const original: Resolver = node[field] ?? ((parent) => parent[field]);
    out[field] = (parent, args, ctx, info) =>
      parent?.inheritedFrom
        ? project(async () => original(parent, args, ctx, info), parent, ctx, args)
        : original(parent, args, ctx, info);
  }
  return out as T;
}
