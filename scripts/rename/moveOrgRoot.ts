/**
 * hadron-server#8229 (cor:urn:030:01): move the organization URN root, by pattern. The plan and the apply behind
 * `scripts/rename/move-org-root.ts`; the CLI only parses arguments and prints.
 *
 * **It has no move to make, and refuses to run (amalit-server#9653).** It was written to move `hadronmemory.com` to
 * `us.amalit.ai`; Holger replaced that with a rename with aliases (2026-12-30, amalit-server#9654), and until that rename
 * the root stays `hadronmemory.com` (QASW answer B). Its direction never comes from the parser's read rule
 * (`FORMER_ORG_ROOTS`): that map now reads `us.amalit.ai` as `hadronmemory.com`, and a move built from it would quietly
 * run the other way. The code is kept for #9654 to reuse or remove; the matcher below still follows the read rule, so
 * whoever gives this script a move again gives it its own matcher too.
 *
 * Holger's rulings (register rows, relayed by Petra): full replacement of stored URNs, free text and pointer columns
 * included (QXU); no alias rows and no per-row history (#201912, #201921); signed nodes are rewritten too, so their
 * signatures read EARLIER and their signers re-sign (QXZ no); pins change and their owners re-adopt (QYA yes).
 *
 * The matcher is built from the parser's parts: `rewriteFormerRootsInText` and `inCurrentForm` in
 * `src/shared/lib/urnScheme.ts` share the root, type and qualifier patterns, and agree on a whole URN (that file says
 * where their edges differ, and why).
 *
 * What is written:
 *   1. Identity, in one transaction, first: `organizations.urn` and its principal (the current root minted, the former
 *      released, so it is refused from then on), every stored URN that holds the former root (`memories`, `agents`,
 *      `apps`: `urn` and `legacy_urn`), the `urn_aliases` keys (`urn`, `replaced_by_urn`; no row is added), and the
 *      pointer columns (`entry_node_urn`, `cur_node_urn`, `boot_prompt_urn`).
 *   2. Text, one transaction per page of nodes in one memory: a node's `name`, `abstract`, `content`, `description`,
 *      `tags`, and every string in `properties` and `data`; an edge's `data` and `condition`, each guarded on the values the plan read. A node is written as a
 *      sanctioned revision: `rev_seq` advances and `revision_content_hash` is `'refresh'`, so the trigger recomputes the
 *      state hash and moves `content_rev_seq` when the title, abstract or content changed: an approved node reads
 *      SUPERSEDED (stale, to re-approve), never TAMPERED. No `node_revisions` snapshot is taken (no per-row history).
 *      The signing trigger moves `content_changed_at`, so a signature on a rewritten node reads EARLIER and the node's
 *      open signing requests end `stale`; only the signer can make it current again, by signing anew.
 *
 * Left as written: history (`node_revisions`, logs, automation versions, compiled boot prompts), pin JSON (pins are
 * re-adopted), `assets.storage_key`, e-mail addresses at the former domain, and every node and edge of an encrypted
 * memory: the server holds no key outside a user's session, so its text is ciphertext (every such memory is listed and
 * counted). A row with no former-root token is skipped, so a rerun writes nothing and a stopped run resumes.
 *
 * Two modes, each checked against the database (#8290 item 2): `apply` while the organization still holds a former root,
 * `resume` once it holds the current root (a stopped or partial run, or a node skipped with exit 4). Each takes the
 * `counts` and `digest` of a dry run made in the same state (`ExpectedPlan`), and refuses when either differs: a count
 * catches a different amount of work, the digest a different content (#8290 items 10, 21).
 *
 * Bind parameters are capped (`MAX_BIND`): nodes are read a page at a time per memory, and every id list is sent in
 * chunks (#8290 item 5).
 */
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/index.js';
import { FORMER_ORG_ROOTS, inCurrentForm, mentionsFormerRoot, rewriteFormerRootsInText } from '../../src/shared/lib/urnScheme.js';
import { computeContentHash } from '../../src/modules/core/lib/contentHash.js';
import { mintPrincipal, releasePrincipal } from '../../src/modules/auth/lib/principal/mintPrincipal.js';

export type Db = PrismaClient;

/** The moves this script makes: none since amalit-server#9653 (see the head of this file). Never built from `FORMER_ORG_ROOTS`. */
export const MOVES: ReadonlyArray<{ from: string; to: string }> = [];

/** amalit-server#9653: the script was asked to plan or apply a move, and it has none. */
export class NoMoveError extends Error {}

/** Refuses with {@link NoMoveError} while {@link MOVES} is empty: the plan, the apply and the CLI all ask it first. */
export function refuseWithoutMove(): void {
  if (MOVES.length === 0) {
    throw new NoMoveError(
      'move-org-root has no move to make (amalit-server#9653): the root stays hadronmemory.com until the rename with aliases '
        + 'of amalit-server#9654. Nothing was read or written.',
    );
  }
}

