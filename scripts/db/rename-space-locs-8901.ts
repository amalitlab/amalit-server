/**
 * #8901: remove the white space from the stored node locs that hold it (QAHD = A; QAHF = A: no alias, the old addresses
 * stop resolving). Hand-run, by an operator, under a production register grant; nothing here grants a run.
 *
 *   DATABASE_URL=<url> pnpm tsx scripts/db/rename-space-locs-8901.ts [--out <mapping.json>]
 *       the dry run (the default): plans the rename, performs it inside one transaction and ROLLS IT BACK, prints the
 *       plan and the sha256 of its canonical JSON, and writes that JSON to --out. Nothing it writes survives, but it is
 *       not read-only: it needs a write-capable credential, takes the memory-structure and loc locks, and writes
 *       revisions it rolls back. So in production it is a granted step too; the read-only step is the preflight SQL.
 *   DATABASE_URL=<url> pnpm tsx scripts/db/rename-space-locs-8901.ts --apply --mapping <mapping.json> --mapping-sha256 <hex> [--receipt <receipt.json>]
 *       re-plans from the database and refuses unless the plan is byte-identical to the mapping file and the file has
 *       the granted hash; then performs the same transaction and COMMITS it, and prints the receipt.
 *
 * WHAT IS RENAMED: every LIVE node in a LIVE memory whose loc holds white space (JavaScript's `\s`, which
 * {@link WHITESPACE_SQL} spells for PostgreSQL). Its new loc is the old one with the white space removed, nothing else
 * changed. Soft-deleted nodes and the memories of soft-deleted memories are never touched (#8901 condition 3).
 *
 * VEHICLE (#8901 question 1 = A): the shared subtree mover `moveNodeSubtree`, as `moveNode` calls it, as a
 * server-authored move (`principal: null`: it acts for no caller, so no caller gate applies). Each move takes the
 * locks `moveNode` takes, declared once for the whole run (`acquireLockSet`'s rule), except `writeAuthorityLocks`:
 * those serialize a CALLER's install and Agent-definition authority before its gate (#2206), and a server-authored move
 * has no caller and no gate. It refuses a protected (Channel) loc
 * and an over-limit subtree as `moveNode` does, and writes a revision for every moved node. It carries the
 * descendants and rebases the derived edge locs; an edge whose URN changed keeps its old one as an EDGE alias (#2947).
 * A node move records NO node alias (#6252, cor:urn:030:01): QAHF = A accepts that the old node addresses stop
 * resolving. No raw loc update is ever used (it would skip all of the above).
 *
 * ORDER: shallowest first. Moving `a b` carries `a b:c d` to `ab:c d`, which is then moved to `ab:cd`.
 *
 * STOP AND ASK (exit 3; the apply writes nothing): a new loc another row already holds (live or soft-deleted), two
 * renamed nodes that would land on one loc, a new loc that is still not a valid loc, or a move the mover refuses
 * (a Channel's protected loc, a subtree over the move limit, a derived edge collision), or a row that changed between
 * the plan and the write. No automatic suffix, ever (#8901 condition 2). Any other error (a lost connection, a
 * deadlock, a timeout) fails the run (exit 1) and is never recorded as a refusal.
 *
 * REFERENCES (the rest of #8901's list, decided in the issue thread):
 *  - followed by node id already, nothing written: the boot-prompt pointers (`boot_prompt_urn` is a hard-delete
 *    snapshot), and a Schedule or Webhook that has `entry_node_id` (its `entry_node_urn` is the immutable display and
 *    audit address, #2438);
 *  - written by this run: a Schedule or Webhook with no `entry_node_id` whose entry is a renamed node gets the node's
 *    id stamped, as a launch stamps it lazily (its URN stays as written); a web-fetch poll binding's `entry_node_urn`
 *    (no id column) is rewritten to the new loc in the same spelling; `agents.published_revision_loc` is rewritten;
 *  - reported, never written, listed in the receipt by table and count: records (`app_runs`, `usage_events`,
 *    `usage_node_read_days`, `node_edge_removals`, `git_mirror_obligations`);
 *  - STOP AND ASK when present ({@link STOP_REFERENCES}): node content that cites an old address, an owner-adopted
 *    automation pin that names one, and an `include_references` / `include_source_coverage` row for a renamed node.
 *
 * The plan, the rewrites and the reported references are all in the mapping file, so the grant names every one of them.
 */
