/**
 * hadron-server#8229 (cor:urn:030:01): move the organization URN root `hadronmemory.com` to `us.amalit.ai`, by pattern.
 * The plan and the apply behind `scripts/rename/move-org-root.ts`; the CLI only parses arguments and prints.
 *
 * Holger's rulings (register rows, relayed by Petra): full replacement of stored URNs, free text and pointer columns
 * included (QXU); no alias rows and no per-row history (#201912, #201921); signed nodes are rewritten too, so their
 * signatures read EARLIER and their signers re-sign (QXZ no); pins change and their owners re-adopt (QYA yes).
 *
 * The matcher is the parser's: `rewriteFormerRootsInText` and `inCurrentForm` in `src/shared/lib/urnScheme.ts`, so what
 * the rewrite changes and what the parser reads cannot disagree.
 *
 * What is written:
 *   1. Identity, in one transaction, first: `organizations.urn` and its principal (the current root minted, the former
 *      released, so it is refused from then on), every stored URN that holds the former root (`memories`, `agents`,
 *      `apps`: `urn` and `legacy_urn`), the `urn_aliases` keys (`urn`, `replaced_by_urn`; no row is added), and the
 *      pointer columns (`entry_node_urn`, `cur_node_urn`, `boot_prompt_urn`).
 *   2. Text, one transaction per batch of nodes in one memory: a node's `name`, `abstract`, `content`, `description`,
 *      `tags`, and every string in `properties` and `data`; an edge's `data` and `condition`. A node is written as a
 *      sanctioned revision: `rev_seq` advances and `revision_content_hash` is `'refresh'`, so the trigger recomputes the
 *      state hash and moves `content_rev_seq` when the title, abstract or content changed: an approved node reads
 *      SUPERSEDED (stale, to re-approve), never TAMPERED. No `node_revisions` snapshot is taken (no per-row history).
 *      The signing trigger moves `content_changed_at`, so a signature on a rewritten node reads EARLIER and the node's
 *      open signing requests end `stale`; only the signer can make it current again, by signing anew.
 *
 * Left as written: history (`node_revisions`, logs, automation versions, compiled boot prompts), pin JSON (pins are
 * re-adopted), `assets.storage_key`, and every node of an encrypted memory (its text is ciphertext; skipped and counted).
 * A row with no former-root token is skipped, so a rerun writes nothing and a stopped run resumes.
 */
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/index.js';
import { FORMER_ORG_ROOTS, inCurrentForm, mentionsFormerRoot, rewriteFormerRootsInText } from '../../src/shared/lib/urnScheme.js';
import { computeContentHash } from '../../src/modules/core/lib/contentHash.js';
import { mintPrincipal, releasePrincipal } from '../../src/modules/auth/lib/principal/mintPrincipal.js';

export type Db = PrismaClient;

/** The one move this script makes: each former root to its current root. */
export const MOVES: ReadonlyArray<{ from: string; to: string }> = [...FORMER_ORG_ROOTS].map(([from, to]) => ({ from, to }));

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
  { table: 'app_runs', column: 'entry_node_urn', identity: false },
  { table: 'app_runs', column: 'cur_node_urn', identity: false },
  { table: 'agents', column: 'boot_prompt_urn', identity: false },
  { table: 'app_agents', column: 'boot_prompt_urn', identity: false },
  { table: 'app_agent_customizations', column: 'boot_prompt_urn', identity: false },
  { table: 'workers', column: 'boot_prompt_urn', identity: false },
];

/** A SQL `ILIKE` pattern that finds any former root (the matcher decides what is a token). */
const likeAny = () => Prisma.join([...FORMER_ORG_ROOTS.keys()].map((r) => Prisma.sql`${`%${r}%`}`), ', ');

/** Every string in a JSON value rewritten; `count` adds up the tokens. */
export function rewriteJson(value: unknown, bare: ReadonlySet<string>): { value: unknown; count: number } {
  if (typeof value === 'string') {
    const r = rewriteFormerRootsInText(value, bare);
    return { value: r.text, count: r.count };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const out = value.map((v) => {
      const r = rewriteJson(v, bare);
      count += r.count;
      return r.value;
    });
    return { value: out, count };
  }
  if (value !== null && typeof value === 'object') {
    let count = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const r = rewriteJson(v, bare);
      count += r.count;
      out[k] = r.value;
    }
    return { value: out, count };
  }
  return { value, count: 0 };
}

interface NodeRow {
  id: string; memory_id: string; loc: string; node_type: string; rev_seq: number; approved_rev_no: number | null;
  name: string; abstract: string | null; content: string | null; description: string | null; tags: string[];
  properties: unknown; data: unknown; abstract_origin_hash: string | null;
}

