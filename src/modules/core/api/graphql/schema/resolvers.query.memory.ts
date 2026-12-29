// memoryQueries — extracted from resolvers.ts Query (split step 3).
import { Prisma } from '../../../../../generated/prisma/index.js';
import { asMetadataOnlyRecord } from '../../../lib/auth/metadataOnlyRecord.js';
import { platformAdminOpensMemoryMetadata } from '../../../lib/auth/platformAdminMetadata.js';
import { GraphQLError } from 'graphql';
import { graphViewDisabled } from '../../../lib/graphView.js';
import { resolveMemoryRef, resolveReadableMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { MemoryNotFoundError } from '../../../lib/asset/gate.js';
import { deserializeTags } from '../../../../../shared/integrations/db/provider.js';
import {
  type Context,
  requireRole,
  canReadMemoryRecord,
  MEMORY_RECORD_GATE_SELECT,
  pageArgs,
  pageEnvelope,
  type MemoryRecordReadBatch,
  getAccessibleMemoryIds,
  accessibleMemoryIdsAmong,
  shareArmRefusedTo,
  resolveOrgScope,
  resolveReadableMemoryId,
  resolveMemoryIdOrNull,
  readableMemoryIdOrNull,
  resolveNodeReadableMemoryRef,
  isMemoryReadableCached,
  MEMORY_INCLUDE,
} from './resolvers.helpers.js';
import { listPage, listPageArgs, type ListWindow } from '../../../../../shared/lib/listPage.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { getMemberOrgIds } from '../../../../auth/lib/auth/memberOrgIds.js';
import { subscribedMemoryWhere } from '../../../lib/auth/memorySubscriptionAccess.js';
import { validateMemoryNodes, checkNodeSchemaById } from '../../../lib/memoryValidation.js';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveNodeRefForCaller } from './resolvers.nodeRefAccess.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { memoryAccessRules } from '../../../lib/auth/memoryAccessRules.js';
import { credentialIsNarrowed, narrowToCredentialReach } from '../../../lib/auth/credentialReach.js';
import { unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { memoryMembersArm } from '../../../lib/auth/memoryMembersAudience.js';
import { groupMemberMemoryWhere } from '../../../lib/auth/groupMemberMemory.js';
import { liveShareWhere } from '../../../lib/memoryShareEnd.js';

/** Compose a node URN, tolerating a memory urn the flat v2 shape can't express. */
function safeCanonicalNodeUrn(memoryUrn: string, loc: string): string | null {
  try {
    return emitNodeUrnV2(memoryUrn, loc);
  } catch {
    return null;
  }
}

/**
 * #5736: one node against its memory's schema, for GraphQL `checkNodeSchema` and MCP `amalit_check_node_schema` (one
 * function, so the surfaces cannot drift). The gate is `validateMemory`'s node-content gate on the node's memory,
 * reached through `resolveNodeRefForCaller`; a missing, deleted and unreadable node are the one `NODE_NOT_FOUND`, judged
 * before any schema work. A branch-only grantee is refused: the branch route is not in the per-memory reach set.
 */
export async function checkNodeSchemaForCaller(ctx: Context, nodeRef: string) {
  const { id } = await resolveNodeRefForCaller(ctx, nodeRef);
  const checked = await checkNodeSchemaById(ctx.db, id, (memoryId) => isMemoryReadableCached(ctx, memoryId));
  if (!checked) throw new NodeNotFoundError(nodeRef);
  const { verdict } = checked;
  return {
    nodeId: checked.nodeId,
    nodeLoc: checked.nodeLoc,
    nodeUrn: checked.memoryUrn ? safeCanonicalNodeUrn(checked.memoryUrn, checked.nodeLoc) : null,
    status: verdict.status,
    violation: verdict.status === 'VIOLATES' ? verdict.violation : null,
    notApplicableReason: verdict.status === 'NOT_APPLICABLE' ? verdict.reason : null,
  };
}

// Graph-view fetch (issue #466): default page size + hard cap for the slim
// memoryNodes / memoryEdges lists. Large enough to fill the graph in a few
// round trips, capped so a single page stays bounded.
export const GRAPH_PAGE_DEFAULT = 20;
const GRAPH_PAGE_MAX = 2000;

/**
 * Clamp a graph page size: omitted → the default; otherwise the caller's value
 * clamped to [0, MAX]. `limit: 0` is preserved (not bumped to 1) so a caller can
 * fetch only `total` — the cheap "how big is this memory?" node/edge count — or
 * suppress the payload during init, the standard limit-0 pattern.
 */
export function clampGraphTake(limit?: number | null): number {
  if (limit == null) return GRAPH_PAGE_DEFAULT;
  return Math.min(GRAPH_PAGE_MAX, Math.max(0, limit));
}

const graphCursorRefusal = () => new GraphQLError('Invalid page cursor or size.', { extensions: { code: 'BAD_USER_INPUT' } });

/**
 * #471 / cor:api:120:05: the cursor window of one graph-view page, or null for an offset-only call (which is unchanged).
 *
 * `after` with ANY non-null `offset` (0 included) is refused before a single read; so is `after` with a limit of 0 or
 * less (the built cursor lists refuse it too: a count-only page has nowhere to continue from). The cursor is the shared
 * authenticated list cursor, bound to its list (`memoryNodes` or `memoryEdges`), its order and the memory's id, and a
 * malformed, tampered or mismatched one gets the one refusal below, with no lookup of the row it names. The memory is
 * resolved WITHOUT the read gate only to name that binding: a memory that is missing or unreadable binds to nothing a
 * cursor could carry, so a bad cursor is refused the same for a readable, an unreadable and a missing memory and the
 * refusal is no existence oracle. The read gate itself runs afterwards, on every page, and answers the empty page.
 */
async function graphCursorWindow(
  ctx: Context,
  list: 'memoryNodes' | 'memoryEdges',
  memoryRef: string,
  { limit, offset, after }: { limit?: number | null; offset?: number | null; after?: string | null },
): Promise<{ window: ListWindow; memoryId: string | null } | null> {
  if (after == null) return null;
  if (offset != null || clampGraphTake(limit) < 1) throw graphCursorRefusal();
  const memoryId = await resolveMemoryIdOrNull(ctx, memoryRef); // exactly the offset path's resolution, errors included
  const window = listPageArgs({ first: clampGraphTake(limit), after }, `${list}:${memoryId ?? '-'}`, 'loc-asc-id-asc', GRAPH_PAGE_MAX);
  return { window, memoryId };
}

/**
 * The memories named by the live nodes at either end of a live edge of `memoryId`, by one grouped read in the database (not
 * a row per node deduplicated here), so the cost follows the number of memories and not the number of edges.
 */
async function edgeEndMemoryIds(ctx: Context, memoryId: string): Promise<string[]> {
  const live = { memoryId, deletedAt: null };
  const [targets, sources] = await Promise.all([
    ctx.db.node.groupBy({ by: ['memoryId'], where: { deletedAt: null, incomingEdges: { some: live } } }),
    ctx.db.node.groupBy({ by: ['memoryId'], where: { deletedAt: null, outgoingEdges: { some: live } } }),
  ]);
  return [...new Set([...targets, ...sources].map((r) => r.memoryId))];
}

/** The shared read gate's set-limited question, asked in chunks: its ids go into `IN` lists, so an unbounded list is not sent at once. */
const GATE_CHUNK = 500;
async function accessibleMemoryIdsInChunks(ctx: Context, ids: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < ids.length; i += GATE_CHUNK) out.push(...await accessibleMemoryIdsAmong(ctx, ids.slice(i, i + GATE_CHUNK)));
  return out;
}