import '../../src/composition/hooks.js';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PrismaClient, type Prisma } from '../../src/generated/prisma/index.js';
import { assertMoveWithinSizeLimit, SubtreeMoveTooLargeError } from '../../src/modules/core/lib/moveSizeLimit.js';
import { lockMemoryStructures } from '../../src/modules/core/lib/memoryStructureLock.js';
import { acquireLockSet, ancestorLocs, lockAncestorsForCreate, type LockKey } from '../../src/modules/core/lib/nodeSubtreeLock.js';
import {
  CrossMemoryMoveUnsupportedError, moveNodeSubtree, SubtreeMoveCollisionError, SubtreeMoveIntoSelfError,
  SubtreeMoveSchemaViolationError, SubtreeMoveSourceChangedError,
} from '../../src/modules/core/lib/nodeSubtreeMove.js';
import { announceNodesMoved } from '../../src/modules/core/lib/nodesMoved.js';
import { assertLocWritable, LocProtectedError } from '../../src/modules/core/lib/protectedLoc.js';
import { validateLoc } from '../../src/modules/core/lib/validateLoc.js';
import { ANY_SCHEME_PATTERN } from '../../src/shared/lib/urnScheme.js';

export const TAG = 'db.rename_space_locs_8901';

/** JavaScript's `\s`, spelled for a PostgreSQL bracket expression (the same 25 code points; pinned by the test). */
export const WHITESPACE_SQL = '[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
const WHITESPACE = /\s/u;

/** The new loc: the old one with every white-space code point removed, nothing else changed. */
export function despace(loc: string): string {
  return loc.replace(/\s/gu, '');
}

/** One renamed node. `move` is false for a node its renamed ancestor carries to its new loc. */
export interface PlannedNode { nodeId: string; memoryId: string; memoryUrn: string; oldLoc: string; newLoc: string; move: boolean }
/** One call of the mover, in order: `fromLoc` is the loc at that point of the run. */
export interface PlannedMove { nodeId: string; memoryId: string; fromLoc: string; toLoc: string }
export interface Refusal { kind: 'occupied' | 'duplicate-target' | 'invalid-loc' | 'citation' | 'move-refused' | 'drift'; memoryId: string; nodeId: string; loc: string; detail: string }
export interface Rewrite { table: string; id: string; column: string; from: string | null; to: string }
export interface Reported { table: string; id: string; column: string; nodeId: string }

export interface Plan {
  issue: 8901;
  nodes: PlannedNode[];
  moves: PlannedMove[];
  refusals: Refusal[];
  rewrites: Rewrite[];
  reported: Reported[];
  /** Soft-deleted nodes left at an address under a renamed node (the gate asks Holger about a restore of one). */
  softDeletedUnderRenamed: Array<{ nodeId: string; memoryId: string; loc: string }>;
}

type Db = PrismaClient | Prisma.TransactionClient;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const depth = (loc: string) => loc.split(':').length;

/** The rows to rename: live nodes in live memories whose loc holds white space. */
async function spacedNodes(db: Db): Promise<Array<{ id: string; memoryId: string; memoryUrn: string; loc: string }>> {
  return db.$queryRaw`
    SELECT n.id, n.memory_id AS "memoryId", m.urn AS "memoryUrn", n.loc
    FROM nodes n JOIN memories m ON m.id = n.memory_id
    WHERE n.deleted_at IS NULL AND m.deleted_at IS NULL AND n.loc ~ ${WHITESPACE_SQL}
    ORDER BY n.memory_id, n.loc`;
}

/** Order the moves: shallowest first, each from the loc its ancestors' moves left it at. */
export function planMoves(rows: ReadonlyArray<{ id: string; memoryId: string; memoryUrn: string; loc: string }>): { nodes: PlannedNode[]; moves: PlannedMove[] } {
  const sorted = [...rows].sort((a, b) => cmp(a.memoryId, b.memoryId) || depth(a.loc) - depth(b.loc) || cmp(a.loc, b.loc));
  const done = new Map<string, Array<{ from: string; to: string }>>();
  const nodes: PlannedNode[] = [];
  const moves: PlannedMove[] = [];
  for (const row of sorted) {
    const applied = done.get(row.memoryId) ?? [];
    let current = row.loc;
    for (const { from, to } of applied) {
      if (current === from) current = to;
      else if (current.startsWith(`${from}:`)) current = to + current.slice(from.length);
    }
    const newLoc = despace(row.loc);
    const move = WHITESPACE.test(current);
    if (move) {
      moves.push({ nodeId: row.id, memoryId: row.memoryId, fromLoc: current, toLoc: newLoc });
      applied.push({ from: current, to: newLoc });
      done.set(row.memoryId, applied);
    }
    nodes.push({ nodeId: row.id, memoryId: row.memoryId, memoryUrn: row.memoryUrn, oldLoc: row.loc, newLoc, move });
  }
  nodes.sort((a, b) => cmp(a.memoryId, b.memoryId) || cmp(a.oldLoc, b.oldLoc));
  return { nodes, moves };
}

