/**
 * #589 — `Query.matchPaths`, and through it MCP `hadron_match_paths`: the nodes of one memory whose stored file path
 * patterns (`properties.appliesWhen.changedPathGlobs`) match any of the caller's paths
 * (hrn:node:hadronmemory.com:specs:cor:api:020:01). Only path patterns are judged: the rest of `appliesWhen` is returned
 * as stored for the caller to apply.
 *
 * The read gate is the one `findNodes` scopes with ({@link resolveNodeReadScopeIds} plus the caller's branch grants),
 * so this read admits exactly the nodes a search of the same memory admits. A memory the caller cannot read answers as
 * a missing one (cor:api:140:03).
 */
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { admitOperationRate } from '../../../../auth/lib/rateLimit/index.js';
import { transportRateIdentity } from '../../../../auth/lib/rateLimit/identity.js';
import { escapePrismaLikePattern } from '../../../lib/literalLocPrefix.js';
import { COMMENT_NODE_TYPE } from '../../../lib/comments/index.js';
import { MemoryNotFoundError } from '../../../lib/asset/gate.js';
import { resolveReadableMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import { branchRestrictionWhere, branchesWithin } from '../../../lib/auth/branchRead.js';
import { effectiveScope, markInherited } from '../../../lib/memoryInheritance.js';
import type { InheritedFrom } from '../../../lib/inheritedFrom.js';
import { nodesUsed, toNodeRefs } from '../../../lib/nodeUse.js';
import { validateParentRel, InvalidParentRelError } from '../../../lib/parentRel.js';
import { compileGlob, GlobBudgetError, matchGlob, splitPath, type GlobBudget } from '../../../lib/pathGlob.js';
import { safeNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { assertFullyQualifiedUrn, hasSchemePrefix, parseUrnInput, splitNodeUrn } from '../../../../../shared/lib/urn.js';
import { type Context, loadMemoryUrn, nodeBranchScopes } from './resolvers.helpers.js';
import { resolveNodeReadScopeIds } from './resolvers.query.node.js';

export const MATCH_PATHS_MAX_PATHS = 1000;
export const MATCH_PATHS_MAX_PATH_LENGTH = 1024;
/** Per stored node; a longer list, or a longer pattern, is skipped and named like any other unusable value. */
export const MATCH_PATHS_MAX_PATTERNS = 100;
export const MATCH_PATHS_MAX_PATTERN_LENGTH = 1024;
/** Nodes carrying patterns that one call reads; over it the call is refused, never cut short. */
export const MATCH_PATHS_MAX_NODES = 1000;
const MATCH_PATHS_STEP_BUDGET = 50_000_000;
/** The event loop is handed back after about this many steps. */
const STEPS_PER_SLICE = 2_000_000;

export interface PathMatch {
  urn: string;
  loc: string;
  name: string;
  /** The stored patterns that matched at least one path, in stored order. */
  patterns: string[];
  appliesWhen: unknown;
  inheritedFrom: InheritedFrom | null;
}
export interface PathMatchSkipped {
  urn: string;
  loc: string;
  reason: string;
}
export interface MatchPathsResult {
  matches: PathMatch[];
  skipped: PathMatchSkipped[];
}

const badInput = (message: string) => new GraphQLError(`matchPaths: ${message}`, { extensions: { code: 'BAD_USER_INPUT' } });

function checkPaths(paths: readonly unknown[]): asserts paths is string[] {
  if (!Array.isArray(paths) || paths.length === 0) throw badInput('paths must name at least one path.');
  if (paths.length > MATCH_PATHS_MAX_PATHS) throw badInput(`paths takes at most ${MATCH_PATHS_MAX_PATHS} entries.`);
  // The position names the bad entry; the value is never quoted back.
  paths.forEach((path, i) => {
    if (typeof path !== 'string' || path === '') throw badInput(`paths[${i}] must be a non-empty string.`);
    if (path.length > MATCH_PATHS_MAX_PATH_LENGTH) {
      throw badInput(`paths[${i}] is longer than ${MATCH_PATHS_MAX_PATH_LENGTH} characters.`);
    }
    if (path.startsWith('/')) throw badInput(`paths[${i}] must be relative to the repository root, without a leading "/".`);
  });
}

/** Why a stored `changedPathGlobs` value cannot be used, or null when it can. */
function patternsFault(value: unknown): string | null {
  if (!Array.isArray(value) || value.some((p) => typeof p !== 'string')) return 'changedPathGlobs is not a list of strings';
  if (value.length > MATCH_PATHS_MAX_PATTERNS) return `changedPathGlobs has more than ${MATCH_PATHS_MAX_PATTERNS} patterns`;
  if (value.some((p: string) => p.length > MATCH_PATHS_MAX_PATTERN_LENGTH)) {
    return `a pattern is longer than ${MATCH_PATHS_MAX_PATTERN_LENGTH} characters`;
  }
  return null;
}

/** The subtree root as a bare loc of `memoryId`, or null when it names nothing this caller can read. */
async function parentLoc(
  ctx: Context,
  parentRel: string,
  memoryId: string,
  canRead: (id: string) => Promise<boolean>,
): Promise<string | null> {
  try {
    validateParentRel(parentRel);
  } catch (e) {
    if (e instanceof InvalidParentRelError) throw badInput(e.message);
    throw e;
  }
  if (parseUrnInput(parentRel).type !== 'node') {
    if (hasSchemePrefix(parentRel)) throw badInput('parentRel must be a node URN or a bare loc.');
    return parentRel.trim();
  }
  const { memoryUrn, loc } = splitNodeUrn(parentRel);
  let parentMemoryId: string;
  try {
    ({ id: parentMemoryId } = await resolveReadableMemoryRef(ctx.db, memoryUrn, canRead));
  } catch (e) {
    if (e instanceof MemoryNotFoundError) return null;
    throw e;
  }
  if (!(await canRead(parentMemoryId))) return null;
  if (parentMemoryId !== memoryId) throw badInput('parentRel and memoryRef must name the same memory.');
  return loc;
}

export const matchPathsQueries = {
  matchPaths: async (
    _: unknown,
    { memoryRef, paths, parentRel }: { memoryRef: string; paths: string[]; parentRel?: string | null },
    ctx: Context,
  ): Promise<MatchPathsResult> => {
    // Input is judged before anything is looked up, so a refusal says nothing about the memory.
    checkPaths(paths);
    if (!isId(memoryRef)) assertFullyQualifiedUrn(memoryRef, 'memory');
    await admitOperationRate(ctx, ctx.db, 'FAN_OUT_READS', ctx.limiterIdentity ?? transportRateIdentity(ctx));

    const branches = await nodeBranchScopes(ctx);
    const wholeOf = new Map<string, Promise<string[]>>();
    const whole = (id: string) => {
      let pending = wholeOf.get(id);
      if (!pending) wholeOf.set(id, (pending = resolveNodeReadScopeIds(ctx, { memoryRefs: [id] }, null)));
      return pending;
    };
    const canRead = async (id: string) => branches.has(id) || (await whole(id)).length > 0;
    const { id: memoryId } = await resolveReadableMemoryRef(ctx.db, memoryRef, canRead);
    if (!(await canRead(memoryId))) throw new MemoryNotFoundError(memoryRef);

    const empty: MatchPathsResult = { matches: [], skipped: [] };
    let subtree: Prisma.NodeWhereInput[] = [];
    if (parentRel != null) {
      const loc = await parentLoc(ctx, parentRel, memoryId, canRead);
      if (loc === null) return empty;
      subtree = [{ OR: [{ loc }, { loc: { startsWith: escapePrismaLikePattern(`${loc}:`) } }] }];
    }

    // cor:dmo:050:14 — an Agent's system memory reads with what it inherits. A branch-only memory never reads through
    // to a base.
    const readable = await whole(memoryId);
    const inheritance = readable.length > 0 ? await effectiveScope(ctx.db, readable) : null;
    const branchWhere = inheritance ? null : branchRestrictionWhere(branchesWithin(branches, [memoryId]));

    const rows = await ctx.db.node.findMany({
      where: {
        memoryId: { in: inheritance ? inheritance.memoryIds : [memoryId] },
        deletedAt: null,
        nodeType: { not: COMMENT_NODE_TYPE },
        properties: { path: ['appliesWhen', 'changedPathGlobs'], not: Prisma.AnyNull },
        AND: [
          ...subtree,
          ...(branchWhere ? [branchWhere as Prisma.NodeWhereInput] : []),
          ...(inheritance && inheritance.excludeNodeIds.length > 0 ? [{ id: { notIn: inheritance.excludeNodeIds } }] : []),
        ],
      },
      select: { id: true, loc: true, name: true, memoryId: true, properties: true },
      take: MATCH_PATHS_MAX_NODES + 1,
    });
    if (rows.length > MATCH_PATHS_MAX_NODES) {
      throw badInput(`more than ${MATCH_PATHS_MAX_NODES} nodes carry path patterns here. Narrow the search with parentRel.`);
    }
    if (inheritance) markInherited(rows, inheritance.inheritedFrom);
    // Loc order by code point, the same on every database collation; the id settles an equal loc.
    rows.sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : a.id < b.id ? -1 : 1));

    const splitPaths = paths.map(splitPath);
    const budget: GlobBudget = { steps: MATCH_PATHS_STEP_BUDGET };
    let sliceFloor = budget.steps - STEPS_PER_SLICE;
    const result: MatchPathsResult = { matches: [], skipped: [] };
    const used: typeof rows = [];
    try {
      for (const row of rows) {
        const appliesWhen = (row.properties as { appliesWhen: { changedPathGlobs: unknown } }).appliesWhen;
        const stored = appliesWhen.changedPathGlobs;
        const fault = patternsFault(stored);
        const urn = async () => safeNodeUrnV2((await loadMemoryUrn(ctx, row.memoryId)) ?? row.memoryId, row.loc);
        if (fault) {
          result.skipped.push({ urn: await urn(), loc: row.loc, reason: fault });
          continue;
        }
        const patterns = (stored as string[]).filter((pattern) => {
          const glob = compileGlob(pattern);
          return splitPaths.some((path) => matchGlob(glob, path, budget));
        });
        if (patterns.length > 0) {
          const { inheritedFrom } = row as { inheritedFrom?: InheritedFrom };
          result.matches.push({
            urn: await urn(), loc: row.loc, name: row.name, patterns, appliesWhen, inheritedFrom: inheritedFrom ?? null,
          });
          used.push(row);
        }
        if (budget.steps < sliceFloor) {
          sliceFloor = budget.steps - STEPS_PER_SLICE;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } catch (e) {
      if (e instanceof GlobBudgetError) throw badInput(`${e.message} Send fewer paths or narrow the search with parentRel.`);
      throw e;
    }
    nodesUsed(ctx.db, 'read', toNodeRefs(used), ctx);
    return result;
  },
};
