/**
 * The `Node.revision` reconcile (#6153: moved down from the composition's `resolvers.types.ts`, text unchanged). The
 * reconcile is `core`'s: it reads and writes only `core`'s node rows through `core` and `auth` helpers. The composed
 * `Node.revision`, `Node.authorship` and `Node.contentValidation` and `core`'s `approvalStatus` all come here, so the
 * per-request memo (`ctx.nodeReconcileCache`) and the concurrency cap stay one per request.
 */
import { liveTxContext, liveReadSnapshotContext } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { withReconciledNodeRead } from '../../../lib/includes/reconciledNodeRead.js';
import type { InheritedFrom } from '../../../lib/inheritedFrom.js';
import {
  RECONCILE_EDITOR_INFO,
  revisionStateMatches,
  type SnapshotSourceNode,
} from '../../../lib/nodeRevisionSnapshot.js';
import { clearNodeAuthorship } from '../../../lib/nodeAuthorship.js';
import { decryptNodeFieldsWithKey } from '../../../lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../lib/sessionKeyCache.js';
import { type Context, isMemoryReadableCached } from './resolvers.helpers.js';

/**
 * #2715 — at most this many per-parent reconcile transactions in flight per request. GraphQL resolves a list's
 * `Node.revision` fields concurrently; unbounded, a 200-node `nodeBatch` asks the pool for 200 interactive
 * transactions at once, and those queued past `maxWait` (2 s) fail with Prisma P2028. Production's default pool is 5
 * (Prisma 6.19.2, physical CPUs x 2 + 1). The rest wait here, app-side, where no start deadline applies.
 *
 * #2721 — the bound is per request, not a reservation of pool capacity: two concurrent requests may request 8 of these
 * transactions against that 5-connection pool, and nothing here caps the process. What was tested is up to 20
 * concurrent 200-node batches at pool 5 with no P2028 (the #2720 QA receipt); other request concurrency, pool sizes
 * and deployments are untested. Reserving capacity for the rest of the server would need a process-wide limiter.
 */
export const NODE_RECONCILE_CONCURRENCY = 4;

/** Run `fn` once fewer than {@link NODE_RECONCILE_CONCURRENCY} of this request's reconciles are in flight (FIFO). */
function withReconcileSlot<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const slots = ctx.nodeReconcileSlots ??= { active: 0, waiting: [] };
  const run = () => {
    slots.active++;
    return fn().finally(() => {
      slots.active--;
      slots.waiting.shift()?.();
    });
  };
  if (slots.active < NODE_RECONCILE_CONCURRENCY) return run();
  return new Promise<T>((resolve, reject) => { slots.waiting.push(() => { run().then(resolve, reject); }); });
}

/**
 * Reconcile a raw writer's drift for a Node parent without mixing a later
 * writer's state into the GraphQL object already selected by the caller.
 * Queued behind {@link withReconcileSlot}: only WHEN the transaction starts changes, never what it reads or decides.
 */
export async function reconciledNodeForParent(
  n: SnapshotSourceNode & { revSeq: number },
  ctx: Context,
): Promise<(SnapshotSourceNode & { revSeq: number }) | null> {
  // Sibling GraphQL fields resolve independently, often concurrently. Cache
  // by the selected parent OBJECT, not node id: two mutation fields in one
  // request may return different states of the same node.
  const cache = ctx.nodeReconcileCache ??= new WeakMap();
  const existing = cache.get(n);
  if (existing) return existing;
  const pending = withReconcileSlot(ctx, () => withReconciledNodeRead(ctx.db, n.id, n.memoryId, async (tx, mayReconcile) => {
    const fresh = await (mayReconcile ? liveTxContext : liveReadSnapshotContext)(ctx, tx);
    const inherited = (n as typeof n & { inheritedFrom?: InheritedFrom }).inheritedFrom;
    if (!(await isMemoryReadableCached(fresh, inherited?.via ?? n.memoryId))) return false;
    if (mayReconcile) await tx.$queryRaw`SELECT "id" FROM "nodes" WHERE "id" = ${n.id} FOR UPDATE`;
    // A newer number is safe only when every intervening revision came from
    // another reader's reconcile. An authored or edge write may have changed
    // the parent's state even when its tracked fields happen to look equal.
    const pre = await tx.node.findUnique({ where: { id: n.id }, select: { memoryId: true, revSeq: true } });
    if (!pre || pre.memoryId !== n.memoryId || pre.revSeq < n.revSeq) return false;
    if (pre.revSeq > n.revSeq) {
      const reconciles = await tx.nodeRevision.count({
        where: { nodeId: n.id, revNo: { gte: n.revSeq, lt: pre.revSeq }, editedByInfo: RECONCILE_EDITOR_INFO },
      });
      if (reconciles !== pre.revSeq - n.revSeq) return false;
    }
    return true;
  }, async (tx) => {
    const current = await tx.node.findUnique({ where: { id: n.id } });
    if (!current) return null;
    const key = sessionKeyCache.getByMemoryId(current.memoryId);
    if (key) decryptNodeFieldsWithKey(current, key);
    return revisionStateMatchesWithoutAuthorship(n, current) ? current : null;
  }, { timeoutMs: 5_000, maxWaitMs: 2_000 }));
  cache.set(n, pending);
  return pending;
}

/** The read resolver corrects a stale stamp without changing authored content. */
function revisionStateMatchesWithoutAuthorship(parent: SnapshotSourceNode, current: SnapshotSourceNode): boolean {
  return revisionStateMatches(
    { ...parent, ...clearNodeAuthorship() },
    { ...current, ...clearNodeAuthorship() },
  );
}

/** The `Node.revision` field resolver (moved here from the composed `typeResolvers.Node`, text unchanged). */
export const resolveNodeRevision = async (
  n: SnapshotSourceNode & {
    revSeq: number;
    revisionContentHash: string | null;
  },
  _args: unknown,
  ctx: Context,
) => {
  // Raw writers are detected lazily. The canonical fingerprint is computed
  // by PostgreSQL because the revision state includes JSON/array fields
  // whose text encoding is not portable across runtimes. Reconcile + refetch under one lock,
  // then use the new number only when the selected content still matches.
  // The reconcile itself may clear a stale authorship stamp; the field
  // resolver presents that corrected stamp, so its change is allowed here.
  const current = await reconciledNodeForParent(n, ctx);
  return current?.revSeq ?? n.revSeq;
};
