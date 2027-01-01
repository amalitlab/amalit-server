/**
 * #1061 — the ONE write path for operation-count usage events (`read` / `write`).
 *
 * Counterpart to {@link ./usageActivity.ts}, which aggregates what this module
 * records. Before #1061 there were exactly four emitters, all inline in
 * `src/composition/mcp/server.ts` (`amalit_get_node`, `amalit_get_nodes`,
 * `amalit_create_node`, `amalit_update_node`), so the Usage Activity chart
 * under-reported by roughly an order of magnitude: every search, list, portal
 * read, CLI read, chat post, worklog record, delete, move and edge write was
 * invisible. Routing all of them through one helper is what keeps a new
 * read/write surface from silently re-opening that gap.
 *
 * This is deliberately NOT `recordLlmUsage` (spec 046). That module owns
 * TOKEN-BEARING events: it carries a cost snapshot, BYOK classification and the
 * gated credit debit. Operation-count events carry none of those — they are a
 * count of graph activity, not of spend — so they stay a plain insert. The
 * rule from `conventions:llm-usage-metering-chokepoint` is unchanged; this
 * module is just the shared spelling of the "stays inline" half of it.
 *
 * CONTRACT: recording never fails, delays, or alters the work it measures.
 * Every entry point is void-returning and fire-and-forget — the insert is not
 * awaited and its rejection is swallowed. A metering failure must never turn a
 * successful read into an error.
 *
 * AUTHORIZATION IS THE CALLER'S JOB. This module records what a caller was
 * already allowed to do; it performs no access checks. Only pass nodes the
 * caller demonstrably read or wrote — an event naming a node the caller cannot
 * read is the #825 defect (it lands in another tenant's analytics).
 *
 * WHAT COUNTS AS A READ (Holger, 2026-08-21): node CONTENT crossing the
 * boundary. A surface returning N node projections records N reads — a search
 * with 30 hits is thirty reads, so reading 30 nodes through one search and
 * reading them one at a time land in the same place on the chart.
 *
 * The corollary is the line the following surfaces sit on the far side of, by
 * decision rather than by omission:
 *   - `amalit_search` / `globalSearch` — one locator line per hit
 *     (`[kind] urn — name`), across seven entity kinds most of which are not
 *     nodes. It can MATCH on body text, but it never returns it.
 *   - `amalit_list_nodes` — a tree outline of `urn — name (N children)`.
 *   - `Query.resolveUrn` — resolves a URN to `{kind, id, memoryId}`.
 * Locating a node is not reading it. If one of these ever starts returning
 * content (an abstract in the outline, a snippet in the hit line), it crosses
 * the line and must record. GraphQL `findNodes` is NOT an exception to this:
 * even with no query it returns whole node projections, so it records.
 */

import { analyticsNeeds } from '../needs.js';
import { usageAppKeyOf } from '../../core/lib/usageWrites.js';
import { trackUsageWrite } from '../../../shared/lib/pendingUsageWrites.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';

/** The two operation-count event types the usage-activity surface aggregates. */
export type UsageOperationType = 'read' | 'write';

/**
 * The node a usage event is attributed to. `memoryId` is carried explicitly
 * rather than derived from `nodeId`: the FK is `SetNull` on node deletion, so a
 * memory would silently lose every event whose node was later deleted
 * (`findings:usage-events-memory-scoping`, #796).
 */
export interface UsageNodeRef {
  id: string;
  loc: string;
  memoryId: string;
}

/** Resolved attribution for one event. See {@link usageActorFrom}. */
export interface UsageActor {
  userId: string | null;
  appId: string | null;
  clientId: string | null;
  sessionId: string | null;
  /** #2944: the App key that authenticated the request, or null. See {@link usageAppKeyOf}. */
  appKeyId: string | null;
  /** True when recording must be suppressed entirely — see {@link usageActorFrom}. */
  suppressed: boolean;
}

/**
 * The shape both principal carriers satisfy structurally: the GraphQL `Context`
 * and the MCP `auth` object. Typed structurally rather than as a union so this
 * module imports neither — `resolvers.helpers.ts` and `mcp/server.ts` both
 * import THIS, and a back-import would be a cycle.
 */
export interface UsagePrincipal {
  userId?: string | null;
  appId?: string | null;
  clientId?: string | null;
  sessionId?: string | null;
  /** AppKey.id, set only when an hdr_app_ key authenticated the request (#1749, #2944). */
  appKeyId?: string | null;
  /** Present and truthy only on the GraphQL side, during admin impersonation. */
  impersonation?: unknown;
  /** The worker session's credential the caller carries, `null` when it carries none (#8140): session activity reads it. */
  workerCredential: Readonly<{ id: string; sessionId: string; workerId: string }> | null;
}

/**
 * Normalize a principal into event attribution.
 *
 * IMPERSONATION IS SUPPRESSED, not re-attributed. In an admin support session
 * `ctx.userId` is the TARGET user, so recording normally would file an admin's
 * browsing as the target's own activity — the exact fail-open shape the #876
 * sweep catalogued, here landing in the target's Usage Activity chart. Nor is
 * `userId: null` right: a support read is observation, not the memory's usage,
 * and impersonation already has a purpose-built audit trail. So an impersonated
 * caller records nothing at all.
 */