/** Stop-and-ask refusals the plan shows before any move: an occupied or shared target, or a still-invalid loc. */
async function planRefusals(db: Db, nodes: PlannedNode[]): Promise<Refusal[]> {
  const refusals: Refusal[] = [];
  const renamed = new Set(nodes.map((n) => n.nodeId));
  const seen = new Map<string, string>();
  for (const n of nodes) {
    const key = `${n.memoryId}\u0000${n.newLoc}`;
    const first = seen.get(key);
    if (first) refusals.push({ kind: 'duplicate-target', memoryId: n.memoryId, nodeId: n.nodeId, loc: n.newLoc, detail: `also the new loc of node ${first}` });
    else seen.set(key, n.nodeId);
    let invalid: string | null = null;
    try { validateLoc(n.newLoc); } catch (e) { invalid = (e as Error).message; }
    if (invalid) refusals.push({ kind: 'invalid-loc', memoryId: n.memoryId, nodeId: n.nodeId, loc: n.newLoc, detail: invalid });
    const holder = await db.node.findFirst({ where: { memoryId: n.memoryId, loc: n.newLoc }, select: { id: true, deletedAt: true } });
    if (holder && !renamed.has(holder.id)) {
      refusals.push({ kind: 'occupied', memoryId: n.memoryId, nodeId: n.nodeId, loc: n.newLoc, detail: `held by ${holder.deletedAt ? 'soft-deleted' : 'live'} node ${holder.id}` });
    }
  }
  return refusals;
}

/** An entry URN in any spelling the server reads, reduced to `<memory urn>:<loc>` (scheme dropped, `::` folded). */
export function entryAddress(urn: string): string {
  return urn.replace(new RegExp(`^${ANY_SCHEME_PATTERN}:node:`, 'i'), '').replace(/::/g, ':');
}

/** The same URN with its loc tail replaced, in the spelling it was written in; null when the tail is not the old loc. */
export function respell(urn: string, oldLoc: string, newLoc: string): string | null {
  if (urn.endsWith(`:${oldLoc}`) && !urn.endsWith(`::${oldLoc.replace(/:/g, '::')}`)) return urn.slice(0, urn.length - oldLoc.length) + newLoc;
  const doubled = oldLoc.replace(/:/g, '::');
  if (urn.endsWith(`::${doubled}`)) return urn.slice(0, urn.length - doubled.length) + newLoc.replace(/:/g, '::');
  return null;
}

