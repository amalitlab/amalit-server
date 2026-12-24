/**
 * The rename of the Agents a copy keeps of an owner who is not kept (#7862, Deltas 1 and 2). Each such Agent and the
 * memories that move with it get the URN `<serverOrganization>:<slug>`, and every mention of the old URN in a kept row
 * is rewritten: identity columns, references, text and JSON. A mention where a rewrite would change what a person
 * signed, or inside a secret or a key, refuses at `plan`. Approvals and signatures stay as they are: a rewritten node
 * reads SUPERSEDED (cor:dmo:120:04, cor:dmo:130:05).
 *
 * Runs inside the transaction of the caller: `planRename` reads and fills one keep set (`rewritten_nodes`),
 * `applyRename` writes after the wipe, with the user triggers off. Each trigger that would fire on a rewritten column
 * is named in
 * `REWRITE_TRIGGERS` (mentions.ts): switched on for the rename, replayed here, or shown to be unaffected; any other
 * refuses at `plan`.
 *
 * Memory and time: every row with a mention is read into this process with the value before and after the rewrite, and
 * each text and JSON column of a kept table is scanned with a regular expression up to four times (plan, apply, its
 * recount and the check). That is meant for a one-off cut on a host that serves nobody.
 */
import type { Client } from 'pg';
import { computeContentHash } from '../../../src/modules/core/lib/contentHash.js';
import { SYSTEM_MEMORY_CLASS } from '../../../src/modules/core/lib/embedding/indexing.js';
import { FRESH_PLAINTEXT_REQUIRED } from '../../../src/modules/core/services/embedding/obligation.js';
import { RAW_CHAT_TURN_LOC_PATTERN } from '../../../src/modules/core/services/embedding/rawChat.js';
import { sha256Hex } from '../../../src/modules/platform/lib/bootCompile/provenance.js';
import { type Catalog, KeepRefusal, keepWhere, quoteIdent } from './engine.js';
import {
  DERIVED_COLUMNS,
  DROPPED_COLUMNS,
  ENCRYPTED_NODE_COLUMNS,
  ENCRYPTED_NODE_TABLES,
  IDENTITY_COLUMNS,
  type MentionClass,
  mentionClass,
  REWRITE_TRIGGERS,
  SECRET_COLUMNS,
  SIGNED_TABLES,
} from './mentions.js';
import { RULES } from './rules.js';

/** One Agent or memory that moves to `serverOrganization`, and its URN before and after. */
export interface Moved {
  kind: 'agent' | 'memory';
  old: string;
  new: string;
}

export interface RenamePlan {
  moved: Moved[];
  /** #8266: the moved rows whose new URN the input's `renames` names, as `<kind> <old> -> <new>`. */
  renamedByMap: string[];
  /** Rows whose column holds a mention, per `table.column`: each is rewritten. */
  rewrites: Record<string, number>;
  /** Nodes that read APPROVED and whose title, abstract or content is rewritten: under their new URN, approve again on the target. */
  approvalsSuperseded: string[];
  /** Nodes whose approved revision is a retained snapshot that is rewritten: they read TAMPERED until approved again. */
  approvalSnapshotRewritten: string[];
  /** Compiled boot prompts whose text is rewritten: served or approved again only after a recompile on the target. */
  recompileOnTarget: string[];
  /** Encrypted memories, whose abstract, content and data are ciphertext and were not scanned. */
  notScanned: string[];
  /**
   * Vectors of rewritten nodes and of nodes with a vector whose text names a moved URN (DROPPED_COLUMNS), all of each
   * node's, deleted: the target's embedding job builds them again.
   */
  embeddingsDropped: number;
}

/** A plan without a rename: fresh lists each time, so no caller can change another's. */
export const noRename = (): Omit<RenamePlan, 'moved' | 'renamedByMap'> => ({
  rewrites: {},
  approvalsSuperseded: [],
  approvalSnapshotRewritten: [],
  recompileOnTarget: [],
  notScanned: [],
  embeddingsDropped: 0,
});

const MOVED_AGENTS = 'SELECT id FROM pg_temp.keep_moved_agents';
const MOVED_MEMORIES = 'SELECT id FROM pg_temp.keep_moved_memories';
const REWRITTEN = 'SELECT id FROM pg_temp.keep_rewritten_nodes';
/** The nodes embedded again: the rewritten ones, and those with a vector whose text names a moved URN (DROPPED_COLUMNS). */
const REEMBEDDED = 'SELECT id FROM pg_temp.keep_reembedded_nodes';
/** The approval-hashed fields (approvalHash.ts): a rewrite of one of them supersedes an approval. */
const APPROVED_FIELDS = ['name', 'abstract', 'content'];