export function usageActorFrom(principal: UsagePrincipal): UsageActor {
  return {
    userId: principal.userId ?? null,
    appId: principal.appId ?? null,
    // The audit string, matching what the pre-#1061 emitters wrote: MCP passed
    // `auth.clientId`, the GraphQL `recordUsage` mutation preferred `userId`.
    // Preferring clientId keeps the human-readable "github:<user>" form when
    // there is one; `userId` is carried separately in its own column anyway.
    clientId: principal.clientId ?? principal.userId ?? null,
    sessionId: principal.sessionId ?? null,
    appKeyId: usageAppKeyOf(principal),
    suppressed: Boolean(principal.impersonation),
  };
}

/**
 * Rows per `createMany`. A single call CAN legitimately touch thousands of
 * nodes — `searchReplaceInNodes` over a whole memory is the extreme — and one
 * unbounded insert would hold a pool connection far longer than the work it
 * measures. Chunking keeps the fire-and-forget insert cheap and bounded.
 */
const INSERT_CHUNK = 500;

/**
 * Record one `read`/`write` event per node. Fire-and-forget: returns
 * immediately, never throws, never rejects.
 *
 * Pass EVERY node whose content the caller received — a search returning 30
 * hits records 30 reads (Holger, 2026-08-21). The unit is "node content
 * returned", not "operation performed", so the series stays comparable across
 * surfaces that return one node and surfaces that return many.
 *
 * An empty `nodes` array is a no-op, so callers can hand over a filtered list
 * without a length check.
 */
export function recordNodeUsage(
  db: Pick<PrismaClient, 'usageEvent'>,
  type: UsageOperationType,
  nodes: UsageNodeRef | readonly UsageNodeRef[],
  principal: UsagePrincipal,
): void {
  // The whole body is guarded, not just the insert's promise. `.catch()` only
  // covers a REJECTION; a SYNCHRONOUS throw before the promise exists — a
  // caller whose `db` has no `usageEvent` delegate, a malformed ref — would
  // propagate straight into the read or write being measured and fail it. That
  // is precisely the outcome the fire-and-forget contract exists to prevent, so
  // it cannot depend on every call site handing over a well-formed client.
  try {
    const actor = usageActorFrom(principal);
    if (actor.suppressed) return;

    const list = Array.isArray(nodes) ? nodes : [nodes as UsageNodeRef];
    if (list.length === 0) return;

    const rows: Prisma.UsageEventCreateManyInput[] = list.map((n) => ({
      id: generateId(),
      type,
      nodeLoc: n.loc,
      nodeId: n.id,
      memoryId: n.memoryId,
      appId: actor.appId,
      // spec 046 FR-001 — user attribution when the principal is a user. This
      // column, not `createdBy`, is what the own-activity chart filters on.
      userId: actor.userId,
      createdBy: actor.clientId,
      // #930 — the bound session doubles as the reaper's liveness heartbeat, so
      // an un-attributed event lets a busy session read as idle.
      sessionId: actor.sessionId,
      // #2944: the authenticating App key, or null.
      appKeyId: actor.appKeyId,
    }));

    // #1653 / DY-2: the rows count as ACTIVITY only if the bound session is
    // live and owned by this principal right now. Decided once per call, off
    // the request path; any failure records them as not counting (safe).
    const write = (async () => {
      // One instant for the decision and every row's timestamp (local P2-1).
      const at = new Date();
      // `platform`'s judgment, asked through this module's slot (`../needs.ts`, #6153 slice 09).
      const counts = await analyticsNeeds.use('requestCountsAsActivity')(db, principal, actor.sessionId, { at });
      for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
        await db.usageEvent
          .createMany({ data: rows.slice(i, i + INSERT_CHUNK).map((r) => ({ ...r, countsAsActivity: counts, createdAt: at })) })
          .catch(() => {});
      }
    })().catch(() => {});
    trackUsageWrite(db, write);
  } catch {
    // Deliberately silent: see above. Metering a read must never break it.
  }
}

/**
 * Convenience wrapper for the common single-node read. Accepts the node row
 * shape resolvers already have in hand.
 */
export function recordNodeRead(
  db: Pick<PrismaClient, 'usageEvent'>,
  node: UsageNodeRef | null | undefined,
  principal: UsagePrincipal,
): void {
  if (!node) return;
  recordNodeUsage(db, 'read', node, principal);
}

/** Convenience wrapper for the common single-node write. */
export function recordNodeWrite(
  db: Pick<PrismaClient, 'usageEvent'>,
  node: UsageNodeRef | null | undefined,
  principal: UsagePrincipal,
): void {
  if (!node) return;
  recordNodeUsage(db, 'write', node, principal);
}

/**
 * Narrow an arbitrary row to a {@link UsageNodeRef}, dropping anything that lacks the three attribution fields, and the
 * same over a list. #6153: moved down to `core` (`toNodeRef`, `toNodeRefs`), whose node doors narrow the rows they
 * announce; these names stay for the callers above `core`.
 */
export { toNodeRef as toUsageNodeRef, toNodeRefs as toUsageNodeRefs } from '../../core/lib/nodeUse.js';

/**
 * The App-key stamp and the wait for writes in flight, which every writer of a usage row shares. #6153 slice 09: the
 * stamp moved down to `core` (`core/lib/usageWrites.ts`) and the wait to `shared` (`shared/lib/pendingUsageWrites.ts`),
 * so that `platform` reaches them without importing this module; these names stay for the callers above.
 */
export { usageAppKeyOf } from '../../core/lib/usageWrites.js';
export { drainNodeUsage, trackUsageWrite } from '../../../shared/lib/pendingUsageWrites.js';