/** The references to the renamed nodes: what the run writes, and what it only reports. */
async function planReferences(db: Db, nodes: PlannedNode[]): Promise<{ rewrites: Rewrite[]; reported: Reported[] }> {
  const rewrites: Rewrite[] = [];
  const reported: Reported[] = [];
  if (nodes.length === 0) return { rewrites, reported };
  const byAddress = new Map(nodes.map((n) => [`${n.memoryUrn}:${n.oldLoc}`.toLowerCase(), n]));
  const byMemoryLoc = new Map(nodes.map((n) => [`${n.memoryId}\u0000${n.oldLoc}`, n]));
  const addresses = nodes.map((n) => `${n.memoryUrn}:${n.oldLoc}`);
  // A citation may spell an address with single or doubled colons (`root::slug::loc`), and in any case (the server
  // resolves the memory root case-insensitively); look for both spellings, case-insensitively. It errs toward stopping.
  const spellings = nodes.flatMap((n) => {
    const single = `${n.memoryUrn}:${n.oldLoc}`;
    const doubled = single.replace(/:/g, '::');
    return [{ text: single, nodeId: n.nodeId }, ...(doubled === single ? [] : [{ text: doubled, nodeId: n.nodeId }])];
  });
  const spelledBy = new Map(spellings.map((x) => [x.text, x.nodeId]));
  const hit = (urn: string | null) => (urn == null ? undefined : byAddress.get(entryAddress(urn).toLowerCase()));
  // An ILIKE filter narrows the scan (case-insensitive, as the match below is); the exact match is entryAddress's.
  const likeAny = [...new Set(addresses.flatMap((a) => [a, a.replace(/:/g, '::')]))].map((a) => `%${a.replace(/[\\%_]/g, '\\$&')}`);

  for (const table of ['agent_schedules', 'agent_webhooks'] as const) {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; urn: string; entryNodeId: string | null }>>(
      `SELECT id, entry_node_urn AS urn, entry_node_id AS "entryNodeId" FROM ${table} WHERE entry_node_urn ILIKE ANY($1::text[]) ORDER BY id`, likeAny);
    for (const r of rows) {
      const n = hit(r.urn);
      if (!n) continue;
      if (r.entryNodeId === null) rewrites.push({ table, id: r.id, column: 'entry_node_id', from: null, to: n.nodeId });
    }
  }
  const polls = await db.$queryRaw<Array<{ id: string; urn: string }>>`
    SELECT job_id AS id, entry_node_urn AS urn FROM webfetch_poll_bindings WHERE entry_node_urn ILIKE ANY(${likeAny}::text[]) ORDER BY job_id`;
  for (const r of polls) {
    const n = hit(r.urn);
    if (!n) continue;
    const to = respell(r.urn, n.oldLoc, n.newLoc);
    if (to) rewrites.push({ table: 'webfetch_poll_bindings', id: r.id, column: 'entry_node_urn', from: r.urn, to });
    else reported.push({ table: 'webfetch_poll_bindings', id: r.id, column: 'entry_node_urn', nodeId: n.nodeId });
  }
  const agents = await db.$queryRaw<Array<{ id: string; memoryId: string; loc: string }>>`
    SELECT id, system_memory_id AS "memoryId", published_revision_loc AS loc FROM agents
    WHERE published_revision_loc ~ ${WHITESPACE_SQL} AND system_memory_id IS NOT NULL ORDER BY id`;
  for (const a of agents) {
    const n = byMemoryLoc.get(`${a.memoryId}\u0000${a.loc}`);
    if (n) rewrites.push({ table: 'agents', id: a.id, column: 'published_revision_loc', from: a.loc, to: n.newLoc });
  }

  // Reported only. Each query names the row and the renamed node it points at, never a value.
  const runs = await db.$queryRaw<Array<{ id: string; entry: string; cur: string | null }>>`
    SELECT id, entry_node_urn AS entry, cur_node_urn AS cur FROM app_runs
    WHERE entry_node_urn ILIKE ANY(${likeAny}::text[]) OR cur_node_urn ILIKE ANY(${likeAny}::text[]) ORDER BY id`;
  for (const r of runs) {
    const e = hit(r.entry);
    if (e) reported.push({ table: 'app_runs', id: r.id, column: 'entry_node_urn', nodeId: e.nodeId });
    const c = hit(r.cur);
    if (c) reported.push({ table: 'app_runs', id: r.id, column: 'cur_node_urn', nodeId: c.nodeId });
  }
  const memoryLocPairs = JSON.stringify(nodes.map((n) => ({ m: n.memoryId, l: n.oldLoc })));
  const byPair = async (table: string, column: string, memoryColumn: string, idColumn = 'id') => {
    const rows = await db.$queryRawUnsafe<Array<{ id: string; memoryId: string; loc: string }>>(
      `SELECT t.${idColumn}::text AS id, t.${memoryColumn} AS "memoryId", t.${column} AS loc FROM ${table} t
       JOIN jsonb_to_recordset($1::jsonb) AS p(m text, l text) ON p.m = t.${memoryColumn} AND p.l = t.${column}
       ORDER BY 1`, memoryLocPairs);
    for (const r of rows) {
      const n = byMemoryLoc.get(`${r.memoryId}\u0000${r.loc}`);
      if (n) reported.push({ table, id: r.id, column, nodeId: n.nodeId });
    }
  };
  await byPair('usage_events', 'node_loc', 'memory_id');
  await byPair('usage_node_read_days', 'node_loc', 'memory_id');
  await byPair('node_edge_removals', 'target_loc', 'target_memory_id');
  await byPair('include_references', 'target_loc', 'target_memory_id');
  await byPair('include_source_coverage', 'source_loc', 'source_memory_id');
  const obligations = await db.$queryRaw<Array<{ memoryId: string; nodeId: string; kind: string; loc: string; branch: string }>>`
    SELECT t.memory_id AS "memoryId", t.node_id AS "nodeId", t.kind::text AS kind, t.remove_loc AS loc, t.branch FROM git_mirror_obligations t
    JOIN jsonb_to_recordset(${memoryLocPairs}::jsonb) AS p(m text, l text) ON p.m = t.memory_id AND p.l = t.remove_loc
    ORDER BY 1, 2, 3`;
  for (const o of obligations) {
    const n = byMemoryLoc.get(`${o.memoryId}\u0000${o.loc}`);
    if (n) reported.push({ table: 'git_mirror_obligations', id: `${o.memoryId}/${o.nodeId}/${o.kind}/${o.branch}`, column: 'remove_loc', nodeId: n.nodeId });
  }
  // Node content and automation pins that spell an old address (any scheme: the address is the URN's tail).
  const texts = spellings.map((x) => x.text);
  const citing = await db.$queryRaw<Array<{ id: string; address: string }>>`
    SELECT n.id, a.address FROM nodes n
    JOIN unnest(${texts}::text[]) AS a(address) ON strpos(lower(n.content), lower(a.address)) > 0 OR strpos(lower(n.data::text), lower(a.address)) > 0
    WHERE n.deleted_at IS NULL ORDER BY 1, 2`;
  const cited = new Set<string>();
  for (const c of citing) {
    const nodeId = spelledBy.get(c.address)!;
    if (cited.has(`${c.id}\u0000${nodeId}`)) continue;
    cited.add(`${c.id}\u0000${nodeId}`);
    reported.push({ table: 'nodes', id: c.id, column: 'content', nodeId });
  }
  for (const table of ['agent_schedules', 'agent_webhooks'] as const) {
    const pins = await db.$queryRawUnsafe<Array<{ id: string; address: string }>>(
      `SELECT t.id, a.address FROM ${table} t JOIN unnest($1::text[]) AS a(address) ON strpos(lower(t.automation_pin::text), lower(a.address)) > 0 ORDER BY 1, 2`, texts);
    const pinned = new Set<string>();
    for (const p of pins) {
      const nodeId = spelledBy.get(p.address)!;
      if (pinned.has(`${p.id}\u0000${nodeId}`)) continue;
      pinned.add(`${p.id}\u0000${nodeId}`);
      reported.push({ table, id: p.id, column: 'automation_pin', nodeId });
    }
  }
  reported.sort((a, b) => cmp(a.table, b.table) || cmp(a.id, b.id) || cmp(a.column, b.column) || cmp(a.nodeId, b.nodeId));
  rewrites.sort((a, b) => cmp(a.table, b.table) || cmp(a.id, b.id) || cmp(a.column, b.column));
  return { rewrites, reported };
}

