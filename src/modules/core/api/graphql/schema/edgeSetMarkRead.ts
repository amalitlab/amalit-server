/**
 * hadron-server#6049 (BLIND F1 at b04267ed) — a GraphQL node read that returns both `Node.edgeSetSeq` and
 * `Node.outgoingEdges` reads the marker FIRST and the edges after it.
 *
 * The marker is a promise about the edges: a node read whose marker is at least as large as the one an edge save returned
 * includes that save. Read in two statements, the marker read after the edges can count a save that committed between them
 * and that the edges do not show: a false "fresh". Read before them, it can only lag the edges, which sends the client
 * back for a re-read: the safe side. So the two fields of one node object share one marker read, and the edge list waits
 * for it and then reads its rows again, rather than serving the rows the node was loaded with (those predate the marker).
 * Without `edgeSetSeq` in the selection nothing changes: the edge list reads as before.
 */
import { Kind, type FieldNode, type GraphQLResolveInfo, type SelectionSetNode } from 'graphql';
import { readEdgeSetMarks } from '../../../lib/edgeSetMark.js';
import { edgeDisplayOrder } from '../../../lib/edgeOrder.js';
import type { Context } from './resolvers.helpers.js';

/** The committed markers of every node raised in the same tick, in one query (the `team` module's tickBatch shape). */
const pendingMarks = new WeakMap<Context, Map<string, Array<{ settle: (v: number) => void; fail: (e: unknown) => void }>>>();
function edgeSetMarkOf(ctx: Context, nodeId: string): Promise<number> {
  return new Promise((settle, fail) => {
    let queue = pendingMarks.get(ctx);
    if (!queue) {
      const fresh = (queue = new Map());
      pendingMarks.set(ctx, fresh);
      queueMicrotask(() => {
        pendingMarks.delete(ctx);
        readEdgeSetMarks(ctx.db, [...fresh.keys()]).then(
          (found) => { for (const [id, waiters] of fresh) for (const w of waiters) w.settle(found.get(id) ?? 0); },
          (e) => { for (const waiters of fresh.values()) for (const w of waiters) w.fail(e); },
        );
      });
    }
    const waiters = queue.get(nodeId) ?? [];
    waiters.push({ settle, fail });
    queue.set(nodeId, waiters);
  });
}

/** One marker read per node object of a response, shared by its `edgeSetSeq` and its `outgoingEdges`. */
const markRead = new WeakMap<object, Promise<number>>();

/** `Node.edgeSetSeq`: the node's marker, read once per node object of the response. */
export function edgeSetMarkFor(node: { id: string }, ctx: Context): Promise<number> {
  let read = markRead.get(node);
  if (!read) {
    read = edgeSetMarkOf(ctx, node.id);
    markRead.set(node, read);
  }
  return read;
}

/**
 * For `Node.outgoingEdges`: when the same node object's selection also asks for `edgeSetSeq`, wait for that marker read and
 * return the node's outgoing edge rows read after it (the shape the node reads load: each with its `target`), for the
 * edge list's own filtering. Undefined otherwise, and for a node loaded without edge rows (a batch list reads its edges
 * live, and after this wait).
 */
export async function outgoingRowsAfterMark(
  node: { id: string; outgoingEdges?: unknown },
  ctx: Context,
  info: GraphQLResolveInfo | undefined,
): Promise<unknown[] | undefined> {
  // A direct call without an executing operation (a unit test's stub) has no selection to read: nothing changes.
  if (!info?.operation || !info.path || !parentSelects(info, 'edgeSetSeq')) return undefined;
  await edgeSetMarkFor(node, ctx);
  if (!Array.isArray(node.outgoingEdges)) return undefined;
  return ctx.db.edge.findMany({ where: { sourceId: node.id }, include: { target: true }, orderBy: edgeDisplayOrder() });
}

/**
 * Whether the object that owns the field being resolved also selects `fieldName` (by field name, so an alias counts).
 * Walks the operation along the response path, expanding fragments. Type conditions and `@skip`/`@include` are not
 * judged, so it can answer yes for a field the object will not resolve: that costs only the wait, never the ordering.
 */
export function parentSelects(info: GraphQLResolveInfo, fieldName: string): boolean {
  const keys: string[] = [];
  for (let p = info.path.prev; p; p = p.prev) if (typeof p.key === 'string') keys.unshift(p.key);
  let sets: SelectionSetNode[] = [info.operation.selectionSet];
  for (const key of keys) {
    sets = sets.flatMap((s) => fieldsOf(s, info).filter((f) => (f.alias?.value ?? f.name.value) === key))
      .flatMap((f) => (f.selectionSet ? [f.selectionSet] : []));
  }
  return sets.some((s) => fieldsOf(s, info).some((f) => f.name.value === fieldName));
}

function fieldsOf(set: SelectionSetNode, info: GraphQLResolveInfo, seen = new Set<string>()): FieldNode[] {
  return set.selections.flatMap((sel) => {
    if (sel.kind === Kind.FIELD) return [sel];
    if (sel.kind === Kind.INLINE_FRAGMENT) return fieldsOf(sel.selectionSet, info, seen);
    const name = sel.name.value;
    const fragment = info.fragments[name];
    if (!fragment || seen.has(name)) return [];
    seen.add(name);
    return fieldsOf(fragment.selectionSet, info, seen);
  });
}