/** Stored URN columns rewritten whole by `inCurrentForm`: identity first, then pointers. */
const URN_COLUMNS: ReadonlyArray<{ table: string; column: string; identity: boolean }> = [
  { table: 'memories', column: 'urn', identity: true },
  { table: 'memories', column: 'legacy_urn', identity: true },
  { table: 'agents', column: 'urn', identity: true },
  { table: 'agents', column: 'legacy_urn', identity: true },
  { table: 'apps', column: 'urn', identity: true },
  { table: 'apps', column: 'legacy_urn', identity: true },
  { table: 'urn_aliases', column: 'urn', identity: true },
  { table: 'urn_aliases', column: 'replaced_by_urn', identity: true },
  { table: 'agent_schedules', column: 'entry_node_urn', identity: false },
  { table: 'agent_webhooks', column: 'entry_node_urn', identity: false },
  { table: 'webfetch_poll_bindings', column: 'entry_node_urn', identity: false },
  // A detached trigger's record (hadron-internal#267, on main since 2026-12-28): a re-attach reads its entry node URN back.
  { table: 'trigger_detachments', column: 'entry_node_urn', identity: false },
  { table: 'app_runs', column: 'entry_node_urn', identity: false },
  { table: 'app_runs', column: 'cur_node_urn', identity: false },
  { table: 'agents', column: 'boot_prompt_urn', identity: false },
  { table: 'app_agents', column: 'boot_prompt_urn', identity: false },
  { table: 'app_agent_customizations', column: 'boot_prompt_urn', identity: false },
  { table: 'workers', column: 'boot_prompt_urn', identity: false },
];

/** A SQL `ILIKE` pattern that finds any former root (the matcher decides what is a token). */
const likeAny = (): Prisma.Sql => Prisma.join([...FORMER_ORG_ROOTS.keys()].map((r) => Prisma.sql`${`%${r}%`}`), ', ');

/**
 * A JSON value as the text of a `jsonb` parameter. The driver reads a stored JSON `null` and an SQL NULL alike, as a JS
 * `null`, so `null` is sent as the JSON `null`; a write keeps an SQL NULL column NULL by checking the column itself
 * (nodes) or the stored text the plan read (edges), never the JS value (BLIND and LOCAL on amalit-server#9448).
 */
const jsonValue = (v: unknown): string => JSON.stringify(v ?? null);

/** Every string in a JSON value rewritten; `rewrites` adds up the URNs rewritten. */
export function rewriteJson(value: unknown, bareSlugs: ReadonlySet<string>): { value: unknown; rewrites: number } {
  if (typeof value === 'string') {
    const r = rewriteFormerRootsInText(value, bareSlugs);
    return { value: r.text, rewrites: r.count };
  }
  if (Array.isArray(value)) {
    let rewrites = 0;
    const out = value.map((v) => {
      const r = rewriteJson(v, bareSlugs);
      rewrites += r.rewrites;
      return r.value;
    });
    return { value: out, rewrites };
  }
  if (value !== null && typeof value === 'object') {
    let rewrites = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = rewriteJson(v, bareSlugs);
      rewrites += r.rewrites;
      out[k] = r.value;
    }
    return { value: out, rewrites };
  }
  return { value, rewrites: 0 };
}

interface NodeRow {
  id: string; memory_id: string; loc: string; node_type: string; rev_seq: number; approved_rev_no: number | null;
  name: string; abstract: string | null; content: string | null; description: string | null; tags: string[] | null;
  properties: unknown; data: unknown; abstract_origin_hash: string | null;
}

export interface NodeRewrite {
  /** `rewrites`: the URNs rewritten in the node, over all its fields. */
  id: string; memoryId: string; loc: string; revSeq: number; approved: boolean; bootPrompt: boolean; rewrites: number;
  set: { name: string; abstract: string | null; content: string | null; description: string | null; tags: string[] | null; properties: unknown; data: unknown; abstractOriginHash: string | null };
  /** Whether the title, abstract or content changes: an approval goes stale and a signature reads EARLIER. */
  hashedFieldsChange: boolean;
  residue: boolean;
}

/**
 * Text with every e-mail address taken out: an address at the former domain is left as written, so it is no residue. A match
 * starts only at the beginning of a run (the lookbehind): unanchored, a long run with no `@` is retried from every position,
 * which is quadratic (#8274 BLIND N1).
 */