/** Soft-deleted nodes whose loc sits under a renamed node's old loc: left where they are (condition 3), and named. */
async function softDeletedUnder(db: Db, nodes: PlannedNode[]): Promise<Plan['softDeletedUnderRenamed']> {
  if (nodes.length === 0) return [];
  return db.$queryRaw`
    SELECT DISTINCT n.id AS "nodeId", n.memory_id AS "memoryId", n.loc FROM nodes n
    JOIN jsonb_to_recordset(${JSON.stringify(nodes.map((p) => ({ m: p.memoryId, l: p.oldLoc })))}::jsonb) AS p(m text, l text)
      ON p.m = n.memory_id AND starts_with(n.loc, p.l || ':')
    WHERE n.deleted_at IS NOT NULL ORDER BY 2, 3, 1`;
}

/**
 * The reported references that stop the run and ask (gate ruling on #8901, issuecomment-8106918754, condition c): node
 * content or an automation pin that cites an old address is never rewritten. The two include tables are derived from
 * includer content and no writer keeps them current on a move (#2063 R1 has no production writer), so a row of either
 * that names a renamed node is the same citation, or a gap the gate rules on (condition b): it stops the run too.
 */
export const STOP_REFERENCES: ReadonlySet<string> = new Set([
  'nodes.content', 'agent_schedules.automation_pin', 'agent_webhooks.automation_pin',
  'include_references.target_loc', 'include_source_coverage.source_loc',
]);

/** The reported rows by table and column, with their count: the receipt's group (3) summary (condition a). */
export function reportedCounts(reported: readonly Reported[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of reported) out[`${r.table}.${r.column}`] = (out[`${r.table}.${r.column}`] ?? 0) + 1;
  return out;
}

