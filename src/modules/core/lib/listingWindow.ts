/**
 * amalit-server#8635 slice B (cor:api:120:04): the depth window of an `amalit_list_nodes` read, and the aggregate of what
 * lies below it.
 *
 * The tree view shows the nodes within `depth` levels of the listed parent. Of the nodes deeper than that it needs only two
 * things: which window ancestors have something below them (the synthesize-parent walk), and how many direct children a
 * node at the window's last level has (the child counts). So the listing reads the window as rows ({@link listingWindow}'s
 * `where`, added to the caller's own access-gated `where`) and everything below it as one row per window ancestor
 * ({@link belowWindow}): the rows read follow the size of the window, not of the subtree under it.
 *
 * Depth is counted in loc segments (`a:b:c` has three). With a listed parent of `s` segments, the window holds the locs of
 * at most `s + depth` segments. A whole-memory listing of a memory read only under a branch counts depth from each branch
 * root's parent (#5500 item 7), so each outermost root has its own window.
 */
import { Prisma } from '../../../generated/prisma/index.js';
import type { db as Db } from '../../../shared/integrations/db/client.js';
import { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';
import { COMMENT_NODE_TYPE } from './comments/index.js';

/**
 * Past this many segments the window is not bounded: the listing reads every row, as it did before #8635. A loc this deep
 * is not a tree anyone browses, and the bound keeps the LIKE pattern below small whatever `depth` a caller sends.
 */
export const MAX_WINDOW_SEGMENTS = 256;

const segmentsOf = (loc: string) => loc.split(':').length;

/** One window: the rows under `root` (every row when null) of at most `maxSegments` segments. */
export interface WindowLevel { root: string | null; maxSegments: number }

export interface ListingWindow {
  levels: WindowLevel[];
  /** The Prisma condition that keeps only rows within the window. AND it with the listing's own `where`, never OR. */
  where: Record<string, unknown>;
}

/** At most `n` segments: fewer than `n` colons. Prisma's `contains` is a LIKE whose `%` stays a wildcard (likePattern.ts). */
function atMostSegments(n: number): Record<string, unknown> {
  if (n <= 0) return { id: { in: [] } };
  return { NOT: { loc: { contains: Array.from({ length: n }, () => ':').join('%') } } };
}

const atOrUnder = (root: string) => ({ OR: [{ loc: root }, { loc: { startsWith: escapePrismaLikePattern(`${root}:`) } }] });

/**
 * The window of a listing under `prefix` ('' for a whole memory) `depth` levels deep; `branchRoots` when a whole memory is
 * listed under a branch. Null when the window is too deep to bound ({@link MAX_WINDOW_SEGMENTS}): read every row.
 */
export function listingWindow(prefix: string, depth: number, branchRoots: readonly string[] | null): ListingWindow | null {
  if (!Number.isFinite(depth)) return null;
  if (branchRoots && branchRoots.length > 0) {
    // Only the outermost roots: a row under a nested root counts depth from the root that contains it (depthRelative).
    const outermost = branchRoots.filter((r) => !branchRoots.some((o) => o !== r && r.startsWith(`${o}:`)));
    const levels = [...new Set(outermost)].map((root) => ({ root, maxSegments: Math.floor(segmentsOf(root) - 1 + depth) }));
    if (levels.some((l) => l.maxSegments > MAX_WINDOW_SEGMENTS)) return null;
    return { levels, where: { OR: levels.map((l) => ({ AND: [atOrUnder(l.root), atMostSegments(l.maxSegments)] })) } };
  }
  const maxSegments = Math.floor((prefix ? segmentsOf(prefix) : 0) + depth);
  if (maxSegments > MAX_WINDOW_SEGMENTS) return null;
  return { levels: [{ root: null, maxSegments }], where: atMostSegments(maxSegments) };
}

/** What lies below the window under one window ancestor, in one memory. */
export interface BelowWindowRow {
  memoryId: string;
  /** The ancestor at the window's last level (its loc has exactly the window's maximum number of segments). */
  ancestorLoc: string;
  /** How many of the nodes below it are its direct children (one level below the window). */
  directChildren: number;
}

/**
 * The scope of the aggregate: the same rows the listing's own `where` admits, stated once more in SQL. It must stay the
 * same set: the memories (already gated by the caller), live content nodes (no comment), the listed prefix, the branch the
 * memory is read under, and the runnable filter the tree applies to what it shows.
 */
export interface BelowWindowScope {
  memoryIds: string[];
  prefix: string;
  branch: { memoryId: string; prefixes: readonly string[] } | null;
  isRunnable: boolean | null;
}

/**
 * One statement: every live node below the window, grouped by its window ancestor. Its row count is the number of window
 * ancestors with something below them, never the number of nodes below them.
 */
export async function belowWindow(db: Pick<typeof Db, '$queryRaw'>, window: ListingWindow, scope: BelowWindowScope): Promise<BelowWindowRow[]> {
  if (scope.memoryIds.length === 0) return [];
  const likeUnder = (root: string) => `${escapePrismaLikePattern(`${root}:`)}%`;
  const k = window.levels.length === 1 && window.levels[0].root === null
    ? Prisma.sql`${window.levels[0].maxSegments}::int`
    : Prisma.sql`CASE ${Prisma.join(
      window.levels.map((l) => Prisma.sql`WHEN n.loc = ${l.root} OR n.loc LIKE ${likeUnder(l.root!)} THEN ${l.maxSegments}::int`),
      ' ',
    )} END`;
  const conditions: Prisma.Sql[] = [
    Prisma.sql`n.memory_id = ANY(${scope.memoryIds}::text[])`,
    Prisma.sql`n.deleted_at IS NULL`,
    Prisma.sql`n.node_type <> ${COMMENT_NODE_TYPE}`,
  ];
  if (scope.prefix) conditions.push(Prisma.sql`n.loc LIKE ${likeUnder(scope.prefix)}`);
  if (scope.branch) {
    const roots = [...scope.branch.prefixes];
    conditions.push(Prisma.sql`(n.memory_id <> ${scope.branch.memoryId} OR n.loc = ANY(${roots}::text[]) OR n.loc LIKE ANY(${roots.map(likeUnder)}::text[]))`);
  }
  if (scope.isRunnable !== null) conditions.push(Prisma.sql`n.is_runnable = ${scope.isRunnable}`);
  const rows = await db.$queryRaw<Array<{ memory_id: string; ancestor_loc: string; direct_children: number }>>`
    SELECT t.memory_id, t.ancestor_loc, (COUNT(*) FILTER (WHERE t.segments = t.k + 1))::int AS direct_children
    FROM (
      SELECT n.memory_id, s.segments, s.k, array_to_string((string_to_array(n.loc, ':'))[1:s.k], ':') AS ancestor_loc
      FROM nodes n
      CROSS JOIN LATERAL (SELECT length(n.loc) - length(replace(n.loc, ':', '')) + 1 AS segments, ${k} AS k) s
      WHERE ${Prisma.join(conditions, ' AND ')}
    ) t
    WHERE t.segments > t.k
    GROUP BY t.memory_id, t.ancestor_loc`;
  return rows.map((r) => ({ memoryId: r.memory_id, ancestorLoc: r.ancestor_loc, directChildren: r.direct_children }));
}