export const withoutMailAddresses = (text: string): string =>
  text.replace(/(?<![^\s@<>()"'`,;])[^\s@<>()"'`,;]+@[^\s@<>()"'`,;]+/g, '');

/** One node's rewrite, or null when it holds no token. A fresh abstract fingerprint stays fresh; a stale one stays stale. */
export function rewriteNode(n: NodeRow, bareSlugs: ReadonlySet<string>, bootPromptIds: ReadonlySet<string>): NodeRewrite | null {
  let rewrites = 0;
  const text = (v: string | null) => {
    if (v === null) return null;
    const r = rewriteFormerRootsInText(v, bareSlugs);
    rewrites += r.count;
    return r.text;
  };
  const json = (v: unknown) => {
    const r = rewriteJson(v, bareSlugs);
    rewrites += r.rewrites;
    return r.value;
  };
  const set = {
    name: text(n.name) as string, abstract: text(n.abstract), content: text(n.content), description: text(n.description),
    // `nodes.tags` is nullable (raw SQL can write NULL, #8274 QA F3): NULL holds no URN and is written back as NULL.
    tags: n.tags === null ? null : n.tags.map((t) => text(t) as string), properties: json(n.properties), data: json(n.data),
    abstractOriginHash: n.abstract_origin_hash,
  };
  if (rewrites === 0) return null;
  if (n.abstract_origin_hash !== null && n.abstract_origin_hash === computeContentHash(n.content)) {
    set.abstractOriginHash = computeContentHash(set.content);
  }
  const residue = [set.name, set.abstract, set.content, set.description, ...(set.tags ?? []), JSON.stringify(set.properties ?? null), JSON.stringify(set.data ?? null)]
    .some((v) => v !== null && mentionsFormerRoot(withoutMailAddresses(v)));
  return {
    id: n.id, memoryId: n.memory_id, loc: n.loc, revSeq: n.rev_seq, approved: n.approved_rev_no !== null, bootPrompt: bootPromptIds.has(n.id), rewrites,
    set, hashedFieldsChange: set.name !== n.name || set.abstract !== n.abstract || set.content !== n.content, residue,
  };
}

export interface Plan {
  /**
   * `move`: an organization still holds a former root, so `apply` runs. `resume`: none does, so the identity step has run
   * (or there is nothing to move) and only `resume` runs.
   */
  phase: 'move' | 'resume';
  moves: Array<{ from: string; to: string; organizationId: string | null; principalTaken: boolean }>;
  columns: Array<{ table: string; column: string; changes: Array<{ from: string; to: string; rows: number }> }>;
  nodes: NodeRewrite[];
  /**
   * `before`: the stored text (`::text`) of each column as the plan read it, SQL NULL as `null`; the apply writes an edge
   * only while its columns still hold that text, so a JSON `null` and an SQL NULL stay apart.
   */
  edges: Array<{ id: string; memoryId: string; rewrites: number; data: unknown; condition: unknown; before: { data: string | null; condition: string | null } }>;
  /**
   * Rows whose JSON does not survive being read and written back (a number beyond double precision): set aside, never
   * written, so the move rounds nothing. Each is a hand step (BLIND, LOCAL and SECURITY on amalit-server#9448).
   */
  lossyJson: Array<{ table: 'nodes' | 'edges'; id: string; memoryId: string; loc: string }>;
  /** Encrypted memories, every one: the server holds no key outside a user's session, so none is read or written. */
  skippedEncrypted: Array<{ memoryId: string; urn: string; nodes: number; edges: number }>;
  signed: Array<{ nodeId: string; loc: string; signers: string[]; openRequests: string[] }>;
  /** Pins whose JSON or entry URN names a former root, or whose entry node is rewritten (a v4 pin hashes its text). */
  pins: Array<{ table: string; format: string; appId: string | null; entryNodeUrn: string | null; rows: number }>;
  gitSynced: Array<{ source: string; nodes: number }>;
  /** Stored URN values still written under the pre-rename scheme (`hrn:`): left as written, read forever (#7852). */
  preRenameScheme: Array<{ table: string; column: string; rows: number }>;
  /** Every other text, text[] or JSON column that holds a former root after the move: not rewritten, listed so it is a choice. */
  residueColumns: Array<{ table: string; column: string; rows: number }>;
  collisions: string[];
}

/** The most bind parameters one statement sends: nodes are paged and id lists chunked to it. */
export const MAX_BIND = 1000;

/** What the apply must find again: the dry run's `counts` and `digest` (its report holds both). */
export interface ExpectedPlan {
  counts: Record<string, number>;
  digest: string;
}

/** The counts the apply must find again: any difference refuses the apply. */
export function countsOf(plan: Plan): Record<string, number> {
  const counts: Record<string, number> = {
    orgs: plan.moves.filter((m) => m.organizationId !== null).length,
    nodes: plan.nodes.length,
    nodeRewrites: plan.nodes.reduce((a, n) => a + n.rewrites, 0),
    edges: plan.edges.length,
    signedNodes: plan.signed.length,
    skippedEncryptedNodes: plan.skippedEncrypted.reduce((a, s) => a + s.nodes, 0),
    lossyJson: plan.lossyJson.length,
  };
  for (const c of plan.columns) counts[`${c.table}.${c.column}`] = c.changes.reduce((a, ch) => a + ch.rows, 0);
  return counts;
}

const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * A digest of everything the apply would write: each URN change, and each node and edge with the revision it was read
 * at and the hash of what it becomes. Equal counts with different content give a different digest (#8290 item 21).
 */
export function digestOf(plan: Plan): string {
  const writeSet = {
    phase: plan.phase,
    moves: plan.moves.map((m) => [m.from, m.to, m.organizationId]),
    columns: plan.columns.map((c) => [c.table, c.column, [...c.changes].sort((a, b) => a.from.localeCompare(b.from)).map((ch) => [ch.from, ch.to, ch.rows])]),
    nodes: [...plan.nodes].sort((a, b) => a.id.localeCompare(b.id)).map((n) => [n.id, n.revSeq, sha256(n.set)]),
    edges: [...plan.edges].sort((a, b) => a.id.localeCompare(b.id)).map((e) => [e.id, sha256([e.before, e.data, e.condition])]),
    lossyJson: plan.lossyJson.map((r) => [r.table, r.id]).sort(),
  };
  return sha256(writeSet).slice(0, 16);
}

/** The `--expect` file: the dry run's report, or `{ counts, digest }`. Anything else is refused. */
export function readExpected(text: string): ExpectedPlan {
  const parsed = JSON.parse(text) as { counts?: unknown; digest?: unknown } | null;
  const counts = parsed?.counts;
  if (typeof parsed?.digest !== 'string' || counts === null || typeof counts !== 'object' || Array.isArray(counts)
    || !Object.values(counts).every((v) => typeof v === 'number')) {
    throw new Error('the --expect file must be the dry run\'s report, or an object with `counts` (named numbers) and `digest` (a string)');
  }
  return { counts: counts as Record<string, number>, digest: parsed!.digest as string };
}

/** The `--expect` input for a plan: what a dry run prints, and what the apply compares. */
export const expectedOf = (plan: Plan): ExpectedPlan => ({ counts: countsOf(plan), digest: digestOf(plan) });

/** `items` in slices of at most `size`. */
export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The node and edge columns the rewrite itself covers, and the stored URN columns: not residue. */
const REWRITTEN_COLUMNS = new Set([
  ...URN_COLUMNS.map((c) => `${c.table}.${c.column}`),
  'organizations.urn',
  // The released principal keeps its name forever: that is the reservation, not residue.
  'principals.name',
  ...['name', 'abstract', 'content', 'description', 'tags', 'properties', 'data'].map((c) => `nodes.${c}`),
  'edges.data',
  'edges.condition',
]);

/**
 * Read-only: everything the apply would write, and every collision. Writes nothing. `pageSize` caps the bind parameters
 * of one statement (`MAX_BIND`; a test lowers it). `residue` adds the whole-schema sweep (one scan per text column), which
 * only the dry run's report needs: the apply leaves it out, so its plan stays as cheap as the write set.
 */
export async function planMove(db: Db, { pageSize = MAX_BIND, residue = false }: { pageSize?: number; residue?: boolean } = {}): Promise<Plan> {
  refuseWithoutMove();
  const plan: Plan = {
    phase: 'resume', moves: [], columns: [], nodes: [], edges: [], skippedEncrypted: [], signed: [], pins: [], gitSynced: [],
    preRenameScheme: [], residueColumns: [], collisions: [], lossyJson: [],
  };

  for (const { from, to } of MOVES) {
    const [org] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE urn = ${from}`;
    const [principal] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM principals WHERE name = ${to}`;
    const [live] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE urn = ${to}`;
    plan.moves.push({ from, to, organizationId: org?.id ?? null, principalTaken: principal !== undefined });
    if (org) plan.phase = 'move';
    if (org && principal) plan.collisions.push(`principal ${to} already exists`);
    if (org && live) plan.collisions.push(`organization ${to} already exists`);
  }

  for (const { table, column, identity } of URN_COLUMNS) {
    const rows = await db.$queryRawUnsafe<{ value: string; rows: bigint }[]>(
      `SELECT "${column}" AS value, count(*) AS rows FROM "${table}" WHERE "${column}" ILIKE ANY ($1::text[]) GROUP BY 1`,
      [...FORMER_ORG_ROOTS.keys()].map((r) => `%${r}%`),
    );
    const changes = rows.map((r) => ({ from: r.value, to: inCurrentForm(r.value), rows: Number(r.rows) })).filter((c) => c.to !== c.from);
    plan.columns.push({ table, column, changes });
    const [pre] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}" WHERE "${column}" ILIKE 'hrn:%'`);
    if (Number(pre?.n ?? 0) > 0) plan.preRenameScheme.push({ table, column, rows: Number(pre!.n) });
    // Collisions on an identity column: two stored values that become one, and a new value some row already holds.
    if (!identity || table === 'urn_aliases') continue;
    const seen = new Map<string, string>();
    for (const c of changes) {
      const twin = seen.get(c.to);
      if (twin !== undefined) plan.collisions.push(`${table}.${column}: ${twin} and ${c.from} both become ${c.to}`);
      seen.set(c.to, c.from);
      const [hit] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}" WHERE "${column}" = $1`, c.to);
      if (Number(hit?.n ?? 0) > 0) plan.collisions.push(`${table}.${column}: ${c.to} is already held`);
    }
  }
  // Aliases: the key is (urn, entity_type, entity_id). Two rows that become one key, among themselves (#8290 item 6) or
  // with a row already there, and a rewritten key equal to a live URN.
  const aliasRows = await db.$queryRaw<{ id: string; urn: string; entity_type: string; entity_id: string }[]>`
    SELECT id, urn, entity_type::text, entity_id FROM urn_aliases WHERE urn ILIKE ANY (ARRAY[${likeAny()}])`;
  const aliasKeys = new Map<string, string>();
  for (const a of aliasRows) {
    const next = inCurrentForm(a.urn);
    if (next === a.urn) continue;
    const key = JSON.stringify([next, a.entity_type, a.entity_id]);
    const twin = aliasKeys.get(key);
    if (twin !== undefined) plan.collisions.push(`urn_aliases: ${twin} and ${a.urn} both become ${next} (${a.entity_type} ${a.entity_id})`);
    aliasKeys.set(key, a.urn);
    const [dup] = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM urn_aliases WHERE urn = ${next} AND entity_type::text = ${a.entity_type} AND entity_id = ${a.entity_id} AND id <> ${a.id}`;
    if (dup) plan.collisions.push(`urn_aliases: ${a.urn} becomes the existing key ${next} (${a.entity_type} ${a.entity_id})`);
    const table = ({ MEMORY: 'memories', AGENT: 'agents', APP: 'apps', ORGANIZATION: 'organizations' } as Record<string, string>)[a.entity_type];
    if (table) {
      const [live] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}" WHERE urn = $1`, next);
      if (Number(live?.n ?? 0) > 0) plan.collisions.push(`urn_aliases: ${a.urn} becomes ${next}, a live ${a.entity_type} URN`);
    }
  }

  // The bare `<root>:<slug>` form is rewritten in text only for the organization's own memories. They are read under
  // either root: the identity step commits first, so a resumed or repeated run finds them under the current root only
  // (#8274 BLIND F1, Axel). The current root is reserved to the move, so only the moved organization holds it.
  const bareSlugs = new Set<string>();
  for (const { from, to } of MOVES) {
    for (const root of [from, to]) {
      const mems = await db.$queryRaw<{ urn: string }[]>`SELECT urn FROM memories WHERE urn LIKE ${`${root}:%`}`;
      for (const m of mems) bareSlugs.add(m.urn.slice(root.length).replace(/^:+/, '').split(':')[0]!);
    }
  }

  const bootPromptIds = await bootPromptNodeIds(db);
  const encrypted = await db.$queryRaw<{ id: string; urn: string; nodes: bigint; edges: bigint }[]>`
    SELECT m.id, m.urn, (SELECT count(*) FROM nodes n WHERE n.memory_id = m.id) AS nodes,
      (SELECT count(*) FROM edges e WHERE e.memory_id = m.id) AS edges
    FROM memories m WHERE m.is_encrypted ORDER BY m.urn`;
  plan.skippedEncrypted = encrypted.map((e) => ({ memoryId: e.id, urn: e.urn, nodes: Number(e.nodes), edges: Number(e.edges) }));

  // Nodes, a memory at a time and a page at a time (#8290 item 5).
  const nodeMatch = Prisma.sql`(n.name ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.abstract, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR coalesce(n.content, '') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.description, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR array_to_string(n.tags, ' ') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.properties::text, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR coalesce(n.data::text, '') ILIKE ANY (ARRAY[${likeAny()}]))`;
  const nodeMemories = await db.$queryRaw<{ memory_id: string }[]>`
    SELECT DISTINCT n.memory_id FROM nodes n JOIN memories m ON m.id = n.memory_id WHERE NOT m.is_encrypted AND ${nodeMatch}
    ORDER BY n.memory_id`;
  const rewritten: NodeRewrite[] = [];
  const readJson = new Map<string, { properties: unknown; data: unknown }>();
  for (const { memory_id: memoryId } of nodeMemories) {
    let after = '';
    for (;;) {
      const page = await db.$queryRaw<NodeRow[]>`
        SELECT n.id, n.memory_id, n.loc, n.node_type, n.rev_seq, n.approved_rev_no, n.name, n.abstract, n.content, n.description,
          n.tags, n.properties, n.data, n.abstract_origin_hash
        FROM nodes n WHERE n.memory_id = ${memoryId} AND n.id > ${after} AND ${nodeMatch}
        ORDER BY n.id LIMIT ${pageSize}`;
      for (const n of page) {
        const r = rewriteNode(n, bareSlugs, bootPromptIds);
        if (r === null) continue;
        rewritten.push(r);
        readJson.set(n.id, { properties: n.properties, data: n.data });
      }
      if (page.length < pageSize) break;
      after = page[page.length - 1]!.id;
    }
  }
  // A node whose JSON, as read, is no longer equal to what is stored would be written back changed: set it aside.
  const lossyNodes = new Set<string>();
  for (const page of chunked(rewritten, pageSize)) {
    const ids = page.map((n) => n.id);
    const props = page.map((n) => jsonValue(readJson.get(n.id)!.properties));
    const datas = page.map((n) => jsonValue(readJson.get(n.id)!.data));
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT n.id FROM nodes n JOIN unnest(${ids}::text[], ${props}::text[], ${datas}::text[]) AS r(id, properties, data) ON r.id = n.id
      WHERE coalesce(n.properties, 'null'::jsonb) <> r.properties::jsonb OR coalesce(n.data, 'null'::jsonb) <> r.data::jsonb`;
    for (const row of rows) lossyNodes.add(row.id);
  }
  for (const n of rewritten) if (lossyNodes.has(n.id)) plan.lossyJson.push({ table: 'nodes', id: n.id, memoryId: n.memoryId, loc: n.loc });
  // Boot prompt nodes first: Holger re-approves them first.
  plan.nodes = rewritten.filter((n) => !lossyNodes.has(n.id)).sort((a, b) => Number(b.bootPrompt) - Number(a.bootPrompt));

  const edges = await db.$queryRaw<{ id: string; memory_id: string; loc: string; data: unknown; condition: unknown; data_text: string | null; condition_text: string | null }[]>`
    SELECT e.id, e.memory_id, e.loc, e.data, e.condition, e.data::text AS data_text, e.condition::text AS condition_text
    FROM edges e JOIN memories m ON m.id = e.memory_id
    WHERE NOT m.is_encrypted AND (coalesce(e.data::text, '') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(e.condition::text, '') ILIKE ANY (ARRAY[${likeAny()}]))
    ORDER BY e.id`;
  const edgeRows = new Map(edges.map((e) => [e.id, e]));
  const rewrittenEdges: Plan['edges'] = [];
  for (const e of edges) {
    const d = rewriteJson(e.data, bareSlugs);
    const c = rewriteJson(e.condition, bareSlugs);
    if (d.rewrites + c.rewrites > 0) {
      rewrittenEdges.push({ id: e.id, memoryId: e.memory_id, rewrites: d.rewrites + c.rewrites, data: d.value, condition: c.value, before: { data: e.data_text, condition: e.condition_text } });
    }
  }
  const lossyEdges = new Set<string>();
  for (const page of chunked(rewrittenEdges, pageSize)) {
    const ids = page.map((e) => e.id);
    const datas = page.map((e) => jsonValue(edgeRows.get(e.id)!.data));
    const conditions = page.map((e) => jsonValue(edgeRows.get(e.id)!.condition));
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM edges e JOIN unnest(${ids}::text[], ${datas}::text[], ${conditions}::text[]) AS r(id, data, condition) ON r.id = e.id
      WHERE coalesce(e.data, 'null'::jsonb) <> r.data::jsonb OR coalesce(e.condition, 'null'::jsonb) <> r.condition::jsonb`;
    for (const row of rows) lossyEdges.add(row.id);
  }
  for (const e of rewrittenEdges) {
    if (lossyEdges.has(e.id)) plan.lossyJson.push({ table: 'edges', id: e.id, memoryId: e.memoryId, loc: edgeRows.get(e.id)!.loc });
    else plan.edges.push(e);
  }

  const changing = plan.nodes.filter((n) => n.hashedFieldsChange).map((n) => n.id);
  for (const ids of chunked(changing, pageSize)) {
    const sigs = await db.$queryRaw<{ node_id: string; loc: string; signers: string[]; open: string[] }[]>`
      SELECT n.id AS node_id, n.loc,
        coalesce((SELECT array_agg(DISTINCT s.signer_id) FROM node_signatures s WHERE s.node_id = n.id), '{}') AS signers,
        coalesce((SELECT array_agg(r.id) FROM signing_requests r WHERE r.node_id = n.id AND r.state = 'open'), '{}') AS open
      FROM nodes n WHERE n.id IN (${Prisma.join(ids)})
        AND (EXISTS (SELECT 1 FROM node_signatures s WHERE s.node_id = n.id) OR EXISTS (SELECT 1 FROM signing_requests r WHERE r.node_id = n.id AND r.state = 'open'))`;
    plan.signed.push(...sigs.map((s) => ({ nodeId: s.node_id, loc: s.loc, signers: s.signers, openRequests: s.open })));
  }

  // Pins (#8290 item 7): a pin names a former root in its JSON or entry URN, or its entry node is rewritten (a v4 pin
  // hashes the node's text, so it changes even when its own JSON does not). `webfetch_poll_bindings` holds no pin: its
  // entry URN is a URN column above.
  const roots = [...FORMER_ORG_ROOTS.keys()].map((r) => `%${r}%`);
  const rewrittenIds = plan.nodes.map((n) => n.id);
  const pinRows = new Map<string, { table: string; format: string; appId: string | null; entryNodeUrn: string | null; rows: number }>();
  const addPins = (table: string, rows: Array<{ id: string; format: string; app_id: string | null; entry: string | null }>, seen: Set<string>) => {
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const key = JSON.stringify([table, r.format, r.app_id, r.entry]);
      const row = pinRows.get(key) ?? { table, format: r.format, appId: r.app_id, entryNodeUrn: r.entry, rows: 0 };
      row.rows += 1;
      pinRows.set(key, row);
    }
  };
  for (const table of ['agent_schedules', 'agent_webhooks', 'app_runs']) {
    const seen = new Set<string>();
    const select = `SELECT id, coalesce(automation_pin->>'format', '?') AS format, app_id, entry_node_urn AS entry FROM "${table}" WHERE automation_pin IS NOT NULL`;
    addPins(table, await db.$queryRawUnsafe(`${select} AND (entry_node_urn ILIKE ANY ($1::text[]) OR automation_pin::text ILIKE ANY ($1::text[]))`, roots), seen);
    for (const ids of chunked(rewrittenIds, pageSize)) addPins(table, await db.$queryRawUnsafe(`${select} AND entry_node_id = ANY ($1::text[])`, ids), seen);
  }
  {
    const seen = new Set<string>();
    const select = `SELECT p.run_id AS id, coalesce(p.pin->>'format', '?') AS format, r.app_id, r.entry_node_urn AS entry
      FROM manual_automation_pins p JOIN app_runs r ON r.id = p.run_id`;
    addPins('manual_automation_pins', await db.$queryRawUnsafe(`${select} WHERE r.entry_node_urn ILIKE ANY ($1::text[]) OR p.pin::text ILIKE ANY ($1::text[])`, roots), seen);
    for (const ids of chunked(rewrittenIds, pageSize)) addPins('manual_automation_pins', await db.$queryRawUnsafe(`${select} WHERE r.entry_node_id = ANY ($1::text[])`, ids), seen);
  }
  plan.pins = [...pinRows.values()];

  // Git-synced memories: their source repositories must take the same pattern, or the next sync writes the old text back.
  const memoryIds = [...new Set(plan.nodes.map((n) => n.memoryId))];
  const bySource = new Map<string, number>();
  for (const ids of chunked(memoryIds, pageSize)) {
    const sources = await db.$queryRaw<{ id: string; source: string }[]>`
      SELECT id, source FROM memories WHERE source IS NOT NULL AND id IN (${Prisma.join(ids)})`;
    for (const m of sources) bySource.set(m.source, (bySource.get(m.source) ?? 0) + plan.nodes.filter((n) => n.memoryId === m.id).length);
  }
  plan.gitSynced = [...bySource].map(([source, nodes]) => ({ source, nodes }));

  // Residue (#8290 item 13): every other text, text[] or JSON column of the schema that holds a former root. Read-only,
  // one scan per column; history and logs are among them, left as written by design, so the operator sees each.
  if (!residue) return plan;
  const textColumns = await db.$queryRaw<{ table: string; column: string; type: string }[]>`
    SELECT c.table_name AS table, c.column_name AS column, c.data_type AS type FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
    WHERE c.table_schema = current_schema() AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb') OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))
    ORDER BY 1, 2`;
  for (const { table, column, type } of textColumns) {
    if (REWRITTEN_COLUMNS.has(`${table}.${column}`)) continue;
    const asText = type === 'ARRAY' ? `array_to_string("${column}", ' ')` : `"${column}"::text`;
    const [hit] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}" WHERE ${asText} ILIKE ANY ($1::text[])`, roots);
    if (Number(hit?.n ?? 0) > 0) plan.residueColumns.push({ table, column, rows: Number(hit!.n) });
  }
  return plan;
}