/** Read the database and plan the run. Reads only. */
export async function plan(db: Db): Promise<Plan> {
  const { nodes, moves } = planMoves(await spacedNodes(db));
  const refusals = await planRefusals(db, nodes);
  const { rewrites, reported } = await planReferences(db, nodes);
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  for (const r of reported) {
    if (!STOP_REFERENCES.has(`${r.table}.${r.column}`)) continue;
    const n = byId.get(r.nodeId)!;
    refusals.push({ kind: 'citation', memoryId: n.memoryId, nodeId: n.nodeId, loc: n.oldLoc, detail: `${r.table}.${r.column} row ${r.id} names it` });
  }
  return { issue: 8901, nodes, moves, refusals, rewrites, reported, softDeletedUnderRenamed: await softDeletedUnder(db, nodes) };
}

/** The canonical JSON the grant's hash names: the plan as built (its arrays are sorted), two-space indented, one newline. */
export function canonical(p: Plan): string {
  return `${JSON.stringify(p, null, 2)}\n`;
}
export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Counts the receipt shows before and after. */
export async function counts(db: Db) {
  const [row] = await db.$queryRaw<Array<Record<string, bigint>>>`
    SELECT
      (SELECT count(*) FROM nodes n JOIN memories m ON m.id = n.memory_id WHERE n.deleted_at IS NULL AND m.deleted_at IS NULL AND n.loc ~ ${WHITESPACE_SQL}) AS "liveSpacedNodes",
      (SELECT count(*) FROM nodes WHERE deleted_at IS NOT NULL AND loc ~ ${WHITESPACE_SQL}) AS "softDeletedSpacedNodes",
      (SELECT count(*) FROM memories WHERE deleted_at IS NOT NULL AND urn ~ ${WHITESPACE_SQL}) AS "softDeletedSpacedMemories",
      (SELECT count(*) FROM nodes) AS nodes,
      (SELECT count(*) FROM nodes WHERE deleted_at IS NULL) AS "liveNodes",
      (SELECT count(*) FROM edges) AS edges,
      (SELECT count(*) FROM edges WHERE loc ~ ${WHITESPACE_SQL}) AS "spacedEdgeLocs",
      (SELECT count(*) FROM urn_aliases WHERE entity_type = 'NODE') AS "nodeAliases",
      (SELECT count(*) FROM urn_aliases WHERE entity_type = 'EDGE') AS "edgeAliases"`;
  return Object.fromEntries(Object.entries(row!).map(([k, v]) => [k, Number(v)]));
}

/** A row the plan read changed before the run wrote it: the plan no longer holds, so the run stops and asks. */
class PlanDrift extends Error {
  override readonly name = 'PlanDrift';
}

/** The mover's own refusals (and the plan's drift): each becomes a stop-and-ask refusal. Anything else fails the run. */
const REFUSAL_ERRORS = [
  PlanDrift, LocProtectedError, SubtreeMoveTooLargeError, SubtreeMoveCollisionError, SubtreeMoveIntoSelfError,
  SubtreeMoveSourceChangedError, CrossMemoryMoveUnsupportedError, SubtreeMoveSchemaViolationError,
] as const;
export const isMoveRefusal = (e: unknown): boolean => REFUSAL_ERRORS.some((cls) => e instanceof cls);

class Rollback extends Error {
  constructor(readonly moved: Moved[]) { super('dry run: rolled back'); }
}
type Moved = { memoryId: string; moved: Array<{ id: string; previousLoc: string; loc: string }> };

const EDITOR = { userId: null, info: 'script:rename-space-locs-8901' } as const;

/**
 * Perform the plan in ONE transaction: every move, then the rewrites. `commit: false` rolls it back (the dry run);
 * a move the mover refuses becomes a `move-refused` refusal. Returns what moved, for the mirror after a commit.
 */