/**
 * Where a URN goes when the server organization takes it: `<serverOrganization>` plus the part from the first `:` on. A URN
 * with no owner part has nothing to keep, so it refuses (never the last character that `slice(-1)` would give).
 */
export function newUrnOf(urn: string, serverOrganization: string): string {
  const cut = urn.indexOf(':');
  if (cut < 1) throw new KeepRefusal(`${urn}: the URN has no owner part to rename`);
  if (cut === urn.length - 1) throw new KeepRefusal(`${urn}: the URN has nothing after its owner part to rename`);
  return serverOrganization + urn.slice(cut);
}

/** The part of a new URN after its owner: one segment, as a slug. */
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The moved rows, from the keep sets `buildKeepSets` filled, with their new URNs: `<serverOrganization>:<slug>`, or the
 * one `renames` names (#8266). A key that is not a moved row (in any letter case), a key named twice, or a new URN that
 * is not `<serverOrganization>:<slug>` refuses. Whether a new URN is free is judged after, for every moved row alike
 * (`refuseCollisions`).
 */
export async function movedUrns(
  c: Client,
  serverOrganization: string,
  renames: Readonly<Record<string, string>>,
): Promise<Moved[]> {
  const { rows } = await c.query(
    `SELECT 'agent' AS kind, urn, owner_user_id IS NOT NULL AS personal FROM agents WHERE id IN (${MOVED_AGENTS})
     UNION ALL SELECT 'memory', urn, owner_user_id IS NOT NULL FROM memories WHERE id IN (${MOVED_MEMORIES}) ORDER BY 1, 2`,
  );
  // A person's Agent would become the server organization's, readable by its members: nobody has decided that.
  const personal = rows.filter((r) => r.personal).map((r) => `${r.kind} ${r.urn}`);
  if (personal.length)
    throw new KeepRefusal(
      `keepAgents would move what a person owns to the server organization, which nobody has decided: ${personal.join(', ')}`,
    );
  const moved: Moved[] = rows.map((r) => {
    try {
      return { kind: r.kind, old: r.urn, new: newUrnOf(r.urn as string, serverOrganization) };
    } catch (e) {
      throw e instanceof KeepRefusal ? new KeepRefusal(`${r.kind} ${e.message}`) : e;
    }
  });
  // #8302 item 3: the renames map is keyed by the old URN in any letter case, so two moved rows that share one (an Agent and a
  // memory, or case variants) could not both be named: the later would win and the other could never be renamed.
  const byOld = new Map<string, Moved>();
  const shared: string[] = [];
  for (const m of moved) {
    const key = m.old.toLowerCase();
    const earlier = byOld.get(key);
    if (earlier) shared.push(`${earlier.kind} ${earlier.old} and ${m.kind} ${m.old} share one old URN`);
    else byOld.set(key, m);
  }
  if (shared.length) throw new KeepRefusal(`keepAgents moves rows the renames map could not tell apart (a key names an old URN in any letter case, so it cannot pick one); give the rows different URNs before the move or drop one from keepAgents:\n${shared.join('\n')}`);
  const wrong: string[] = [];
  const named = new Set<string>();
  for (const [old, to] of Object.entries(renames)) {
    const m = byOld.get(old.toLowerCase());
    if (!m) wrong.push(`${old} is not an Agent or memory that keepAgents moves`);
    else if (named.has(old.toLowerCase())) wrong.push(`${old} is named twice`);
    else if (!to.startsWith(`${serverOrganization}:`) || !SLUG.test(to.slice(serverOrganization.length + 1)))
      wrong.push(`${old} -> ${to} is not ${serverOrganization}:<slug>`);
    else m.new = to;
    named.add(old.toLowerCase());
  }
  if (wrong.length) throw new KeepRefusal(`renames:\n${wrong.join('\n')}`);
  return moved;
}

/**
 * A mention: an old URN as a whole segment, in any letter case. Not inside a longer name (`x.root:slug`, `root:slug-x`,
 * `root:slug.v2`); after any `<scheme>:<type>:`, a `/` of a URL or a quote it is one. The longest old URN wins. The
 * same source serves PostgreSQL (`~*`) and JavaScript (`gi`), so the scan, the rewrite and the check agree.
 */
export function matcher(moved: Moved[]): { source: string; rewrite: (s: string) => string } {
  const byOld = new Map(moved.map((m) => [m.old.toLowerCase(), m.new]));
  const olds = [...byOld.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const escaped = olds.map((o) => o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const source = `(?<![A-Za-z0-9._-])(${escaped.join('|')})(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9])`;
  const pattern = new RegExp(source, 'gi');
  const to = (m: string) => {
    const found = byOld.get(m.toLowerCase());
    if (found === undefined)
      throw new KeepRefusal(
        `the matcher found ${JSON.stringify(m)}, which is not a renamed URN in any letter case it knows`,
      );
    return found;
  };
  return { source, rewrite: (s) => s.replace(pattern, to) };
}

/**
 * A JSON text with every string and every object key rewritten: a mention is matched in the decoded string, never in
 * its escapes. Only a string token that changes is written again; numbers, spacing and every other token stay as they
 * were, byte for byte, so no number passes through a JavaScript double.
 */
export function rewriteJson(text: string, rewrite: (s: string) => string): string {
  // A loop, not a regular expression: one over a string of some megabytes overflows the stack (security delta F8).
  const out: string[] = [];
  let from = 0;
  for (let i = text.indexOf('"'); i !== -1; i = text.indexOf('"', from)) {
    let end = i + 1;
    while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
    const token = text.slice(i, end + 1);
    const before = JSON.parse(token) as string;
    const after = rewrite(before);
    out.push(text.slice(from, i), after === before ? token : JSON.stringify(after));
    from = end + 1;
  }
  out.push(text.slice(from));
  return out.join('');
}

interface Column {
  table: string;
  column: string;
  type: string;
  array: boolean;
  json: boolean;
  klass: MentionClass;
  length: number | null;
}

/** Every text, character, text-array and JSON column of a table whose rows can stay, with its class. */
export async function scannable(c: Client, cat: Catalog): Promise<Column[]> {
  const { rows } = await c.query(
    `SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS ty, y.typcategory = 'A' AS arr, COALESCE(e.typname, y.typname) AS base,
            CASE WHEN COALESCE(e.typname, y.typname) IN ('varchar', 'bpchar') AND a.atttypmod > 4 THEN a.atttypmod - 4 END AS len,
            EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('p', 'f') AND a.attnum = ANY (k.conkey)) AS in_key
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
       JOIN pg_type y ON y.oid = a.atttypid LEFT JOIN pg_type e ON e.oid = y.typelem AND y.typcategory = 'A'
      WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND COALESCE(e.typname, y.typname) IN ('text', 'varchar', 'bpchar', 'json', 'jsonb')
      ORDER BY 1, a.attnum`,
  );
  const all = new Set(
    (
      await c.query(
        `SELECT c.relname || '.' || a.attname AS n FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace`,
      )
    ).rows.map((r) => r.n as string),
  );
  const named = [
    ...IDENTITY_COLUMNS,
    ...SECRET_COLUMNS,
    ...Object.keys(DROPPED_COLUMNS),
    ...Object.entries(DROPPED_COLUMNS).map(([n, node]) => `${n.slice(0, n.indexOf('.'))}.${node}`),
    ...ENCRYPTED_NODE_TABLES.flatMap((t) => ENCRYPTED_NODE_COLUMNS.map((col) => `${t}.${col}`)),
  ];
  const missing = [...named.filter((n) => !all.has(n)), ...SIGNED_TABLES.filter((t) => !cat.tables.includes(t))];
  if (missing.length) throw new KeepRefusal(`mentions.ts names what the schema does not have: ${missing.join(', ')}`);
  const jsonArrays = rows.filter((r) => r.arr && ['json', 'jsonb'].includes(r.base)).map((r) => `${r.t}.${r.col}`);
  if (jsonArrays.length)
    throw new KeepRefusal(
      `nobody has decided how a mention inside an array of JSON is rewritten: ${jsonArrays.join(', ')}`,
    );
  // A key: a primary or foreign key column, or an id column without a foreign key that the engine follows
  // (references.ts).
  const isKey = (r: { t: string; col: string; in_key: boolean }) =>
    r.in_key || cat.refs.some((x) => x.table === r.t && x.column === r.col);
  return rows
    .filter((r) => cat.tables.includes(r.t) && RULES[r.t] !== 'none')
    .map((r) => ({
      table: r.t,
      column: r.col,
      type: r.ty,
      array: r.arr,
      json: !r.arr && ['json', 'jsonb'].includes(r.base),
      klass: mentionClass(r.t, r.col, isKey(r)),
      length: r.len,
    }));
}

/**
 * The column of the row aliased `a` as text for the match: an array element by element, JSON as its decoded strings and
 * object keys (its text would show `\\n` before a mention as part of a longer name), each on its own line.
 */
const asText = (x: Column, a = 't') => {
  const col = `${a}.${quoteIdent(x.column)}`;
  if (x.array) return `array_to_string(${col}, E'\\n')`;
  if (!x.json) return col;
  const all = `jsonb_path_query(${col}::jsonb, 'strict $.**')`;
  return `(SELECT string_agg(s, E'\\n') FROM (SELECT e #>> '{}' AS s FROM ${all} e WHERE jsonb_typeof(e) = 'string'
    UNION ALL SELECT k FROM ${all} o, jsonb_object_keys(CASE WHEN jsonb_typeof(o) = 'object' THEN o ELSE '{}' END) k) z)`;
};
const ENCRYPTED_MEMORY = (memory: string) =>
  `COALESCE((SELECT m.is_encrypted FROM memories m WHERE m.id = ${memory}), false)`;
/** Rows whose column is ciphertext: never matched, neither by the rewrite nor by the check. */
function readable(x: Column, a = 't'): string {
  if (!ENCRYPTED_NODE_TABLES.includes(x.table) || !ENCRYPTED_NODE_COLUMNS.includes(x.column)) return 'true';
  if (x.table === 'nodes') return `NOT ${ENCRYPTED_MEMORY(`${a}.memory_id`)}`;
  return `NOT ${ENCRYPTED_MEMORY(`${a}.memory_id`)} AND NOT ${ENCRYPTED_MEMORY(`(SELECT n.memory_id FROM nodes n WHERE n.id = ${a}.node_id)`)}`;
}
/** Whether the row aliased `a` holds a mention in `x`: $1 is the pattern. */
const holdsMention = (x: Column, a = 't') => `(${readable(x, a)} AND ${asText(x, a)} ~* $1)`;
/** The rows of `x`, among `rows`, that hold a mention. */
const rowsWithMention = (x: Column, rows: string) =>
  `FROM ${quoteIdent(x.table)} t WHERE ${rows} AND ${holdsMention(x)}`;

/** A JSON value whose object would hold the same key twice after the rewrite. */
function keyCollides(value: unknown, rewrite: (s: string) => string): boolean {
  if (Array.isArray(value)) return value.some((v) => keyCollides(v, rewrite));
  if (value === null || typeof value !== 'object') return false;
  const keys = Object.keys(value);
  return new Set(keys.map(rewrite)).size !== keys.length || Object.values(value).some((v) => keyCollides(v, rewrite));
}

/**
 * Each new URN must be free: of every Agent, memory and App that stays, of every kept alias, and of the other moved
 * rows. The only unique keys a move touches are the URNs (`agents_urn_key`, `memories_urn_key`): no other key names an
 * owner.
 */
async function refuseCollisions(c: Client, cat: Catalog, moved: Moved[]): Promise<void> {
  const out: string[] = [];
  for (const m of moved) {
    const { rows } = await c.query(
      `SELECT 'agent ' || urn AS n FROM agents WHERE lower(urn) = lower($1) AND id IN (SELECT id FROM pg_temp.keep_agents)
       UNION ALL SELECT 'memory ' || urn FROM memories WHERE lower(urn) = lower($1) AND id IN (SELECT id FROM pg_temp.keep_memories)
       UNION ALL SELECT 'App ' || urn FROM apps WHERE lower(urn) = lower($1) AND id IN (SELECT id FROM pg_temp.keep_apps)
       UNION ALL SELECT 'alias ' || t.urn FROM urn_aliases t WHERE lower(t.urn) = lower($1) AND ${keepWhere(cat, 'urn_aliases')} ORDER BY 1`,
      [m.new],
    );
    for (const r of rows) out.push(`${m.kind} ${m.old} would become ${m.new}, which ${r.n} holds`);
  }
  const seen = new Map<string, Moved>();
  for (const m of moved) {
    const other = seen.get(m.new.toLowerCase());
    if (other) out.push(`${other.kind} ${other.old} and ${m.kind} ${m.old} would both become ${m.new}`);
    seen.set(m.new.toLowerCase(), m);
  }
  if (out.length) throw new KeepRefusal(`a new URN is taken:\n${out.join('\n')}`);
}

/** `<memory urn>:<loc>` of nodes, renamed. */
async function nodeUrns(c: Client, rewrite: (s: string) => string, sql: string, params: unknown[]): Promise<string[]> {
  return [...new Set((await c.query(sql, params)).rows.map((r) => rewrite(`${r.mem}:${r.loc}`)))].sort();
}

/**
 * What the rename would do, from the keep sets: refusals first, then the counts and lists of the plan. Fills the keep
 * set
 * `rewritten_nodes` (every kept node with a mention), which the plan hash covers like every other keep set.
 */
export async function planRename(
  c: Client,
  cat: Catalog,
  serverOrganization: string,
  renames: Readonly<Record<string, string>>,
): Promise<RenamePlan> {
  await c.query('CREATE TEMP TABLE IF NOT EXISTS keep_rewritten_nodes (id text PRIMARY KEY)');
  await c.query('TRUNCATE keep_rewritten_nodes');
  await c.query('CREATE TEMP TABLE IF NOT EXISTS keep_reembedded_nodes (id text PRIMARY KEY)');
  await c.query('TRUNCATE keep_reembedded_nodes');
  const moved = await movedUrns(c, serverOrganization, renames);
  const named = new Set(Object.keys(renames).map((k) => k.toLowerCase()));
  const renamedByMap = moved.filter((m) => named.has(m.old.toLowerCase())).map((m) => `${m.kind} ${m.old} -> ${m.new}`);
  if (!moved.length) return { moved, renamedByMap, ...noRename() };
  await refuseCollisions(c, cat, moved);
  const { source, rewrite } = matcher(moved);
  const columns = await scannable(c, cat);
  const rewrites: Record<string, number> = {};
  const refused: string[] = [];
  for (const x of columns) {
    const kept = keepWhere(cat, x.table);
    const n = Number((await c.query(`SELECT count(*) AS n ${rowsWithMention(x, kept)}`, [source])).rows[0].n);
    if (!n) continue;
    const name = `${x.table}.${x.column}`;
    // Never rewritten: the row goes with every vector of its node, counted in embeddingsDropped below.
    if (x.klass === 'dropped') continue;
    // Rebuilt by its trigger from the rewritten source row (mentions.ts, DERIVED_COLUMNS); the check reads it after.
    if (x.klass === 'derived') {
      if (REWRITE_TRIGGERS[DERIVED_COLUMNS[name]] !== 'run')
        refused.push(`${name}: rebuilt by ${DERIVED_COLUMNS[name]}, which the rename does not run (mentions.ts)`);
      continue;
    }
    if (x.klass !== 'rewrite') {
      refused.push(
        `${name} (${x.klass === 'key' ? 'a key' : x.klass === 'signed' ? 'signed or approved by a person' : 'secret or opaque'}): ${n} row(s)`,
      );
      continue;
    }
    rewrites[name] = n;
    const values = (
      await c.query(
        `SELECT t.${quoteIdent(x.column)}${x.array ? '::text[]' : '::text'} AS v ${rowsWithMention(x, kept)}`,
        [source],
      )
    ).rows.map((r) => r.v);
    if (x.json) {
      const clash = values.filter((v) => keyCollides(JSON.parse(v), rewrite)).length;
      if (clash) refused.push(`${name}: ${clash} row(s) would hold one key twice`);
    }
    if (x.length !== null) {
      const long = values.filter((v) =>
        (x.array ? (v as (string | null)[]) : [v]).some((e) => e !== null && [...rewrite(e)].length > x.length!),
      ).length;
      if (long) refused.push(`${name}: ${long} row(s) would no longer fit ${x.type}`);
    }
  }
  refused.push(
    ...(await refuseTriggers(
      c,
      columns.filter((x) => rewrites[`${x.table}.${x.column}`]),
    )),
  );
  // A legacy URN of a moved row that still names its old owner after the rewrite is in a form the matcher cannot map.
  for (const kind of ['agents', 'memories']) {
    const { rows } = await c.query(
      `SELECT urn, legacy_urn FROM ${kind} WHERE id IN (${kind === 'agents' ? MOVED_AGENTS : MOVED_MEMORIES}) AND legacy_urn IS NOT NULL`,
    );
    for (const r of rows) {
      const root = (r.urn as string).slice(0, (r.urn as string).indexOf(':')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // The old owner as a whole name, bounded as the matcher bounds one: not inside a longer domain.
      if (new RegExp(`(?<![A-Za-z0-9._-])${root}(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9])`, 'i').test(rewrite(r.legacy_urn)))
        refused.push(`${kind}.legacy_urn of ${r.urn}: a form the rename cannot map`);
    }
  }
  if (refused.length)
    throw new KeepRefusal(`a renamed URN is named where it cannot be rewritten:\n${refused.join('\n')}`);

  const nodeColumns = columns.filter((x) => x.table === 'nodes' && x.klass === 'rewrite');
  const nodeHit = (cols: Column[], a = 't') => cols.map((x) => holdsMention(x, a)).join(' OR ') || 'false';
  await c.query(
    `INSERT INTO keep_rewritten_nodes SELECT t.id FROM nodes t WHERE ${keepWhere(cat, 'nodes')} AND (${nodeHit(nodeColumns)})`,
    [source],
  );
  await c.query('ANALYZE keep_rewritten_nodes');
  await c.query(`INSERT INTO keep_reembedded_nodes ${REWRITTEN}`);
  for (const x of columns.filter((y) => y.klass === 'dropped'))
    await c.query(
      `INSERT INTO keep_reembedded_nodes SELECT DISTINCT t.${quoteIdent(DROPPED_COLUMNS[`${x.table}.${x.column}`])} FROM ${quoteIdent(x.table)} t
        WHERE ${keepWhere(cat, x.table)} AND ${holdsMention(x)} ON CONFLICT DO NOTHING`,
      [source],
    );
  await c.query('ANALYZE keep_reembedded_nodes');
  const textColumns = nodeColumns.filter((x) => APPROVED_FIELDS.includes(x.column));
  const textHit = nodeHit(textColumns);
  const node = `SELECT m.urn AS mem, t.loc FROM nodes t JOIN memories m ON m.id = t.memory_id WHERE t.id IN (${REWRITTEN}) AND (${textHit})`;
  const approvalsSuperseded = await nodeUrns(
    c,
    rewrite,
    `${node} AND t.approval_hash IS NOT NULL AND t.approved_rev_no >= t.content_rev_seq`,
    [source],
  );
  const recompileOnTarget = await nodeUrns(
    c,
    rewrite,
    `${node} AND EXISTS (SELECT 1 FROM compiled_prompt_revisions r WHERE r.compiled_node_id = t.id)`,
    [source],
  );
  const revisionText = nodeHit(
    columns.filter((x) => x.table === 'node_revisions' && APPROVED_FIELDS.includes(x.column)),
  );
  const approvalSnapshotRewritten = await nodeUrns(
    c,
    rewrite,
    `SELECT m.urn AS mem, n.loc FROM node_revisions t JOIN nodes n ON n.id = t.node_id JOIN memories m ON m.id = n.memory_id
      WHERE ${keepWhere(cat, 'node_revisions')} AND n.approval_hash IS NOT NULL AND t.rev_no = n.approved_rev_no AND (${revisionText})`,
    [source],
  );
  // A coverage row fingerprints its source's text at one revision: the server has no way to make it again here.
  const covered = Number(
    (
      await c.query(
        `SELECT count(*) AS n FROM include_source_coverage t WHERE ${keepWhere(cat, 'include_source_coverage')}
        AND EXISTS (SELECT 1 FROM nodes s WHERE s.memory_id = t.source_memory_id AND s.loc = t.source_loc AND s.id IN (${REWRITTEN}) AND (${nodeHit(textColumns, 's')}))`,
        [source],
      )
    ).rows[0].n,
  );
  if (covered)
    throw new KeepRefusal(
      `include_source_coverage: ${covered} row(s) fingerprint a source whose text the rename changes`,
    );
  const notScanned = (
    await c.query(
      `SELECT m.urn, count(t.id) AS n FROM memories m JOIN nodes t ON t.memory_id = m.id
      WHERE m.is_encrypted AND m.id IN (SELECT id FROM pg_temp.keep_memories) AND ${keepWhere(cat, 'nodes')} GROUP BY 1 ORDER BY 1`,
    )
  ).rows.map((r) => `${rewrite(r.urn)}: ${r.n} kept node(s)`);
  const embeddingsDropped = Number(
    (
      await c.query(
        `SELECT count(*) AS n FROM node_embeddings t WHERE ${keepWhere(cat, 'node_embeddings')} AND t.node_id IN (${REEMBEDDED})`,
      )
    ).rows[0].n,
  );
  return {
    moved,
    renamedByMap,
    rewrites,
    approvalsSuperseded,
    approvalSnapshotRewritten,
    recompileOnTarget,
    notScanned,
    embeddingsDropped,
  };
}

/**
 * The UPDATE triggers a rewrite would fire, each named in `REWRITE_TRIGGERS` or refused: a trigger whose column list
 * names no rewritten column of its table cannot fire.
 */
async function refuseTriggers(c: Client, rewritten: Column[]): Promise<string[]> {
  const tables = [...new Set(rewritten.map((x) => x.table))];
  const named = Object.keys(REWRITE_TRIGGERS);
  const exist = new Set(
    (
      await c.query(
        `SELECT c.relname || '.' || g.tgname AS n FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid WHERE NOT g.tgisinternal AND c.relnamespace = 'public'::regnamespace`,
      )
    ).rows.map((r) => r.n as string),
  );
  const gone = named
    .filter((n) => !exist.has(n))
    .map((n) => `REWRITE_TRIGGERS (mentions.ts) names a trigger the schema does not have: ${n}`);
  const { rows } = await c.query(
    `SELECT c.relname AS t, g.tgname AS name, ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum = ANY (g.tgattr))::text[] AS cols
       FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE NOT g.tgisinternal AND (g.tgtype & 16) = 16 AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1::text[]) ORDER BY 1, 2`,
    [tables],
  );
  return [
    ...gone,
    ...rows
      .filter(
        (r) =>
          !(r.cols as string[]).length ||
          (r.cols as string[]).some((col) => rewritten.some((x) => x.table === r.t && x.column === col)),
      )
      .filter((r) => !REWRITE_TRIGGERS[`${r.t}.${r.name}`])
      .map(
        (r) =>
          `${r.t}: the trigger ${r.name} would fire on the rewrite, and nobody has said what the rename does about it (mentions.ts, REWRITE_TRIGGERS)`,
      ),
  ];
}

/** The triggers the rename switches on for its own updates. */
const RUN_TRIGGERS = Object.entries(REWRITE_TRIGGERS)
  .filter(([, how]) => how === 'run')
  .map(([name]) => name.split('.') as [string, string]);

/** Rows to write per statement. */
const BATCH = 2000;

/**
 * The rename, after the wipe: every row left is kept. User triggers are off. The ones `REWRITE_TRIGGERS` says to run
 * (the byte counts) are on for the rewrite; what the other node triggers would do to a rewritten node is done here, by
 * the database's own functions: a new revision, the content boundary and the signing marker of a text change
 * (signing-invariants.sql), the revision fingerprint, and a fresh embedding obligation.
 */
export async function applyRename(c: Client, cat: Catalog, p: RenamePlan): Promise<void> {
  if (!p.moved.length) return;
  const { source, rewrite } = matcher(p.moved);
  // No `keepWhere` here, unlike the plan's count: the vectors of a re-embedded node all go, kept or not. A row the count did
  // not see makes `dropped` differ from the plan, and the refusal below stops the run (the check fails safe).
  const dropped = (await c.query(`DELETE FROM node_embeddings WHERE node_id IN (${REEMBEDDED})`)).rowCount;
  if (dropped !== p.embeddingsDropped)
    throw new KeepRefusal(`node_embeddings: ${dropped} vector(s) dropped, the plan says ${p.embeddingsDropped}`);
  const done: Record<string, number> = {};
  const nodes = new Set<string>();
  const textChanged = new Set<string>();
  /** Revisions whose content changed: compiled and served hashes over that text are made again. */
  const revisions: { node: string; rev: number; before: string; after: string }[] = [];
  for (const [table, trigger] of RUN_TRIGGERS)
    await c.query(`ALTER TABLE ${quoteIdent(table)} ENABLE TRIGGER ${quoteIdent(trigger)}`);
  for (const x of (await scannable(c, cat)).filter((y) => y.klass === 'rewrite')) {
    const key = `ROW(${cat.primary
      .get(x.table)!
      .map((k) => `t.${quoteIdent(k)}`)
      .join(', ')})::text`;
    const extra =
      x.table === 'nodes'
        ? ', t.id, t.abstract_origin_hash AS origin'
        : x.table === 'node_revisions'
          ? ', t.node_id, t.rev_no, t.abstract_origin_hash AS origin'
          : '';
    const value = x.array ? `t.${quoteIdent(x.column)}::text[]` : `t.${quoteIdent(x.column)}::text`;
    const rows = (await c.query(`SELECT ${key} AS k, ${value} AS v${extra} ${rowsWithMention(x, 'true')}`, [source]))
      .rows;
    if (!rows.length) continue;
    done[`${x.table}.${x.column}`] = rows.length;
    const after = rows.map((r) =>
      x.array
        ? JSON.stringify((r.v as (string | null)[]).map((e) => (e === null ? null : rewrite(e))))
        : x.json
          ? rewriteJson(r.v, rewrite)
          : rewrite(r.v),
    );
    const assign = x.array
      ? `(SELECT array_agg(e ORDER BY n) FROM jsonb_array_elements_text(v.val::jsonb) WITH ORDINALITY AS a(e, n))::${x.type}`
      : `v.val::${x.type}`;
    for (let i = 0; i < rows.length; i += BATCH) {
      await c.query(
        `UPDATE ${quoteIdent(x.table)} t SET ${quoteIdent(x.column)} = ${assign} FROM unnest($1::text[], $2::text[]) AS v(k, val) WHERE ${key} = v.k`,
        [rows.slice(i, i + BATCH).map((r) => r.k), after.slice(i, i + BATCH)],
      );
    }
    if (x.table === 'nodes') for (const r of rows) nodes.add(r.id);
    if (x.table === 'nodes' && APPROVED_FIELDS.includes(x.column)) for (const r of rows) textChanged.add(r.id);
    // The abstract was written for the old content: it still describes the new one, which differs only in the URN.
    if (x.column === 'content' && (x.table === 'nodes' || x.table === 'node_revisions')) {
      const origins = rows.map((r, i) => ({
        k: r.k,
        origin: r.origin === computeContentHash(r.v) ? computeContentHash(after[i]) : r.origin,
      }));
      await c.query(
        `UPDATE ${quoteIdent(x.table)} t SET abstract_origin_hash = v.origin FROM unnest($1::text[], $2::text[]) AS v(k, origin) WHERE ${key} = v.k`,
        [origins.map((o) => o.k), origins.map((o) => o.origin)],
      );
      if (x.table === 'node_revisions')
        rows.forEach((r, i) =>
          revisions.push({ node: r.node_id, rev: r.rev_no, before: r.v ?? '', after: after[i] ?? '' }),
        );
    }
  }
  for (const [table, trigger] of RUN_TRIGGERS)
    await c.query(`ALTER TABLE ${quoteIdent(table)} DISABLE TRIGGER ${quoteIdent(trigger)}`);
  const wrong = [...new Set([...Object.keys(done), ...Object.keys(p.rewrites)])]
    .filter((k) => done[k] !== p.rewrites[k])
    .map((k) => `${k}: ${done[k] ?? 0}, the plan says ${p.rewrites[k] ?? 0}`);
  if (wrong.length) throw new KeepRefusal(`the rename found other rows than the plan:\n${wrong.join('\n')}`);
  const planned = Number((await c.query(`SELECT count(*) AS n FROM pg_temp.keep_rewritten_nodes`)).rows[0].n);
  if (planned !== nodes.size)
    throw new KeepRefusal(`the rename rewrote ${nodes.size} node(s), the plan says ${planned}`);

  // A hash over a text that is still kept follows the text, where it matched it (provenance.ts, sha256Hex). The live
  // revision moves on below without a snapshot, so a hash of the revision that was live stays: its text is not kept.
  for (const r of revisions) {
    const [before, after] = [sha256Hex(r.before), sha256Hex(r.after)];
    await c.query(
      `UPDATE compiled_prompt_revisions SET content_hash = $4 WHERE compiled_node_id = $1 AND compiled_rev_no = $2 AND content_hash = $3`,
      [r.node, r.rev, before, after],
    );
    await c.query(
      `UPDATE served_prompts SET compiled_content_hash = $4 WHERE compiled_node_id = $1 AND served_rev_seq = $2 AND compiled_content_hash = $3`,
      [r.node, r.rev, before, after],
    );
  }

  // As a sanctioned edit leaves the node (post-push.sql, hadron_initialize_node_revision_content_hash): a new revision;
  // the content boundary where the title, abstract or content changed, so an approval reads SUPERSEDED; the fingerprint
  // over the whole new state. No snapshot of the old revision is written: it would hold the old URN.
  const all = [...nodes];
  const text = [...textChanged];
  await c.query(`UPDATE nodes SET rev_seq = rev_seq + 1 WHERE id = ANY ($1::text[])`, [all]);
  await c.query(
    `UPDATE nodes SET content_rev_seq = rev_seq, content_changed_at = hadron_signing_now() WHERE id = ANY ($1::text[])`,
    [text],
  );
  // What the content trigger does on a text change (signing-invariants.sql, hadron_node_content_change). The request's
  // own guard sets the end time and the expiry, so it runs for this one statement.
  await c.query('ALTER TABLE signing_requests ENABLE TRIGGER USER');
  await c.query(`SELECT hadron_end_open_signing_requests($1::text[])`, [text]);
  await c.query('ALTER TABLE signing_requests DISABLE TRIGGER USER');
  await c.query(
    `UPDATE nodes n SET revision_content_hash = hadron_node_revision_state_hash(n) WHERE id = ANY ($1::text[])`,
    [all],
  );
  // resetEmbeddingObligations (services/embedding/obligation.ts) for a memory that indexes (memoryIsVectorIndexed).
  const indexed = `COALESCE((SELECT m.class::text = $3 OR m.vector_index_enabled FROM memories m WHERE m.id = nodes.memory_id), false)
    AND NOT (nodes.node_type = 'chat-message' OR (nodes.node_type = 'record' AND nodes.loc ~ $2))`;
  await c.query(
    `UPDATE nodes SET
      embedding_pending_at = CASE WHEN ${indexed} THEN CURRENT_TIMESTAMP AT TIME ZONE 'UTC' ELSE NULL END,
      embedding_work_token = CASE WHEN ${indexed} THEN gen_random_uuid() ELSE NULL END,
      embedding_failed_at = NULL,
      embedding_error = CASE WHEN ${indexed} AND (SELECT is_encrypted FROM memories WHERE id = nodes.memory_id) THEN $4 ELSE NULL END,
      embedding_attempts = 0, embedding_truncated_chunks = NULL
    WHERE id = ANY ($1::text[]) OR id IN (${REEMBEDDED})`,
    [all, RAW_CHAT_TURN_LOC_PATTERN, SYSTEM_MEMORY_CLASS, FRESH_PLAINTEXT_REQUIRED],
  );
}

/** The check: no row, of any table, names an old URN (encrypted text excepted: it is not readable). */
export async function renameFindings(c: Client, cat: Catalog, olds: string[]): Promise<string[]> {
  if (!olds.length) return [];
  const { source } = matcher(olds.map((old) => ({ kind: 'agent', old, new: old })));
  const out: string[] = [];
  for (const x of await scannable(c, cat)) {
    const n = Number((await c.query(`SELECT count(*) AS n ${rowsWithMention(x, 'true')}`, [source])).rows[0].n);
    if (n) out.push(`${x.table}.${x.column} names a renamed URN: ${n}`);
  }
  return out;
}