/** Nodes a boot prompt names, by the id each pointer pairs with its URN (Agents, App Agents, customizations, workers). */
async function bootPromptNodeIds(db: Db): Promise<Set<string>> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT boot_prompt_node_id AS id FROM agents WHERE boot_prompt_node_id IS NOT NULL
    UNION SELECT boot_prompt_node_id FROM app_agents WHERE boot_prompt_node_id IS NOT NULL
    UNION SELECT boot_prompt_node_id FROM app_agent_customizations WHERE boot_prompt_node_id IS NOT NULL
    UNION SELECT boot_prompt_node_id FROM workers WHERE boot_prompt_node_id IS NOT NULL`;
  return new Set(rows.map((r) => r.id));
}

export class ExpectMismatchError extends Error {}
export class CollisionError extends Error {}
/** The mode does not fit the database: `apply` once the move has run, or `resume` before it has. */
export class ModeMismatchError extends Error {}

export type ApplyMode = 'apply' | 'resume';

export interface ApplyResult {
  plan: Plan;
  nodesWritten: number;
  nodesSkipped: number;
  edgesWritten: number;
  edgesSkipped: number;
}

/**
 * What an operator must do with a row in `lossyJson` (amalit-server#9535 N3; `cor:dmo:060:04`). Printed by the dry run,
 * `--apply` and `--resume` alike, beside the full list.
 */
export const LOSSY_JSON_NOTE = 'A node or edge in lossyJson holds JSON that would change if read and written back (a number beyond double precision). '
  + 'The move left the WHOLE ROW as written, every column, not only that number: rewrite its former-root URNs by hand. '
  + 'For a node, write it as the move writes a node: advance rev_seq and set revision_content_hash = \'refresh\' in the same UPDATE; '
  + 'otherwise an approved node whose title, abstract or content changed reads TAMPERED instead of SUPERSEDED. '
  + 'Never write the JSON back through a tool that parses it into floating-point numbers (it rounds the number): edit it as jsonb in SQL.';

/** A signed node's signatures after the move (gate condition 2 of #8229). */
export const SIGNED_NOTE = 'A signature on a rewritten node reads EARLIER and its open signing requests end stale. Only the signer can make it current again, by signing anew.';

/**
 * The report `--apply` and `--resume` print: the counts applied, what was written and skipped, and the full `lossyJson`
 * list (table, id, memory, loc) with its note, as the dry run prints it (amalit-server#9535 N3). The list goes to the
 * operator only: on production it names real memories and locs.
 */
export function applyReport(mode: ApplyMode, done: ApplyResult): ApplyReport {
  const { plan, ...written } = done;
  return { mode, applied: countsOf(plan), ...written, lossyJson: plan.lossyJson, lossyJsonNote: LOSSY_JSON_NOTE, note: SIGNED_NOTE };
}

/** What `--apply` and `--resume` print (#9610: named, so a change to it is a change to this type). */
export interface ApplyReport extends Omit<ApplyResult, 'plan'> {
  mode: ApplyMode;
  applied: ReturnType<typeof countsOf>;
  lossyJson: Plan['lossyJson'];
  lossyJsonNote: string;
  note: string;
}

/**
 * The exit code of a finished `--apply` or `--resume`: 4 when nodes or edges were skipped (written meanwhile), else 0.
 * The `lossyJson` rows never change it: they are left out by design and listed for the hand step (#9535 N3, #9610).
 */
export function applyExitCode(done: Pick<ApplyResult, 'nodesSkipped' | 'edgesSkipped'>): 0 | 4 {
  return done.nodesSkipped + done.edgesSkipped > 0 ? 4 : 0;
}

/**
 * Apply the move (`mode: 'apply'`) or finish a stopped one (`mode: 'resume'`). Refuses when the mode does not fit the
 * database, when the live counts or digest differ from `expected` (a dry run's), or when any collision exists. Identity
 * moves in one transaction first; then one transaction per page of nodes in a memory, each node guarded on the
 * `rev_seq` the plan read, and each edge on the `data` and `condition` it read (#8290 item 12): a row written meanwhile
 * is skipped and counted, and a resume picks it up. `interrupt` is for tests: it is awaited after each step and may
 * write, as another writer would, or throw, as a stopped run would.
 */
export async function applyMove(
  db: Db,
  expected: ExpectedPlan,
  { mode, actor = 'move-org-root', pageSize = MAX_BIND, interrupt }: { mode: ApplyMode; actor?: string; pageSize?: number; interrupt?: (step: string) => void | Promise<void> },
): Promise<ApplyResult> {
  refuseWithoutMove();
  const plan = await planMove(db, { pageSize });
  if (mode === 'apply' && plan.phase !== 'move') throw new ModeMismatchError('no organization holds a former root: the move has run; take a fresh dry run and --resume');
  if (mode === 'resume' && plan.phase !== 'resume') throw new ModeMismatchError('an organization still holds a former root: the move has not run; --apply');
  if (plan.collisions.length > 0) throw new CollisionError(`collisions: ${plan.collisions.join('; ')}`);
  const counts = countsOf(plan);
  if (JSON.stringify(Object.entries(counts).sort()) !== JSON.stringify(Object.entries(expected.counts).sort())) {
    throw new ExpectMismatchError(`live counts differ from --expect: ${JSON.stringify(counts)}`);
  }
  const digest = digestOf(plan);
  if (digest !== expected.digest) throw new ExpectMismatchError(`live digest ${digest} differs from --expect ${expected.digest}: the content changed`);

  await db.$transaction(async (tx) => {
    for (const move of plan.moves) {
      if (move.organizationId === null) continue;
      const [locked] = await tx.$queryRaw<{ principal_id: string | null }[]>`
        SELECT principal_id FROM organizations WHERE id = ${move.organizationId} FOR UPDATE`;
      const principal = await mintPrincipal(tx as never, { kind: 'org', name: move.to, forRootMove: true });
      if (locked?.principal_id) await releasePrincipal(tx as never, locked.principal_id);
      await tx.$executeRaw`UPDATE organizations SET urn = ${move.to}, principal_id = ${principal.id}, updated_by = ${actor}, updated_at = now() WHERE id = ${move.organizationId}`;
    }
    for (const c of plan.columns) {
      for (const ch of c.changes) {
        await tx.$executeRawUnsafe(`UPDATE "${c.table}" SET "${c.column}" = $1 WHERE "${c.column}" = $2`, ch.to, ch.from);
      }
    }
  }, { timeout: 600_000 });
  await interrupt?.('identity');

  const result: ApplyResult = { plan, nodesWritten: 0, nodesSkipped: 0, edgesWritten: 0, edgesSkipped: 0 };
  const byMemory = new Map<string, NodeRewrite[]>();
  for (const n of plan.nodes) byMemory.set(n.memoryId, [...(byMemory.get(n.memoryId) ?? []), n]);
  for (const nodes of byMemory.values()) {
    for (const page of chunked(nodes, pageSize)) {
      await db.$transaction(async (tx) => {
        for (const n of page) {
          const s = n.set;
          const written = await tx.$executeRaw`
            UPDATE nodes SET name = ${s.name}, abstract = ${s.abstract}, content = ${s.content}, description = ${s.description},
              tags = ${s.tags}, properties = CASE WHEN properties IS NULL THEN NULL ELSE ${jsonValue(s.properties)}::jsonb END,
              data = CASE WHEN data IS NULL THEN NULL ELSE ${jsonValue(s.data)}::jsonb END, abstract_origin_hash = ${s.abstractOriginHash},
              rev_seq = rev_seq + 1, revision_content_hash = 'refresh', updated_at = now()
            WHERE id = ${n.id} AND rev_seq = ${n.revSeq}`;
          if (written === 1) result.nodesWritten += 1;
          else result.nodesSkipped += 1;
        }
      }, { timeout: 600_000 });
      await interrupt?.('nodes');
    }
  }
  for (const e of plan.edges) {
    const written = await db.$executeRaw`
      UPDATE edges SET data = ${e.before.data === null ? null : jsonValue(e.data)}::jsonb,
        condition = ${e.before.condition === null ? null : jsonValue(e.condition)}::jsonb
      WHERE id = ${e.id} AND data::text IS NOT DISTINCT FROM ${e.before.data} AND condition::text IS NOT DISTINCT FROM ${e.before.condition}`;
    if (written === 1) result.edgesWritten += 1;
    else result.edgesSkipped += 1;
  }
  return result;
}