async function execute(db: PrismaClient, p: Plan, commit: boolean): Promise<{ moved: Moved[]; refusals: Refusal[] }> {
  const memoryIds = [...new Set(p.moves.map((m) => m.memoryId))].sort();
  const keys: LockKey[] = p.moves.flatMap((m) => [
    ...ancestorLocs(m.toLoc).map((loc) => ({ memoryId: m.memoryId, loc })),
    ...ancestorLocs(m.fromLoc).map((loc) => ({ memoryId: m.memoryId, loc })),
    { memoryId: m.memoryId, loc: m.fromLoc },
  ]);
  let current: PlannedMove | null = null;
  let rewriting: Rewrite | null = null;
  try {
    const moved = await db.$transaction(async (tx) => {
      const out: Moved[] = [];
      await lockMemoryStructures(tx, memoryIds);
      await acquireLockSet(tx, keys);
      for (const m of p.moves) {
        current = m;
        const source = await tx.node.findUnique({ where: { id: m.nodeId } });
        if (!source || source.deletedAt || source.memoryId !== m.memoryId || source.loc !== m.fromLoc) {
          throw new PlanDrift(`node ${m.nodeId} is no longer at its planned loc`);
        }
        await assertLocWritable(tx, m.memoryId, [m.fromLoc, m.toLoc], 'move');
        await assertMoveWithinSizeLimit(tx, source);
        await lockAncestorsForCreate(tx, m.memoryId, m.toLoc);
        const result = await moveNodeSubtree(tx, { source, destLoc: m.toLoc, editor: EDITOR, principal: null, ownerLimitCaller: null });
        out.push({ memoryId: m.memoryId, moved: result.moved });
      }
      current = null;
      for (const w of p.rewrites) {
        rewriting = w;
        const n = w.table === 'agents'
          ? await tx.$executeRaw`UPDATE agents SET published_revision_loc = ${w.to} WHERE id = ${w.id} AND published_revision_loc = ${w.from}`
          : w.table === 'webfetch_poll_bindings'
            ? await tx.$executeRaw`UPDATE webfetch_poll_bindings SET entry_node_urn = ${w.to} WHERE job_id = ${w.id} AND entry_node_urn = ${w.from}`
            : await tx.$executeRawUnsafe(`UPDATE ${w.table === 'agent_schedules' ? 'agent_schedules' : 'agent_webhooks'} SET entry_node_id = $1 WHERE id = $2 AND entry_node_id IS NULL`, w.to, w.id);
        if (n !== 1) throw new PlanDrift(`the ${w.table} row ${w.id} changed since it was planned`);
      }
      rewriting = null;
      const left = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM nodes WHERE id = ANY(${p.nodes.map((n) => n.nodeId)}::text[]) AND loc ~ ${WHITESPACE_SQL}`;
      if (left.length > 0) throw new Error(`${left.length} renamed node(s) still hold white space`);
      if (!commit) throw new Rollback(out);
      return out;
    }, { timeout: 300_000 });
    return { moved, refusals: [] };
  } catch (e) {
    if (e instanceof Rollback) return { moved: e.moved, refusals: [] };
    // Only the mover's refusals and a drifted row stop and ask; a database fault (a lost connection, a deadlock, a
    // timeout) fails the run, so it never becomes a refusal a grant could hash.
    if (!isMoveRefusal(e)) throw e;
    const detail = `${(e as Error).name}: ${(e as Error).message}`;
    const m = current as PlannedMove | null;
    if (m) return { moved: [], refusals: [{ kind: e instanceof PlanDrift ? 'drift' : 'move-refused', memoryId: m.memoryId, nodeId: m.nodeId, loc: m.toLoc, detail }] };
    const w = rewriting as Rewrite | null;
    return { moved: [], refusals: [{ kind: 'drift', memoryId: '', nodeId: w ? `${w.table}:${w.id}` : '', loc: '', detail }] };
  }
}

/**
 * The plan the grant names: the read plan, plus the refusal of a move the mover refuses when the run is performed
 * and rolled back. The dry run and the apply both build it, so their files compare byte for byte.
 */
async function fullPlan(db: PrismaClient): Promise<Plan> {
  const p = await plan(db);
  if (p.refusals.length > 0) return p;
  const { refusals } = await execute(db, p, false);
  return { ...p, refusals };
}

export interface RenameIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** @internal Test seam: the client to use instead of a new one on DATABASE_URL. */
  db?: PrismaClient;
  /** @internal Test seam: runs after the apply re-plans and before it writes. */
  afterPlan?: () => Promise<void>;
}

function args(argv: readonly string[]): Map<string, string | true> | null {
  const out = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--apply' || a === '--dry-run') out.set(a, true);
    else if (['--out', '--mapping', '--mapping-sha256', '--receipt'].includes(a) && i + 1 < argv.length) out.set(a, argv[++i]!);
    else return null;
  }
  return out;
}

const USAGE = `${TAG}.usage: [--dry-run] [--out <mapping.json>] | --apply --mapping <mapping.json> --mapping-sha256 <hex> [--receipt <receipt.json>]`;

/** Exit codes: 0 done, 2 usage, 3 stop and ask (refusals; nothing written), 4 the mapping or its hash does not match. */
export async function main(argv: readonly string[], io: RenameIo): Promise<number> {
  const a = args(argv);
  const apply = a?.get('--apply') === true;
  if (!a || (apply && a.has('--dry-run')) || (apply && (typeof a.get('--mapping') !== 'string' || typeof a.get('--mapping-sha256') !== 'string'))
    || (!apply && (a.has('--mapping') || a.has('--mapping-sha256') || a.has('--receipt')))) {
    io.log(USAGE);
    return 2;
  }
  const db = io.db ?? new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
  try {
    if (!apply) {
      const full = await fullPlan(db);
      const text = canonical(full);
      const out = a.get('--out');
      if (typeof out === 'string') writeFileSync(out, text);
      io.log(`${TAG} dry_run nodes=${full.nodes.length} moves=${full.moves.length} rewrites=${full.rewrites.length} reported=${full.reported.length} refusals=${full.refusals.length} soft_deleted_under=${full.softDeletedUnderRenamed.length} sha256=${sha256(text)}`);
      for (const n of full.nodes) io.log(`${TAG} node ${n.nodeId} ${JSON.stringify(n.oldLoc)} -> ${JSON.stringify(n.newLoc)}${n.move ? '' : ' (carried)'}`);
      for (const r of full.refusals) io.log(`${TAG} refusal ${r.kind} node=${r.nodeId} ${JSON.stringify(r.loc)}: ${r.detail}`);
      return full.refusals.length > 0 ? 3 : 0;
    }
    const text = readFileSync(a.get('--mapping') as string, 'utf8');
    if (sha256(text) !== (a.get('--mapping-sha256') as string).toLowerCase()) {
      io.log(`${TAG} refused: the mapping file's sha256 is not the granted one; nothing written`);
      return 4;
    }
    const granted = JSON.parse(text) as Plan;
    const before = await counts(db);
    const fresh = await fullPlan(db);
    if (fresh.nodes.length === 0 && granted.nodes.length > 0) {
      const placed = await db.node.findMany({ where: { id: { in: granted.nodes.map((n) => n.nodeId) } }, select: { id: true, loc: true } });
      const at = new Map(placed.map((n) => [n.id, n.loc]));
      if (granted.nodes.every((n) => at.get(n.nodeId) === n.newLoc)) {
        io.log(`${TAG} already applied: every node of the mapping holds its new loc; nothing written`);
        return 0;
      }
    }
    if (canonical(fresh) !== text) {
      io.log(`${TAG} refused: the database no longer plans the granted mapping (re-run the dry run and ask again); nothing written`);
      return 4;
    }
    if (fresh.refusals.length > 0) {
      io.log(`${TAG} refused: the mapping holds ${fresh.refusals.length} refusal(s); stop and ask; nothing written`);
      return 3;
    }
    await io.afterPlan?.();
    // A change after the re-plan is caught in the transaction: each move and each rewrite re-checks its row.
    const { moved, refusals } = await execute(db, fresh, true);
    if (refusals.length > 0) {
      for (const r of refusals) io.log(`${TAG} refusal ${r.kind} node=${r.nodeId} ${JSON.stringify(r.loc)}: ${r.detail}`);
      io.log(`${TAG} refused: nothing written`);
      return 3;
    }
    for (const m of moved) announceNodesMoved(db, { fromMemoryId: m.memoryId, toMemoryId: m.memoryId, moved: m.moved, clientId: null });
    const receipt = {
      issue: 8901, mappingSha256: sha256(text), before, after: await counts(db),
      mapping: fresh.nodes.map((n) => ({ nodeId: n.nodeId, memoryUrn: n.memoryUrn, oldLoc: n.oldLoc, newLoc: n.newLoc })),
      rewritten: fresh.rewrites, reportedCounts: reportedCounts(fresh.reported), reported: fresh.reported, softDeletedUnderRenamed: fresh.softDeletedUnderRenamed,
    };
    const out = a.get('--receipt');
    if (typeof out === 'string') writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`);
    io.log(`${TAG} applied nodes=${fresh.nodes.length} moves=${fresh.moves.length} rewrites=${fresh.rewrites.length} reported=${fresh.reported.length}`);
    io.log(JSON.stringify(receipt));
    return 0;
  } finally {
    if (!io.db) await db.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2), { env: process.env, log: (line) => console.log(line) })
    .then((code) => process.exit(code), (err) => { console.error(`${TAG} failed: ${(err as Error).name}`); process.exit(1); });
}