/** An offset-only call's window: it still names where to continue, so a caller may switch to the cursor mid-walk. */
const graphOffsetWindow = (list: 'memoryNodes' | 'memoryEdges', memoryId: string, take: number, offset: number): ListWindow =>
  ({ take, offset, after: null, scope: `${list}:${memoryId}`, order: 'loc-asc-id-asc' });

/** The `loc, id` boundary after a cursor's last row; `loc` is unique per memory, the id makes the order total. */
const afterGraphRow = (w: ListWindow | undefined) =>
  w?.after ? { OR: [{ loc: { gt: w.after.loc! } }, { loc: w.after.loc!, id: { gt: w.after.id } }] } : {};


/**
 * The gate of `memoryUsageSummary` and `memoryUsageSummaryPage` (#9341), judged in one place.
 * 007-entity-id-or-urn: memoryRef may be ID, bare URN, or prefixed URN.
 * Access control (#250, extended from usageEvents): the node-content gate (getAccessibleMemoryIds: principals + the spec-034
 * class rules). Previously this resolver had no gate at all: any authenticated caller could read any tenant's per-node usage
 * counts. #1316: a denied memory used to answer `[]` while a missing one threw MEMORY_NOT_FOUND, so the `[]` itself disclosed
 * existence; both now throw the same error.
 */
async function usageSummaryMemoryId(ctx: Context, memoryRef: string): Promise<string> {
  requireRole(ctx, 'READER');
  return (await resolveNodeReadableMemoryRef(ctx, memoryRef)).id;
}

/**
 * One row per node and event type of a memory, as a SQL fragment both fields read, so they cannot count differently.
 * #796: scoped on the `memoryId` COLUMN (FK-precise, and it survives node deletion: counts can only go up relative to the
 * older relation join). `node_loc IS NOT NULL` guards `UsageSummaryEntry.nodeLoc` (String!). #5607: reads older than 90 days
 * are folded into daily per-node counts and their raw rows deleted, so a node's `read` total is its raw reads plus its folded
 * ones, in ONE statement, so a fold that commits meanwhile is counted once, on one side (blind seat on PR #5951).
 */
function usageSummaryRows(memoryId: string) {
  return Prisma.sql`
    SELECT u.node_loc, u.type, sum(u.n)::bigint AS n FROM (
      SELECT e.node_loc, e.type, count(*)::bigint AS n FROM usage_events e
      WHERE e.memory_id = ${memoryId} AND e.node_loc IS NOT NULL
      GROUP BY e.node_loc, e.type
      UNION ALL
      SELECT d.node_loc, 'read', sum(d.reads)::bigint FROM usage_node_read_days d
      WHERE d.memory_id = ${memoryId} AND d.node_loc IS NOT NULL
      GROUP BY d.node_loc
    ) u
    GROUP BY u.node_loc, u.type
    HAVING sum(u.n) <> 0`;
}