export interface NodeRewrite {
  id: string; memoryId: string; loc: string; revSeq: number; approved: boolean; bootPrompt: boolean; count: number;
  set: { name: string; abstract: string | null; content: string | null; description: string | null; tags: string[]; properties: unknown; data: unknown; abstractOriginHash: string | null };
  /** Whether the title, abstract or content changes: an approval goes stale and a signature reads EARLIER. */
  hashedFieldsChange: boolean;
  residue: boolean;
}

/** One node's rewrite, or null when it holds no token. A fresh abstract fingerprint stays fresh; a stale one stays stale. */
export function rewriteNode(n: NodeRow, bare: ReadonlySet<string>, bootPromptIds: ReadonlySet<string>): NodeRewrite | null {
  let count = 0;
  const text = (v: string | null) => {
    if (v === null) return null;
    const r = rewriteFormerRootsInText(v, bare);
    count += r.count;
    return r.text;
  };
  const json = (v: unknown) => {
    const r = rewriteJson(v, bare);
    count += r.count;
    return r.value;
  };
  const set = {
    name: text(n.name) as string, abstract: text(n.abstract), content: text(n.content), description: text(n.description),
    tags: n.tags.map((t) => text(t) as string), properties: json(n.properties), data: json(n.data),
    abstractOriginHash: n.abstract_origin_hash,
  };
  if (count === 0) return null;
  if (n.abstract_origin_hash !== null && n.abstract_origin_hash === computeContentHash(n.content)) {
    set.abstractOriginHash = computeContentHash(set.content);
  }
  const residue = [set.name, set.abstract, set.content, set.description, ...set.tags, JSON.stringify(set.properties ?? null), JSON.stringify(set.data ?? null)]
    .some((v) => v !== null && mentionsFormerRoot(v));
  return {
    id: n.id, memoryId: n.memory_id, loc: n.loc, revSeq: n.rev_seq, approved: n.approved_rev_no !== null, bootPrompt: bootPromptIds.has(n.id), count,
    set, hashedFieldsChange: set.name !== n.name || set.abstract !== n.abstract || set.content !== n.content, residue,
  };
}

export interface Plan {
  moves: Array<{ from: string; to: string; organizationId: string | null; principalTaken: boolean }>;
  columns: Array<{ table: string; column: string; changes: Array<{ from: string; to: string; rows: number }> }>;
  nodes: NodeRewrite[];
  edges: Array<{ id: string; memoryId: string; count: number; data: unknown; condition: unknown }>;
  skippedEncrypted: Array<{ memoryId: string; urn: string; nodes: number }>;
  signed: Array<{ nodeId: string; loc: string; signers: string[]; openRequests: string[] }>;
  pins: Array<{ table: string; format: string; appId: string | null; entryNodeUrn: string | null; rows: number }>;
  gitSynced: Array<{ source: string; nodes: number }>;
  collisions: string[];
}

/** The counts the apply must find again (`--expect`): any difference refuses the apply. */
export function countsOf(plan: Plan): Record<string, number> {
  const counts: Record<string, number> = {
    orgs: plan.moves.filter((m) => m.organizationId !== null).length,
    nodes: plan.nodes.length,
    nodeTokens: plan.nodes.reduce((a, n) => a + n.count, 0),
    edges: plan.edges.length,
    signedNodes: plan.signed.length,
    skippedEncryptedNodes: plan.skippedEncrypted.reduce((a, s) => a + s.nodes, 0),
  };
  for (const c of plan.columns) counts[`${c.table}.${c.column}`] = c.changes.reduce((a, ch) => a + ch.rows, 0);
  return counts;
}