export const memoryQueries = {
    /** #5736 — one node against its memory's schema; see `checkNodeSchemaForCaller`. */
    checkNodeSchema: (_: unknown, { nodeRef }: { nodeRef: string }, ctx: Context) => checkNodeSchemaForCaller(ctx, nodeRef),

    /**
     * #819 — the memory health audit, previously MCP-only. Runs the SAME
     * checks as `amalit_validate` via the shared `validateMemoryNodes`, so the
     * two surfaces cannot drift on what "healthy" means.
     *
     * Typed findings rather than the tool's prose: a caller has to be able to
     * branch, and `amalit memory validate` has to be able to gate CI on a
     * count.
     *
     * Findings are CAPPED (default 200, max 1000) because a large memory can
     * produce thousands, but `totalFindings` always reports the true count —
     * so a gate is never fooled by truncation, and `truncated` says plainly
     * that there is more.
     */
    validateMemory: async (
      _: unknown,
      { memoryRef, limit }: { memoryRef: string; limit?: number | null },
      ctx: Context,
    ) => {
      // #859 review (Codex P1): the NODE-CONTENT gate, not the record-level
      // one. This query returns node ids, locs, counts and operational error
      // details — node-level data. `canReadMemoryRecord` keeps an org-member
      // fast path that admits app/system-class memories which
      // getAccessibleMemoryIds deliberately excludes from node access, so
      // gating on it would let an ordinary org member enumerate App-internal
      // nodes. (This is the SAME record-vs-node-content distinction as #846,
      // and the opposite answer: there the payload was Memory scalars, here it
      // is node data.) Denied ≡ not-found — and since #1316 the SAME
      // not-found: the old `NOT_FOUND` here differed from the missing
      // branch's `MEMORY_NOT_FOUND`, which kept the oracle open.
      const { id: memoryId } = await resolveNodeReadableMemoryRef(ctx, memoryRef);
      const memory = await ctx.db.memory.findFirst({
        where: { id: memoryId, deletedAt: null },
        select: { id: true, urn: true },
      });
      // resolveMemoryRef already excludes deleted rows; this only guards the
      // read-then-read race, answering it as the missing branch does.
      if (!memory) throw new MemoryNotFoundError(memoryRef);

      const cap = Math.min(Math.max(limit ?? 200, 0), 1000);
      // The cap is pushed DOWN so findings past it are counted but never
      // retained — building the whole array to slice it defeats the bound
      // (#859 review, Copilot).
      const report = await validateMemoryNodes(ctx.db, memory.id, cap);
      const findings = report.findings.map((f) => ({
        kind: f.kind,
        nodeId: f.nodeId,
        nodeLoc: f.nodeLoc,
        nodeUrn: safeCanonicalNodeUrn(memory.urn, f.nodeLoc),
        detail: f.detail,
      }));
      return {
        memoryId: memory.id,
        nodesChecked: report.nodesChecked,
        findings,
        totalFindings: report.totalFindings,
        totalInformational: report.totalInformational,
        truncated: report.totalFindings + report.totalInformational > findings.length,
        skippedChecks: report.skippedChecks,
        // A skipped check makes `ok` false even with zero findings — you
        // cannot claim health for a check you did not run.
        ok: report.totalProblems === 0 && report.skippedChecks.length === 0,
      };
    },

    memoryUsageSummary: async (_: unknown, { memoryRef }: { memoryRef: string }, ctx: Context) => {
      const resolvedMemoryId = await usageSummaryMemoryId(ctx, memoryRef);
      const rows = await ctx.db.$queryRaw<Array<{ node_loc: string; type: string; n: bigint }>>`
        WITH u AS (${usageSummaryRows(resolvedMemoryId)})
        SELECT node_loc, type, n FROM u ORDER BY node_loc, type`;
      return rows.map((r) => ({ nodeLoc: r.node_loc, type: r.type, count: Number(r.n) }));
    },

    /**
     * #9341 (#2213 S5, cor:api:120:04): `memoryUsageSummary` as a page. The same gate (`usageSummaryMemoryId`: a denied and a
     * missing memory throw the same error) and the same rows in the same order (node loc, then event type: unique), with the
     * real total: one row per node and event type. The count and the rows are one statement, so they share a snapshot.
     */
    memoryUsageSummaryPage: async (_: unknown, a: { memoryRef: string; limit?: number | null; offset?: number | null }, ctx: Context) => {
      const resolvedMemoryId = await usageSummaryMemoryId(ctx, a.memoryRef);
      const { take, skip } = pageArgs(a);
      const rows = await ctx.db.$queryRaw<Array<{ total: number; node_loc: string | null; type: string | null; n: bigint | null }>>`
        WITH u AS MATERIALIZED (${usageSummaryRows(resolvedMemoryId)})
        SELECT c.total, p.node_loc, p.type, p.n FROM (SELECT count(*)::int AS total FROM u) c
        LEFT JOIN LATERAL (SELECT node_loc, type, n FROM u ORDER BY node_loc, type LIMIT ${take} OFFSET ${skip}) p ON true
        ORDER BY p.node_loc, p.type`;
      const items = rows.flatMap((r) => (r.node_loc === null ? [] : [{ nodeLoc: r.node_loc, type: r.type!, count: Number(r.n) }]));
      return pageEnvelope(items, rows[0]?.total ?? 0, skip);
    },

    memory: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      // 007-entity-id-or-urn: ref may be an ID or a URN. A raw ID needs no
      // resolution (skip the extra lookup); a URN is resolved to its id. Only a
      // genuine miss (MemoryNotFoundError) collapses to null — malformed URNs
      // and unexpected DB/runtime errors propagate rather than masking as a
      // misleading not-found (mirrors the effectiveAccess resolver).
      let resolvedId = ref;
      if (!isId(ref)) {
        try {
          // #5779 (cor:urn:030:02): an ambiguous ref none of whose claimants pass the record gate below answers
          // the same null as a missing one.
          ({ id: resolvedId } = await resolveReadableMemoryRef(ctx.db, ref, async (id) => {
            const claimant = await ctx.db.memory.findUnique({ where: { id }, include: MEMORY_INCLUDE });
            // #8700: a claimant a role-only admin opens as its metadata record counts, as by id below.
            return !!claimant && !claimant.deletedAt
              && ((await canReadMemoryRecord(ctx, claimant)) || (await platformAdminOpensMemoryMetadata(ctx, claimant)));
          }));
        } catch (e) {
          if (!(e instanceof MemoryNotFoundError)) throw e;
          return null;
        }
      }
      const memory = await ctx.db.memory.findUnique({
        where: { id: resolvedId },
        include: MEMORY_INCLUDE,
      });
      if (!memory || memory.deletedAt) return null;
      // The record-level read gate, shared with Agent.memoryItems (#759) so the
      // two cannot drift — see `canReadMemoryRecord` for the full ordering
      // rationale (personal/private share carve-out #778, spec-047 user-owned
      // strictness ahead of the admin path #676, and the #362 fallback that
      // keeps record reads in step with node reads).
      // #1316: unreadable and missing are the same bare-null response. Memory
      // URNs are guessable, so an error only on the existing branch is a
      // cross-tenant name oracle. Malformed refs and DB faults still propagate
      // normally; only the shared record gate's ordinary denial is concealed.
      if (await canReadMemoryRecord(ctx, memory)) return memory;
      // #8700 (QAES = a, cor:acl:060:01): a platform admin by the stored role alone opens a person's knowledge or group
      // memory as its METADATA record, a marked copy every other field answers nothing on (`metadataOnlyRecord.ts`).
      // Anyone else, and any other memory, gets the same null as a missing one.
      if (await platformAdminOpensMemoryMetadata(ctx, memory)) return asMetadataOnlyRecord('Memory', memory);
      return null;
    },

    // #473 — the uniform paginated memory list. Replaces myMemories (the
    // caller's union), publicMemories (filter.visibility: PUBLIC), and
    // orgSystemMemories (orgRef + filter.memoryClasses: [system]).
    memories: async (
      _: unknown,
      {
        filter,
        orgRef,
        limit,
        offset,
      }: {
        filter?: {
          memoryClasses?: string[] | null;
          visibility?: string | null;
          sharedWithMe?: boolean | null;
          ownedByMe?: boolean | null;
        } | null;
        orgRef?: string | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: Context,
    ) => {
      const empty = { items: [], total: 0 };
      const f = filter ?? {};
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);

      // Class filter (mirrors findNodes NodeFilter.memoryClasses): when given,
      // restrict to exactly the listed classes; when omitted, hide the noisy
      // agent `system` class by default (the portal's list page relies on it).
      const classSet =
        f.memoryClasses && f.memoryClasses.length > 0 ? new Set(f.memoryClasses) : null;
      const classFilter = classSet
        ? { class: { in: [...classSet] as any } }
        : { class: { not: 'system' as const } };

      const page = async (listed: Record<string, unknown>) => {
        // #1880 (S4): a worker session's credential lists only what the register's `sessionCredentialReach` leaves it,
        // narrowed BEFORE paging, so totals and offsets never count a memory it may not reach.
        // Cost (#7999 item 9, accepted as P3): the rule is asked about the holder's WHOLE listable id set before the page is cut, so
        // the work grows with the holder's reach, not with the page. A `where` fragment from the rule would narrow in the query
        // instead, and needs a wider register contract (`sessionCredentialReach`); until then correct totals cost this read.
        let where = listed;
        if (credentialIsNarrowed(ctx)) {
          const candidates = (await ctx.db.memory.findMany({ where: listed, select: { id: true } })).map((m) => m.id);
          where = { AND: [listed, { id: { in: await narrowToCredentialReach(ctx.db, ctx, candidates, 'list') } }] };
        }
        const [total, items] = await Promise.all([
          ctx.db.memory.count({ where }),
          take === 0
            ? Promise.resolve([])
            : ctx.db.memory.findMany({
                where,
                include: MEMORY_INCLUDE,
                orderBy: [{ name: 'asc' }, { id: 'asc' }],
                skip,
                take,
              }),
        ]);
        return { items, total };
      };

      // #1179 — filter.ownedByMe: the caller's OWN user-owned (org-less)
      // memories, `organizationId IS NULL AND ownerUserId = ctx.userId`. The
      // memory twin of agents(filter.ownedByMe) / apps(filter.ownedByMe) (#782),
      // and deliberately the SAME predicate as those two so the three read
      // identically (cor:api:120:03 — slices are filters, and an owner slice
      // constrains even a platform admin rather than bypassing anything).
      //
      // Keyed on `ownerUserId`, the spec-047 user TENANT owner — NOT on
      // `userId` (the personal/private strict owner) and NOT on `class`.
      // `class IN (personal, private)` was only ever a PROXY for ownership,
      // correct while every user-owned memory was personal (#1176): a
      // `knowledge`-class memory under a user root is user-owned today, so a
      // class-keyed filter would omit exactly the rows this issue was reported
      // for. The columns are two independent axes (`chk_memory_owner_xor` for
      // this one, `chk_personal_visibility_user` for the other).
      //
      // Ahead of `resolveOrgScope` because the slice is org-less by definition,
      // so `orgRef` is not consulted — matching the sibling filters, which skip
      // the scope resolution entirely. A foreign orgRef therefore neither empties
      // this slice nor discloses anything: every row it returns is the caller's
      // own and belongs to no org.
      if (f.ownedByMe) {
        // App-key callers have no user context, and user-owned memories are
        // identity-scoped, so an impersonated support session sees none of the
        // target's (#876 — the same drop `getAccessibleMemoryIds` and the
        // sibling filters make).
        if (!ctx.userId || ctx.impersonation) return empty;
        // A user-owned memory is never in the marketplace slice (#758 pins
        // `ownerUserId: null` there), so this combination is empty by
        // construction rather than by a silent predicate collision — the same
        // reasoning that kept `ownedByMe` off PublicAgentFilter (#782).
        if (f.visibility === 'PUBLIC') return empty;
        return page({
          deletedAt: null,
          // LOAD-BEARING, and it was not in the first version of this branch.
          // While the slice keyed on `ownerUserId` alone this was redundant
          // under `chk_memory_owner_xor` (owner set implies org NULL) and said
          // so. The strict-owner arm below keys on `userId`, which an ORG-owned
          // personal memory also carries — so this clause is now the only thing
          // keeping such a row out of an "org-less" slice. Pinned by "excludes
          // an ORG-owned personal memory the caller is the strict owner of".
          organizationId: null,
          // "Owned" means what the RECORD GATE means by it, per class — not one
          // column (@codex, PR #1215). `canReadMemoryRecord` branches first on
          // personal/private and admits `userId` there, falling through to
          // `ownerUserId` for every other class; the two columns are
          // independent, so a slice keyed on `ownerUserId` alone would hand the
          // tenant owner a personal memory whose strict owner is someone else.
          //
          // Codex asked for the non-personal restriction ALONE here, which would
          // have been the other half of the same mistake: the portal's "My
          // memories" is mostly personal rows, so an owner slice without the
          // strict-owner arm would have emptied the page this filter exists to
          // fill. Both arms, split exactly where the read gate splits.
          //
          // In the aligned case — `ownerUserId === userId`, the only shape in
          // production (15 of 15) — the two arms are indistinguishable from the
          // single-column form.
          OR: [
            { class: { in: ['personal', 'private'] as any }, userId: ctx.userId },
            { class: { notIn: ['personal', 'private'] as any }, ownerUserId: ctx.userId },
          ],
          // #5026: no `userMemoryOfAgentId` clause. A person's own per-user
          // Agent memory is one of their own user-owned memories and the
          // default list includes it for its owner
          // (hrn:node:hadronmemory.com:specs:cor:api:120:03, amended
          // 2026-11-24), so a slice that hid it would be narrower than the list
          // it narrows. The arms above admit only the caller's own rows, and
          // `organizationId: null` keeps an ORG-owned per-user memory (the
          // common shape) out of this org-less slice.
          ...(f.visibility ? { visibility: f.visibility as any } : {}),
          ...classFilter,
          // A memory the caller owns AND was granted: narrows this slice
          // instead of replacing it, so the two clauses compose by AND like
          // every other pair.
          ...(f.sharedWithMe ? { shares: { some: { granteeId: ctx.userId, ...(await liveShareWhere(ctx.db)) } } } : {}),
        });
      }

      // #463 / cor:api:100:01 — optional single-org narrowing ("active
      // organization"): member -> scope, non-member/unresolvable -> empty
      // page with no org-existence disclosure, no platform-admin bypass.
      const scope = await resolveOrgScope(ctx, orgRef);
      if (!scope) return empty;

      // #778 — filter.sharedWithMe: the distinct set of personal memories shared
      // WITH the caller via MemoryShare (the caller is a grantee) — the portal's
      // "Memories shared with me" tab. This is its OWN slice, not part of the
      // owned/org union: a grantee is never their own grantor, so it naturally
      // excludes owned memories. Only `personal` is shareable, so the class is
      // fixed (the default classFilter is subsumed). The membership gate mirrors
      // granteeShareAccess / the create rule — an org-owned personal share shows
      // only while the caller is a current member of that org, so the list stays
      // in lockstep with what Query.memory will actually open (a legacy/revoked
      // cross-org share is neither listed nor openable). App-key callers
      // (ctx.appId, no ctx.userId) get an empty page — sharing is user-to-user.
      if (f.sharedWithMe) {
        if (!ctx.userId) return empty;
        // Impersonation: personal shares are identity-scoped — invisible to
        // the shared-org-only session even though the TARGET is the grantee.
        // hadron-internal#149: so is every context refused the share arm (a bound or refused session, a run, an App
        // key, a narrowed context), as getAccessibleMemoryIds and the two single-memory doors refuse it.
        if (shareArmRefusedTo(ctx)) return empty;
        const memberOrgIds = await getMemberOrgIds(ctx.db, ctx.userId);
        return page({
          deletedAt: null,
          class: 'personal',
          // #5389: App personal memories (userMemoryOfAgentId set) are listed to a grantee too, in lockstep with
          // granteeShareAccess and getAccessibleMemoryIds.
          ...(f.visibility ? { visibility: f.visibility as any } : {}),
          // `shares` is the Prisma relation field on Memory → MemoryShare.
          // #6561: a share past its end time is not listed.
          shares: { some: { granteeId: ctx.userId, ...(await liveShareWhere(ctx.db)) } },
          OR: [{ organizationId: null }, { organizationId: { in: memberOrgIds } }],
        });
      }

      // filter.visibility: PUBLIC — the marketplace slice (the old
      // publicMemories): every PUBLIC memory, readable by any caller, so the
      // scope selection never widens access. Still class-filtered and
      // org-narrowable like the default slice.
      if (f.visibility === 'PUBLIC') {
        return page({
          visibility: 'PUBLIC',
          deletedAt: null,
          userMemoryOfAgentId: null,
          // #653: an app-scoped knowledge/group row is App-internal — never in
          // the public "marketplace" slice, even if its visibility was set PUBLIC.
          appId: null,
          // #758: and neither is a USER-owned row. This branch RETURNS EARLY,
          // ahead of both the App-key fold and the JWT union below, so it needs
          // the spec-047 owner guard in its own right — a caller passing
          // `filter.visibility: PUBLIC` would otherwise reach a user-owned
          // memory that every other listing surface now excludes. The owner
          // reaches their own rows through the default (unfiltered) slice.
          ownerUserId: null,
          ...classFilter,
          ...(scope.scopedOrgId ? { organizationId: scope.scopedOrgId } : {}),
        });
      }

      // 023-app-shape Phase 2b: App-key callers get the union of their
      // installed Agents' memoryItems (App↔Agent is N:M via AppAgent). The
      // union is assembled in memory — App memory sets are small — then
      // class-filtered, sorted, and page-sliced with an exact total. #1880: not a worker session's credential, whose App id is
      // no key; it lists as its holder does in that session, below.
      if (ctx.appId && !ctx.workerCredential) {
        // #6153 S5: the memories of the App's installed, licensed Agents' items in a role that grants the App its memory, the
        // register's `appIdReach.keyListing`; null when the App is missing, deleted or uninstalled.
        const app = await memoryAccessRules().appIdReach.keyListing({ db: ctx.db, appId: ctx.appId, include: MEMORY_INCLUDE });
        if (!app) return empty;
        // #758 — the twin of the #676 blocker-2 fix, which landed only in the
        // MCP `getAppMemoryAccess`. spec 047: a USER-owned memory is strictly
        // owner-only, so one owned by someone other than this App's owner must
        // never fold into the App-key listing. Org-owned memories
        // (ownerUserId NULL) are unaffected.
        const foreignUserOwned = (owner: string | null | undefined): boolean =>
          owner != null && owner !== app.ownerUserId;
        // #5529 (cor:api:120:03, :02): `orgRef` narrows all three parts below, as it narrows every other arm. `scope` already
        // answered an empty page for an unresolvable ref or an org the key's App is not in; what is left is the App's own org,
        // and a row of another organization (an Agent item, a granted link) leaves. Only narrows, adds nothing.
        const inScopedOrg = (memory: { organizationId: string | null }): boolean =>
          !scope.scopedOrgId || memory.organizationId === scope.scopedOrgId;
        const memoryMap = new Map<string, any>();
        // #5418 (SECOND P2 at 38f53213): one per-list snapshot for every record-gate call below, so the gate's grant arm folds
        // the App's grants once for this list, not once per user-owned row; the grant part below reads the same snapshot, so the
        // whole list judges grants once. Made lazily (never a promise left unawaited) and per request: the next judges afresh.
        const recordBatch: MemoryRecordReadBatch = {};
        for (const memory of app.memories) {
          if (classSet ? !classSet.has(memory.class) : memory.class === 'system') continue;
          if (f.visibility && memory.visibility !== f.visibility) continue;
          if (!inScopedOrg(memory)) continue;
          // AgentMemoryItem is global to the Agent. An App-scoped memory
          // contributes only to its own App, even when the same Agent is
          // installed elsewhere (#1357 review).
          if (memory.appId != null && memory.appId !== ctx.appId) continue;
          if (memory.userMemoryOfAgentId != null) continue;
          if (foreignUserOwned(memory.ownerUserId)) continue;
          // #1626: an agent attachment is not a record-read grant. In
          // particular, app-class worker rows keep their holder/manager
          // audience even if an agent carries one as a memory item.
          if (!(await canReadMemoryRecord(ctx, memory, recordBatch))) continue;
          memoryMap.set(memory.id, memory);
        }
        // #5272 (hrn:node:hadronmemory.com:specs:cor:api:120:03, App-key line), #5321: plus every memory the App's read grants let
        // this key read, judged at this call by the reads' own judge (`readGrantReach.reach`), so a revoked or lapsed grant leaves the
        // list when it stops allowing, and an App with no installed Agent still lists them (as MCP's `amalit_list_memories` does).
        // An attachment adds nothing (cor:dmo:060:22). The judge decides the reach, so the Agent-item exclusions above are not
        // re-applied; the filters the caller chose and the record gate are, as for an Agent item. Empty for any caller but a pure key.
        const linkedIds = [...(await (recordBatch.grantReach ??= memoryAccessRules().readGrantReach.reach({ db: ctx.db, caller: ctx })))]
          .filter((id) => !memoryMap.has(id));
        if (linkedIds.length > 0) {
          const linkedRows = await ctx.db.memory.findMany({ where: { id: { in: linkedIds }, deletedAt: null }, include: MEMORY_INCLUDE });
          for (const memory of linkedRows) {
            if (classSet ? !classSet.has(memory.class) : memory.class === 'system') continue;
            if (f.visibility && memory.visibility !== f.visibility) continue;
            if (!inScopedOrg(memory)) continue;
            if (!(await canReadMemoryRecord(ctx, memory, recordBatch))) continue;
            memoryMap.set(memory.id, memory);
          }
        }
        // #5398 (cor:api:120:03, App-key line): plus the App's own shared app-class memories, by the one predicate the
        // reads use (`ownAppIdMemory.reach`), so the list follows the read. The caller's filters and the record gate apply, as for
        // the links above. Empty for any caller but a pure App key.
        const ownIds = [...(await memoryAccessRules().ownAppIdMemory.reach({ db: ctx.db, caller: ctx }))].filter((id) => !memoryMap.has(id));
        if (ownIds.length > 0) {
          const ownRows = await ctx.db.memory.findMany({ where: { id: { in: ownIds }, deletedAt: null }, include: MEMORY_INCLUDE });
          for (const memory of ownRows) {
            if (classSet && !classSet.has(memory.class)) continue;
            if (f.visibility && memory.visibility !== f.visibility) continue;
            if (!inScopedOrg(memory)) continue;
            if (!(await canReadMemoryRecord(ctx, memory, recordBatch))) continue;
            memoryMap.set(memory.id, memory);
          }
        }
        const personalIds = await memoryAccessRules().personalKeyReach.reach({ db: ctx.db, caller: ctx });
        if (personalIds.length) {
          const rows = await ctx.db.memory.findMany({ where: { id: { in: [...personalIds] }, deletedAt: null }, include: MEMORY_INCLUDE });
          for (const memory of rows) {
            if (classSet && !classSet.has(memory.class)) continue;
            if (f.visibility && memory.visibility !== f.visibility) continue;
            if (!inScopedOrg(memory)) continue;
            if (!(await canReadMemoryRecord(ctx, memory, recordBatch))) continue;
            memoryMap.set(memory.id, memory);
          }
        }
        const all = Array.from(memoryMap.values()).sort(
          (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
        );
        return { items: take === 0 ? [] : all.slice(skip, skip + take), total: all.length };
      }

      // JWT/OAuth user — the caller's union:
      //   (1) their OWN owner-owned personal/private memories — ALWAYS,
      //       independent of the active org (they're user-owned, not part of
      //       any org's collection; selecting an active org must not hide
      //       your own notes),
      //   (1b) their OWN user-owned memories of ANY class (`ownerUserId`),
      //       on the same always-visible terms as (1) — see below,
      //   (2) memories their member orgs OWN,
      //   (3) memories their member orgs SUBSCRIBE to.
      //   (4) their OWN per-user Agent memories (#5026), on the same
      //       always-visible, identity-scoped terms as (1).
      // #5026 (hrn:node:hadronmemory.com:specs:cor:api:120:03, amended
      // 2026-11-24; per-user memory hrn:node:hadronmemory.com:specs:cor:cht:010:02):
      // a per-user Agent memory (`userMemoryOfAgentId` set) lists to its OWNER
      // and to nobody else. The exclusion is therefore per arm, not top-level:
      // every shared arm (org, install, app, group, subscription) keeps
      // `userMemoryOfAgentId: null`, because the no-App holding is class
      // `knowledge` and org-owned and would otherwise list to every member of
      // its org; only the identity arms (strict owner, user owner, creator of a
      // no-App holding) drop it. 034: owner-owned personal/private never come
      // in via the org.
      if (ctx.userId) {
        // A caller with zero memberships still gets their own personal/private
        // memories: `in: []` in the org clauses simply matches nothing.
        const orgIds = scope.memberOrgIds;
        // #3595: the group membership clause is bounded to the shared org
        // under impersonation (the session sees ONE org — the target's
        // MemoryMember rows elsewhere must not list) and to the explicitly
        // selected org when `orgRef` is supplied (a slice is a filter — an
        // orgRef=A page must not include the caller's group memory in B).
        // Ordinary unscoped calls stay unbounded: cross-org MemoryMember
        // reach, mirroring the shared read gate's restrictToOrgId posture.
        const groupOrgBound = scope.scopedOrgId ?? ctx.impersonation?.orgId ?? null;
        // #1626 / cor:acl:010:01: app-class records use the shared content
        // audience (participants for team rows, holders/managers for worker
        // rows). Resolve that set before paging so totals and offsets cannot
        // include concealed records. Preserve the helper's unrestricted-set
        // sentinel if supplied; current admin sets retain strict-owner limits.
        const accessibleIds = await getAccessibleMemoryIds(ctx);
        const installListable = await memoryAccessRules().installedRow.listable({ db: ctx.db, caller: ctx });
        // DS (Holger, 2026-10-05): the default listing is a membership slice,
        // including for platform admins whose direct-record reach is wider.
        // External AppMembers still discover their own App's readable rows.
        const memberApps = ctx.impersonation ? [] : await ctx.db.appMember.findMany({
          where: { userId: ctx.userId }, select: { appId: true },
        });
        return page({
          deletedAt: null,
          ...(f.visibility ? { visibility: f.visibility as any } : {}),
          AND: [classFilter],
          OR: [
            // #2044: an install memory is NOT an org-wide record (its customisation is the App's):
            // the org clause skips it, and the clause below lists it to its own audience alone.
            { organizationId: { in: orgIds }, class: { notIn: ['personal', 'private', 'group', 'app'] as any }, isInstallMemory: false, userMemoryOfAgentId: null },
            // #4181 / cor:api:100, cor:acl:010:01: with `orgRef` the install clause is narrowed like its org
            // neighbour: the memory sits in its App's own org (user-owned Apps' install memories have no org
            // and reach their owner through the user-owned clause below, pinned in the #4181 test). A ternary on
            // `scopedOrgId`, not `orgIds`: unscoped, `orgIds` is the caller's MEMBER orgs, which would drop an App
            // owner's install memory outside them; scoped, `orgIds` is exactly [scopedOrgId] (resolveOrgScope).
            { class: 'system' as any, isInstallMemory: true, userMemoryOfAgentId: null, id: { in: installListable }, ...(scope.scopedOrgId ? { organizationId: scope.scopedOrgId } : {}) },
            {
              class: 'app' as any,
              userMemoryOfAgentId: null,
              id: { in: accessibleIds },
              OR: [
                { organizationId: { in: orgIds } },
                { appId: { in: memberApps.map(row => row.appId) } },
              ],
              ...(groupOrgBound ? { organizationId: groupOrgBound } : {}),
            },
            // #1208 / cor:acl:010:01 — group records list only through
            // MemoryMember (reader/writer/owner), mirroring the shared read
            // gate exactly: NOT nested under orgIds for ordinary calls (a
            // cross-org MemoryMember lists theirs), an App-scoped group row
            // included since #5027 (Holger R1: its MemoryMembers read it,
            // record-side parity with the node gate), per-user holdings and
            // user-owned rows excluded (#758). MemoryMember rows hard-delete
            // (FR-038), so `some` is liveness.
            // #5027 (Holger R1): the shared group predicate; a group made in an App lists for its MemoryMembers too.
            groupMemberMemoryWhere(ctx.userId, { restrictToOrgId: groupOrgBound }),
            // GROUP excluded (#3781): a group-subscription row is API-invalid
            // state (createMemorySubscription admits PUBLIC only; group
            // visibility is CHECK-forced to GROUP) — never a listing grant.
            // The read gate's own subscription arm, so the list and the record gate share one predicate.
            subscribedMemoryWhere(orgIds),
            // Admin impersonation: the identity-scoped clauses are dropped —
            // the shared-org session never lists the target's personal/private
            // or user-owned memories (matches getAccessibleMemoryIds).
            ...(ctx.impersonation
              ? []
              : [
                  { class: { in: ['personal', 'private'] as any }, userId: ctx.userId },
                  // #1176 — the caller's own USER-OWNED rows, of any class.
                  // This list had no `ownerUserId` clause at all, so a
                  // user-owned memory outside `personal`/`private` was absent
                  // from the only surface that enumerates a user's memories,
                  // while `getAccessibleMemoryIds` (every node read),
                  // `canReadMemoryRecord` (`memory(ref:)`), MCP's
                  // `getMemoryAccess` and `scopes.ts` all admitted it. That is
                  // the whole of the reported bug: `hrn:mem:holger:holgers-gear`
                  // is `knowledge`-class with `organization_id` NULL and
                  // `owner_user_id` set, so it was readable by URN, returned by
                  // `amalit_list_memories`, and missing from the portal's list —
                  // reachable only by direct link. cor:api:120:03 makes
                  // "default = accessible set" durable, so the omission was a
                  // spec violation, not a missing capability; nothing about the
                  // DATA needed changing (the owner XOR means a free-standing
                  // memory always HAS an owner, and 24 of 24 live rows do).
                  //
                  // Unscoped by org for the same reason as the personal clause
                  // above: cor:api:120:03 — "selecting an active org must not
                  // hide your own notes". This is where the memory surface
                  // deliberately differs from `agents()`, which drops its
                  // user-owned fold under an explicit orgRef; a memory the
                  // caller owns is theirs in every org context.
                  //
                  // NON-personal classes only (@codex, PR #1215). The two owner
                  // columns are independent, so `ownerUserId = A, userId = B` is
                  // a legal row — nothing constrains them to agree — and for
                  // personal/private `canReadMemoryRecord` returns at its FIRST
                  // branch, admitting only `userId` (or a share grantee) and
                  // never reaching its own `ownerUserId` branch. An unrestricted
                  // arm here would therefore list B's personal memory to A, with
                  // `description` / `data` / `source` on the row, while
                  // `memory(ref:)` correctly refused the same caller — the list
                  // BROADER than the point read, which is the direction that
                  // leaks. The strict-owner clause above governs those classes,
                  // so nothing is lost: an aligned row (the only shape in
                  // production — 15 of 15 measured) still reaches its owner
                  // through it. MCP's `getMemoryAccess` has drawn this exact
                  // line since spec 047 ("the map is personal-free by design");
                  // this is the GraphQL side catching up, not a new rule.
                  { class: { notIn: ['personal', 'private'] as any }, ownerUserId: ctx.userId },
                  // #5026 — the caller's own no-App holding: the class-`knowledge`, org-owned memory `startChat`
                  // provisions when no licensed App qualifies (resolvers.mutation.chat.ts). It carries neither
                  // `userId` nor `ownerUserId`, so neither identity arm above reaches it; its reader is its
                  // CREATOR (hrn:node:hadronmemory.com:specs:cor:cht:010:02, #3519). The same predicate the node
                  // gate admits (`getAccessibleMemoryIds`, the `createdBy` holding clause) and MCP's
                  // `readsOwnNoAppHolding`, narrowed to `appId: null` like the latter. `createdBy` is compared
                  // with the user id only: an anonymous session memory stores an App id there and is class `app`.
                  { class: 'knowledge' as any, appId: null, userMemoryOfAgentId: { not: null }, createdBy: ctx.userId },
                ]),
          ],
        });
      }
      throw unauthenticatedError();
    },

    // #466: slim, paginated node list for the graph view. Phase one — the
    // client loads these to completion, renders nodes, then loads memoryEdges.
    // Returns only what a node-link graph draws (no content/abstract/data), so
    // the payload is a fraction of the full node fragment.
    memoryNodes: async (
      _: unknown,
      { memoryRef, limit, offset, after }: { memoryRef: string; limit?: number | null; offset?: number | null; after?: string | null },
      ctx: Context,
    ) => {
      // #2990: graph view off (default). Before ANY read, so the cost is gone and readable, unreadable and missing
      // memories answer the same page: the flag creates no existence oracle. A cursor is not looked at either (#471).
      if (graphViewDisabled()) return { nodes: [], total: 0 };
      const cursor = await graphCursorWindow(ctx, 'memoryNodes', memoryRef, { limit, offset, after });
      const resolvedId = cursor ? (cursor.memoryId && await readableMemoryIdOrNull(ctx, cursor.memoryId)) : await resolveReadableMemoryId(ctx, memoryRef);
      if (!resolvedId) return { nodes: [], total: 0 };

      const take = clampGraphTake(limit);
      const skip = cursor ? 0 : Math.max(0, offset ?? 0);
      const where = { memoryId: resolvedId, deletedAt: null };
      const [total, rows] = await Promise.all([
        ctx.db.node.count({ where }),
        // One row past the page says whether another page remains (cor:api:120:05 point 3); a count-only page reads none.
        take === 0 ? Promise.resolve([]) : ctx.db.node.findMany({
          where: { AND: [where, afterGraphRow(cursor?.window)] },
          orderBy: [{ loc: 'asc' }, { id: 'asc' }], // loc is unique per memory; the id last makes the order total (120:05)
          skip,
          take: take + 1,
          // #513: seq / isRunnable / description are small scalars the portal's
          // tree + graph render (sibling order, action dot, tooltip). Kept in
          // the slim projection — the heavy body (content/abstract/data) stays out.
          select: {
            id: true,
            loc: true,
            name: true,
            nodeType: true,
            tags: true,
            seq: true,
            isRunnable: true,
            description: true,
          },
        }),
      ]);
      const page = listPage(rows, cursor?.window ?? graphOffsetWindow('memoryNodes', resolvedId, take, skip), total, (r) => ({ id: r.id, loc: r.loc }));
      return {
        total,
        nextCursor: page.nextCursor,
        // GraphNode is a distinct slim type (not Node), so it has no Node.tags
        // field resolver — deserialize the stored tags here. name/nodeType/tags
        // are NOT NULL columns (nodeType defaults to 'info'), so they're typed
        // non-null here to match GraphNode's String! / [String!]! — no null path.
        // seq/isRunnable/description are nullable columns → passed through as-is
        // (GraphQL Int / Boolean / String, all nullable).
        nodes: page.items.map(
          (r: {
            id: string;
            loc: string;
            name: string;
            nodeType: string;
            tags: string[] | string;
            seq: number | null;
            isRunnable: boolean | null;
            description: string | null;
          }) => ({
            id: r.id,
            loc: r.loc,
            name: r.name,
            nodeType: r.nodeType,
            tags: deserializeTags(r.tags),
            seq: r.seq,
            isRunnable: r.isRunnable,
            description: r.description,
          }),
        ),
      };
    },

    // #6784: the paged member list of a group memory. The audience is that of Memory.members (one shared predicate,
    // memoryMembersArm), and on the member and platform-admin arms this door also requires canReadMemoryRecord (an
    // impersonation bound to one organization must not list another's group memory); Memory.members sits behind its
    // parent record's gate. The organization-role arm refuses an App key, a run and an impersonation: kept by the
    // coordinator on #6813; proposed, not ruled by Holger. Unlike Query.memory it reaches an organization ADMIN or OWNER
    // who is not a member. Refusal is the typed MEMORY_NOT_FOUND for a missing, deleted or unreadable memory alike
    // (cor:api:140:03); for a memory of another class, a caller who can open its record gets an empty page.
    memoryMembers: async (
      _: unknown,
      { memoryRef, limit, offset }: { memoryRef: string; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => {
      const load = (id: string) =>
        ctx.db.memory.findFirst({
          where: { id, deletedAt: null },
          select: { ...MEMORY_RECORD_GATE_SELECT, organizationId: true },
        });
      const admits = async (m: NonNullable<Awaited<ReturnType<typeof load>>>) =>
        m.class === 'group' ? admitsMembers(m) : canReadMemoryRecord(ctx, m);
      // The member and platform-admin arms also pass the record gate (an impersonation bound to one organization must not
      // list another organization's group memory); the organization-role arm is the one Query.memory does not reach.
      const admitsMembers = async (m: NonNullable<Awaited<ReturnType<typeof load>>>) => {
        const arm = await memoryMembersArm(ctx, m);
        return arm === 'org-admin' || (arm !== null && (await canReadMemoryRecord(ctx, m)));
      };
      // The callback runs only for an ambiguous address, and that call always throws (memoryRef.ts), so an ordinary
      // call loads the memory once, below: this `load` is not a duplicate of that one.
      const { id } = await resolveReadableMemoryRef(ctx.db, memoryRef, async (claimantId) => {
        const claimant = await load(claimantId);
        return !!claimant && (await admits(claimant));
      });
      const memory = await load(id);
      if (!memory || !(await admits(memory))) throw new MemoryNotFoundError(memoryRef);
      const { take, skip } = pageArgs({ limit, offset });
      if (memory.class !== 'group') return pageEnvelope([], 0, skip);
      const where = { memoryId: memory.id };
      // count and findMany are two reads: under a concurrent member change total and hasMore may disagree with items by a row,
      // the same as every other paged list here.
      const [total, rows] = await Promise.all([
        ctx.db.memoryMember.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.memoryMember.findMany({ where, orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }], skip, take }),
      ]);
      return pageEnvelope(rows, total, skip);
    },

    // #466: slim, paginated edge list for the graph view. Phase two — endpoint
    // IDs only; the client already holds the nodes by the time it draws edges.
    // Scoped by the edge's denormalized memoryId (edges whose SOURCE is in the
    // memory); a cross-memory edge's target may fall outside this memory and is
    // dropped client-side as a dangling endpoint.
    memoryEdges: async (
      _: unknown,
      { memoryRef, limit, offset, after }: { memoryRef: string; limit?: number | null; offset?: number | null; after?: string | null },
      ctx: Context,
    ) => {
      // #2990: graph view off (default); see memoryNodes.
      if (graphViewDisabled()) return { edges: [], total: 0 };
      const cursor = await graphCursorWindow(ctx, 'memoryEdges', memoryRef, { limit, offset, after });
      const resolvedId = cursor ? (cursor.memoryId && await readableMemoryIdOrNull(ctx, cursor.memoryId)) : await resolveReadableMemoryId(ctx, memoryRef);
      if (!resolvedId) return { edges: [], total: 0 };

      const take = clampGraphTake(limit);
      const skip = cursor ? 0 : Math.max(0, offset ?? 0);
      // Only edges whose BOTH endpoints are live nodes. deleteNode soft-deletes
      // just the node row and leaves its edges live (only `hard` cascades), so
      // an edge to/from a soft-deleted node would otherwise dangle — memoryNodes
      // omits deleted nodes, so the client would draw a link to a node not in
      // the set. Filtering the endpoints here (not edge.deletedAt alone) keeps
      // the graph consistent and total accurate, without changing delete
      // semantics. (A cross-memory edge's target may still fall outside this
      // memory's node page — that legitimate dangling is dropped client-side.)
      // A row carries the raw ids of its source and its target, so a row is listed only when the caller may also read the
      // memory of each end: the rule Edge.source and Edge.target apply (#781), asked of the shared read gate for the memories
      // named here: the source is asked like the target.
      // The memories at the ends are looked up once; only the caller's reach over them is read again below, so a memory
      // that gains an edge end during the read is left out of every pass (fewer rows, never more).
      const endMemories = await edgeEndMemoryIds(ctx, resolvedId);
      const readEnds = async () => new Set([resolvedId, ...await accessibleMemoryIdsInChunks(ctx, endMemories.filter((id) => id !== resolvedId))]);
      // The reach is read once before the count and the page and once after them: if it moved in between (a revocation, or
      // a grant), the page is cut again from the newer reach, so no row of a memory the caller has just lost is listed.
      // A reach that keeps moving across three passes answers the empty page, the answer for a memory that cannot be read.
      let reach = await readEnds();
      let total = 0;
      let edges: Array<{ id: string; loc: string; name: string | null; sourceId: string; targetId: string; governedKind: unknown }> = [];
      for (let pass = 0; ; pass++) {
        const where = {
          memoryId: resolvedId,
          deletedAt: null,
          source: { deletedAt: null, memoryId: { in: [...reach] } },
          target: { deletedAt: null, memoryId: { in: [...reach] } },
        };
        [total, edges] = await Promise.all([
          ctx.db.edge.count({ where }),
          take === 0 ? Promise.resolve([]) : ctx.db.edge.findMany({
            where: { AND: [where, afterGraphRow(cursor?.window)] },
            orderBy: [{ loc: 'asc' }, { id: 'asc' }], // edge loc is unique per memory; the id last makes the order total (120:05)
            skip,
            take: take + 1, // one past the page: whether another remains
            select: { id: true, loc: true, name: true, sourceId: true, targetId: true, governedKind: true },
          }),
        ]);
        const now = await readEnds();
        if (now.size === reach.size && [...now].every((id) => reach.has(id))) break;
        if (pass >= 2) return { edges: [], total: 0, nextCursor: null };
        reach = now;
      }
      const page = listPage(edges, cursor?.window ?? graphOffsetWindow('memoryEdges', resolvedId, take, skip), total, (r) => ({ id: r.id, loc: r.loc }));
      return { total, edges: page.items, nextCursor: page.nextCursor };
    },
};