/** Read-only: everything the apply would write, and every collision. Writes nothing. */
export async function planMove(db: Db): Promise<Plan> {
  const plan: Plan = { moves: [], columns: [], nodes: [], edges: [], skippedEncrypted: [], signed: [], pins: [], gitSynced: [], collisions: [] };

  for (const { from, to } of MOVES) {
    const [org] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE urn = ${from}`;
    const [principal] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM principals WHERE name = ${to}`;
    const [live] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE urn = ${to}`;
    plan.moves.push({ from, to, organizationId: org?.id ?? null, principalTaken: principal !== undefined });
    if (org && principal) plan.collisions.push(`principal ${to} already exists`);
    if (org && live) plan.collisions.push(`organization ${to} already exists`);
  }

  for (const { table, column, identity } of URN_COLUMNS) {
    const rows = await db.$queryRawUnsafe<{ value: string; rows: bigint }[]>(
      `SELECT "${column}" AS value, count(*) AS rows FROM "${table}" WHERE "${column}" ILIKE ANY (ARRAY[${[...FORMER_ORG_ROOTS.keys()].map((_, i) => `$${i + 1}`).join(', ')}]) GROUP BY 1`,
      ...[...FORMER_ORG_ROOTS.keys()].map((r) => `%${r}%`),
    );
    const changes = rows.map((r) => ({ from: r.value, to: inCurrentForm(r.value), rows: Number(r.rows) })).filter((c) => c.to !== c.from);
    plan.columns.push({ table, column, changes });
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
  // Aliases: two rows that become one (urn, entity_type, entity_id) key, and a rewritten key equal to a live URN.
  const aliasRows = await db.$queryRaw<{ id: string; urn: string; entity_type: string; entity_id: string }[]>`
    SELECT id, urn, entity_type::text, entity_id FROM urn_aliases WHERE urn ILIKE ANY (ARRAY[${likeAny()}])`;
  for (const a of aliasRows) {
    const next = inCurrentForm(a.urn);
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
  const bare = new Set<string>();
  for (const { from, to } of MOVES) {
    for (const root of [from, to]) {
      const mems = await db.$queryRaw<{ urn: string }[]>`SELECT urn FROM memories WHERE urn LIKE ${`${root}:%`}`;
      for (const m of mems) bare.add(m.urn.slice(root.length).replace(/^:+/, '').split(':')[0]!);
    }
  }

  const bootPromptIds = await bootPromptNodeIds(db);
  const encrypted = await db.$queryRaw<{ id: string; urn: string; n: bigint }[]>`
    SELECT m.id, m.urn, count(n.id) AS n FROM memories m JOIN nodes n ON n.memory_id = m.id
    WHERE m.is_encrypted AND (n.name ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.abstract, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR coalesce(n.content, '') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.properties::text, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR coalesce(n.data::text, '') ILIKE ANY (ARRAY[${likeAny()}]))
    GROUP BY m.id, m.urn`;
  plan.skippedEncrypted = encrypted.map((e) => ({ memoryId: e.id, urn: e.urn, nodes: Number(e.n) }));

  const nodes = await db.$queryRaw<NodeRow[]>`
    SELECT n.id, n.memory_id, n.loc, n.node_type, n.rev_seq, n.approved_rev_no, n.name, n.abstract, n.content, n.description,
      n.tags, n.properties, n.data, n.abstract_origin_hash
    FROM nodes n JOIN memories m ON m.id = n.memory_id
    WHERE NOT m.is_encrypted AND (n.name ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.abstract, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR coalesce(n.content, '') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.description, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR array_to_string(n.tags, ' ') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(n.properties::text, '') ILIKE ANY (ARRAY[${likeAny()}])
      OR coalesce(n.data::text, '') ILIKE ANY (ARRAY[${likeAny()}]))
    ORDER BY n.memory_id, n.id`;
  plan.nodes = nodes.map((n) => rewriteNode(n, bare, bootPromptIds)).filter((r): r is NodeRewrite => r !== null)
    // Boot prompt nodes first: Holger re-approves them first.
    .sort((a, b) => Number(b.bootPrompt) - Number(a.bootPrompt));

  const edges = await db.$queryRaw<{ id: string; memory_id: string; data: unknown; condition: unknown }[]>`
    SELECT e.id, e.memory_id, e.data, e.condition FROM edges e JOIN memories m ON m.id = e.memory_id
    WHERE NOT m.is_encrypted AND (coalesce(e.data::text, '') ILIKE ANY (ARRAY[${likeAny()}]) OR coalesce(e.condition::text, '') ILIKE ANY (ARRAY[${likeAny()}]))`;
  for (const e of edges) {
    const d = rewriteJson(e.data, bare);
    const c = rewriteJson(e.condition, bare);
    if (d.count + c.count > 0) plan.edges.push({ id: e.id, memoryId: e.memory_id, count: d.count + c.count, data: d.value, condition: c.value });
  }

  const changing = plan.nodes.filter((n) => n.hashedFieldsChange).map((n) => n.id);
  if (changing.length > 0) {
    const sigs = await db.$queryRaw<{ node_id: string; loc: string; signers: string[]; open: string[] }[]>`
      SELECT n.id AS node_id, n.loc,
        coalesce((SELECT array_agg(DISTINCT s.signer_id) FROM node_signatures s WHERE s.node_id = n.id), '{}') AS signers,
        coalesce((SELECT array_agg(r.id) FROM signing_requests r WHERE r.node_id = n.id AND r.state = 'open'), '{}') AS open
      FROM nodes n WHERE n.id IN (${Prisma.join(changing)})
        AND (EXISTS (SELECT 1 FROM node_signatures s WHERE s.node_id = n.id) OR EXISTS (SELECT 1 FROM signing_requests r WHERE r.node_id = n.id AND r.state = 'open'))`;
    plan.signed = sigs.map((s) => ({ nodeId: s.node_id, loc: s.loc, signers: s.signers, openRequests: s.open }));
  }

  for (const table of ['agent_schedules', 'agent_webhooks', 'app_runs']) {
    const rows = await db.$queryRawUnsafe<{ format: string; app_id: string | null; entry: string | null; n: bigint }[]>(
      `SELECT coalesce(automation_pin->>'format', '?') AS format, app_id, entry_node_urn AS entry, count(*) AS n FROM "${table}"
       WHERE automation_pin IS NOT NULL AND (entry_node_urn ILIKE ANY ($1::text[]) OR automation_pin::text ILIKE ANY ($1::text[])) GROUP BY 1, 2, 3`,
      [...FORMER_ORG_ROOTS.keys()].map((r) => `%${r}%`));
    for (const r of rows) plan.pins.push({ table, format: r.format, appId: r.app_id, entryNodeUrn: r.entry, rows: Number(r.n) });
  }

  // Git-synced memories: their source repositories must take the same pattern, or the next sync writes the old text back.
  const memoryIds = [...new Set(plan.nodes.map((n) => n.memoryId))];
  if (memoryIds.length > 0) {
    const sources = await db.$queryRaw<{ id: string; source: string }[]>`
      SELECT id, source FROM memories WHERE source IS NOT NULL AND id IN (${Prisma.join(memoryIds)})`;
    const bySource = new Map<string, number>();
    for (const m of sources) bySource.set(m.source, (bySource.get(m.source) ?? 0) + plan.nodes.filter((n) => n.memoryId === m.id).length);
    plan.gitSynced = [...bySource].map(([source, nodes]) => ({ source, nodes }));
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

/** A stable digest of the plan's counts, for the operator to quote. */
export const digestOf = (counts: Record<string, number>): string =>
  createHash('sha256').update(JSON.stringify(Object.entries(counts).sort())).digest('hex').slice(0, 12);

export class ExpectMismatchError extends Error {}
export class CollisionError extends Error {}

/**
 * Apply the move. Refuses when the live counts differ from `expect` (the dry run's counts) or when any collision exists.
 * Identity moves in one transaction first; then one transaction per memory batch of nodes, guarded on the `rev_seq` read
 * by the plan, so a node written meanwhile is skipped (and a rerun picks it up).
 */
export async function applyMove(db: Db, expect: Record<string, number>, actor = 'move-org-root'): Promise<{ plan: Plan; nodesWritten: number; nodesSkipped: number }> {
  const plan = await planMove(db);
  if (plan.collisions.length > 0) throw new CollisionError(`collisions: ${plan.collisions.join('; ')}`);
  const counts = countsOf(plan);
  if (JSON.stringify(Object.entries(counts).sort()) !== JSON.stringify(Object.entries(expect).sort())) {
    throw new ExpectMismatchError(`live counts differ from --expect: ${JSON.stringify(counts)}`);
  }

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

  let nodesWritten = 0;
  let nodesSkipped = 0;
  const byMemory = new Map<string, NodeRewrite[]>();
  for (const n of plan.nodes) byMemory.set(n.memoryId, [...(byMemory.get(n.memoryId) ?? []), n]);
  for (const batch of byMemory.values()) {
    await db.$transaction(async (tx) => {
      for (const n of batch) {
        const s = n.set;
        const written = await tx.$executeRaw`
          UPDATE nodes SET name = ${s.name}, abstract = ${s.abstract}, content = ${s.content}, description = ${s.description},
            tags = ${s.tags}, properties = ${s.properties === null ? null : JSON.stringify(s.properties)}::jsonb,
            data = ${s.data === null ? null : JSON.stringify(s.data)}::jsonb, abstract_origin_hash = ${s.abstractOriginHash},
            rev_seq = rev_seq + 1, revision_content_hash = 'refresh', updated_at = now()
          WHERE id = ${n.id} AND rev_seq = ${n.revSeq}`;
        if (written === 1) nodesWritten += 1;
        else nodesSkipped += 1;
      }
    }, { timeout: 600_000 });
  }
  for (const e of plan.edges) {
    await db.$executeRaw`
      UPDATE edges SET data = ${e.data === null ? null : JSON.stringify(e.data)}::jsonb,
        condition = ${e.condition === null ? null : JSON.stringify(e.condition)}::jsonb WHERE id = ${e.id}`;
  }
  return { plan, nodesWritten, nodesSkipped };
}
