/**
 * #2046 (S9-2) — the STRICT boot-prompt assembler: a read-only planner.
 *
 * It expands a compile's source the way cor:agt:040:12 and :08 say a compile
 * reads, and either returns a complete plan (the compiled text, the
 * revision-owned provenance occurrences, the Agents whose grants the compile
 * needs) or throws one typed {@link BootCompileRefusal}. It writes nothing:
 * provisioning grants, writing the output and its provenance belong to the
 * deciding transaction (S9-4), which re-plans under its locks.
 *
 * It shares the readers' semantics instead of copying them:
 *   - tags are parsed by S1's `locateIncludeTags` (R77 code literals, R78 v2 URNs);
 *   - a revision is chosen by S2's `selectIncludeRevision` (rev pin, approved,
 *     signed enforced while the deployment signing policy is on, no settings = latest);
 *     a tag's settings are read through `effectiveIncludeSettings`, so `signed` while signing is not checked
 *     changes neither the qualification (approved, signed), the existence pre-check nor the refusal class (#4033);
 *   - the depth cap is S2's `MAX_RESOLVE_DEPTH` (R75: level 1..10, 11 refused).
 * Where a reader shows the broken-include notice, the compile refuses.
 *
 * Bare-loc lookup (R8, Holger "A"): nearest wins, through the includer's
 * effective memory. A tag within the target's own scope looks in the target
 * App's install memory (App and worker compiles only), then the target Agent's
 * system memory, then each base up the chain. A tag inside a part read from
 * another Agent looks in that Agent's system memory and its bases. A
 * soft-deleted node at a level counts as absent and the lookup continues (R83
 * for the install memory); a base's boot-prompt-role node is never inherited.
 * An install node that shadows an Agent-chain node at the same loc is a
 * `replacement`; it must qualify on its own (no fallback to the Agent's node).
 *
 * Sources (cor:agt:040:08): Agent system memories, each under a grant for the
 * recipient, and the target's own install memory. Anything else refuses as
 * SOURCE_DISALLOWED when the caller could read it, else as INCLUDE_UNAVAILABLE,
 * so a refusal never discloses a memory the caller cannot see.
 */

import { includeUrnTarget } from '../../../core/lib/includes/includeUrnTarget.js';
import { splitNodeUrn } from '../../../../shared/lib/urn.js';
import { isLifecycleActive } from '@hadron-memory/access-control';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import Mustache from 'mustache';
import { agentBaseChain } from '../agentBase.js';
import { isBootPromptItselfRole } from '../bootPrompt.js';
import { IncludeSyntaxError, locateIncludeTags, type IncludeTag } from '../../../core/lib/includes/parseIncludeTags.js';
import {
  effectiveIncludeSettings,
  IncludeReadMemo,
  isIncludeLiteralNode,
  MAX_RESOLVE_DEPTH,
  selectIncludeRevision,
  type IncludeDb,
  type IncludeTarget,
} from '../../../core/lib/includes/spliceIncludes.js';
import { sha256Hex, type CompiledOccurrence, type CompiledTarget } from './provenance.js';

export type BootCompileRefusalCode =
  | 'BOOT_PROMPT_INCLUDE_UNAVAILABLE'
  | 'BOOT_PROMPT_INCLUDE_RETIRED'
  | 'BOOT_PROMPT_INCLUDE_REVISION_UNAVAILABLE'
  | 'BOOT_PROMPT_INCLUDE_CYCLE'
  | 'BOOT_PROMPT_INCLUDE_TOO_DEEP'
  | 'BOOT_PROMPT_INCLUDE_SOURCE_DISALLOWED'
  | 'BOOT_PROMPT_GRANT_REQUIRED'
  | 'BOOT_PROMPT_INCLUDE_MALFORMED'
  /**
   * amalit-server#9015 (QAIS = A; the refusal is Proposed in hrn:node:hadronmemory.com:specs:cor:dmo:150:03, for
   * Holger to confirm): an included literal node (`isIncludeLiteralNode`: record, chat-message, run-written) whose
   * selected text holds `{{`, or starts or ends with `{` (it could join a neighbour's brace), or one placed in a compile
   * whose text changes the Mustache delimiters (`{{=`), at the first literal include. Placed as stored, its tag would resolve when the compiled prompt is read and its variable
   * would be filled at bind, so the text would act after all. Judged on the live node, whatever revision is pinned.
   */
  | 'BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE'
  | 'BOOT_PROMPT_COMPILE_LIMIT_EXCEEDED';

/** A typed refusal. `position` is the includer tag's 1-based line/column, never the target's identity. */
export class BootCompileRefusal extends Error {
  constructor(
    readonly code: BootCompileRefusalCode,
    readonly position: { line: number; column: number } | null = null,
  ) {
    super(code);
    this.name = 'BootCompileRefusal';
  }
}

/** Who the compile is for: an org's grants, or a user-owned Agent/App owner's subscriptions. */
export type CompileRecipient = { kind: 'org'; orgId: string } | { kind: 'user'; userId: string };

export interface AssembleInput {
  target: CompiledTarget;
  /** The target App's install memory, for APP_AGENT and WORKER compiles; null for AGENT. */
  installMemoryId: string | null;
  /** The located source (sourceForCompile): its node and memory. */
  source: { nodeId: string; memoryId: string };
  recipient: CompileRecipient;
  /** Whether the caller could ordinarily read this memory: decides DISALLOWED vs UNAVAILABLE only. */
  callerCanRead: (memoryId: string) => Promise<boolean>;
}

export interface AssembleLimits {
  maxOccurrences: number;
  maxBytes: number;
}

/** Xavier 6258672877: 10,000 include occurrences and 1 MiB of compiled UTF-8 text. */
export const DEFAULT_ASSEMBLE_LIMITS: AssembleLimits = { maxOccurrences: 10_000, maxBytes: 1024 * 1024 };

export interface AssembledGrant {
  agentId: string;
  /** True when a missing same-org grant is to be provisioned by the compile. */
  provision: boolean;
}

export interface AssemblePlan {
  text: string;
  contentHash: string;
  occurrences: CompiledOccurrence[];
  grants: AssembledGrant[];
}

// `agent` is this module's own read (which Agent a memory belongs to, its base chain, its grants), named here since #6153 took it out of `SignatureDb`.
type Db = IncludeDb & Pick<PrismaClient, 'agent' | 'agentOrgGrant' | 'agentSubscription'>;

type MemoryKind =
  | { kind: 'encrypted' }
  | { kind: 'install'; appId: string | null }
  | { kind: 'agent'; agentId: string }
  | { kind: 'other' };

const LATEST = { rev: null, approved: false, signed: false } as const;

function positionOf(text: string, index: number): { line: number; column: number } {
  const before = text.slice(0, index);
  const line = before.split('\n').length;
  return { line, column: index - before.lastIndexOf('\n') };
}

type PlacedLiteral = { start: number; end: number; position: { line: number; column: number } };

/**
 * #9015 (Lorenzo LOCAL F1 and F2, Ruth SECURITY P2-1 at a97ff58c): the bind renders the compiled text as a Mustache
 * template, so a placed literal body must stay plain text to that parser. The compiled text is parsed once with
 * Mustache's own parser (default tags, no retained parse), so every spelling it accepts ('{{ =', a tab, a newline) is judged as it reads it. A compile
 * that placed a literal body refuses, at the first literal include, when the text holds a delimiter change anywhere
 * (text with no '{{' could act under new delimiters) or does not parse; and, at that body's include, when any tag
 * (a section's closing tag too) overlaps the body: an include placed inside a tag.
 */
function refuseActingLiteral(text: string, literals: readonly PlacedLiteral[]): void {
  if (literals.length === 0) return;
  const refuse = (at: PlacedLiteral): never => {
    throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE', at.position);
  };
  let tokens: unknown[];
  try {
    // A writer of its own with no template cache: the shared one would keep every compiled text for good (#40).
    const writer = new Mustache.Writer();
    (writer as unknown as { templateCache?: unknown }).templateCache = undefined;
    tokens = writer.parse(text, ['{{', '}}']);
  } catch {
    return refuse(literals[0]);
  }
  const overlapping = (start: number, end: number) => literals.find((l) => l.end > l.start && l.start < end && start < l.end);
  const visit = (list: unknown[]): void => {
    for (const raw of list) {
      const token = raw as [string, string, number, number, unknown[]?, number?];
      const [type, , start, end] = token;
      if (type === '=') refuse(literals[0]);
      if (type === 'text') continue;
      const inTag = overlapping(start, end);
      if (inTag) refuse(inTag);
      if ((type === '#' || type === '^') && typeof token[5] === 'number') {
        // No '=' came before (it refuses above), so the closing tag ends at the next '}}'.
        const closeEnd = text.indexOf('}}', token[5]);
        const inClose = overlapping(token[5], closeEnd < 0 ? text.length : closeEnd + 2);
        if (inClose) refuse(inClose);
      }
      if (Array.isArray(token[4])) visit(token[4]);
    }
  };
  visit(tokens);
}

export async function assembleBootPrompt(
  db: Db,
  input: AssembleInput,
  limits: AssembleLimits = DEFAULT_ASSEMBLE_LIMITS,
): Promise<AssemblePlan> {
  const memo = new IncludeReadMemo();
  const kinds = new Map<string, Promise<MemoryKind>>();
  const chains = new Map<string, Promise<string[]>>();
  /** Each Agent's grant decision, taken the first time its memory is admitted (see admitSource). */
  const grantPlans = new Map<string, Promise<AssembledGrant>>();
  const occurrences: CompiledOccurrence[] = [];

  const kindOf = (memoryId: string): Promise<MemoryKind> => {
    let hit = kinds.get(memoryId);
    if (!hit) {
      hit = (async (): Promise<MemoryKind> => {
        const memory = await db.memory.findUnique({
          where: { id: memoryId },
          select: { class: true, isInstallMemory: true, appId: true, deletedAt: true, isEncrypted: true },
        });
        if (!memory || memory.deletedAt) return { kind: 'other' };
        // No decryption or key acquisition while compiling (6258629173): an encrypted memory never enters assembly.
        if (memory.isEncrypted) return { kind: 'encrypted' };
        if (memory.class === 'system' && memory.isInstallMemory) return { kind: 'install', appId: memory.appId };
        const agent = await db.agent.findFirst({ where: { systemMemoryId: memoryId }, select: { id: true } });
        return agent ? { kind: 'agent', agentId: agent.id } : { kind: 'other' };
      })();
      kinds.set(memoryId, hit);
    }
    return hit;
  };

  /** The system memories of an Agent and its bases, nearest first. */
  const agentChain = (agentId: string): Promise<string[]> => {
    let hit = chains.get(agentId);
    if (!hit) {
      hit = (async () => {
        const ids = [agentId, ...(await agentBaseChain(db as never, agentId))];
        const rows = await db.agent.findMany({ where: { id: { in: ids } }, select: { id: true, systemMemoryId: true } });
        const byId = new Map(rows.map((r) => [r.id, r.systemMemoryId]));
        return ids.map((id) => byId.get(id)).filter((m): m is string => !!m);
      })();
      chains.set(agentId, hit);
    }
    return hit;
  };

  /**
   * #2417 (cor:dmo:050:14, Holger 2026-10-27): whose grant a memory of the TARGET's chain needs when
   * a bare-loc include reaches it through that chain. Installing a child brings its bases along, so
   * a recipient that does not own the target needs only the target: a base's memory is then read
   * under the target's own grant, and no grant to the base is asked for or provisioned. The target's
   * owner is the one who extends, and still needs the grant extending needs to each base, as before.
   * Only the chain walk passes `viaTargetChain`; a full node URN names its memory directly and always
   * needs that Agent's own grant, so nothing of a base outside what the target inherits comes along.
   */
  const targetOwnedByRecipient = (() => {
    let hit: Promise<boolean> | null = null;
    return (): Promise<boolean> => (hit ??= (async () => {
      const target = await db.agent.findUnique({
        where: { id: input.target.agentId },
        select: { organizationId: true, ownerUserId: true },
      });
      if (!target) return true;
      return input.recipient.kind === 'org'
        ? target.organizationId === input.recipient.orgId
        : target.ownerUserId === input.recipient.userId;
    })());
  })();
  async function grantHolderFor(agentId: string, viaTargetChain: boolean): Promise<string> {
    // The chain walk visits only the target's own memory and its bases', so any other Agent here is a base.
    if (!viaTargetChain || agentId === input.target.agentId) return agentId;
    return (await targetOwnedByRecipient()) ? agentId : input.target.agentId;
  }

  /** Is this memory an allowed source? Records the Agent whose grant it needs. */
  async function admitSource(
    memoryId: string,
    position: { line: number; column: number } | null,
    viaTargetChain = false,
  ): Promise<void> {
    const kind = await kindOf(memoryId);
    if (kind.kind === 'encrypted') throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_UNAVAILABLE', position);
    if (kind.kind === 'install' && memoryId === input.installMemoryId) return;
    if (kind.kind === 'agent') {
      // Qualify the dependency BEFORE anything of it is inspected: node status, revisions and the
      // text all come after this, so a refusal can never describe content the recipient has no
      // entitlement to read (cor:agt:040:08, read under the grant alone).
      const holder = await grantHolderFor(kind.agentId, viaTargetChain);
      let plan = grantPlans.get(holder);
      if (!plan) {
        plan = planGrant(db, holder, input.recipient, position);
        grantPlans.set(holder, plan);
      }
      await plan;
      return;
    }
    throw new BootCompileRefusal(
      (await input.callerCanRead(memoryId)) ? 'BOOT_PROMPT_INCLUDE_SOURCE_DISALLOWED' : 'BOOT_PROMPT_INCLUDE_UNAVAILABLE',
      position,
    );
  }

  /**
   * Whether the recipient may read this memory, decided WITHOUT recording a grant and without
   * throwing: the shadow scan's question. An Agent already admitted answers from its plan; any
   * other is evaluated on the side and left out of the plan, so the scan never provisions a grant
   * or refuses a compile for a memory the output did not read.
   */
  async function admittedQuietly(memoryId: string, viaTargetChain = false): Promise<boolean> {
    const kind = await kindOf(memoryId);
    if (kind.kind === 'install') return memoryId === input.installMemoryId;
    if (kind.kind !== 'agent') return false;
    try {
      const holder = await grantHolderFor(kind.agentId, viaTargetChain);
      await (grantPlans.get(holder) ?? planGrant(db, holder, input.recipient, null));
      return true;
    } catch (e) {
      if (e instanceof BootCompileRefusal) return false;
      throw e;
    }
  }

  /** The bare-loc lookup chain for a tag written in `includerMemoryId` (R8). */
  async function lookupChain(includerMemoryId: string): Promise<{ memories: string[]; installFirst: boolean; viaTargetChain: boolean }> {
    const targetChain = await agentChain(input.target.agentId);
    const inTargetScope = includerMemoryId === input.installMemoryId || targetChain.includes(includerMemoryId);
    if (inTargetScope) {
      return input.installMemoryId
        ? { memories: [input.installMemoryId, ...targetChain], installFirst: true, viaTargetChain: true }
        : { memories: targetChain, installFirst: false, viaTargetChain: true };
    }
    const kind = await kindOf(includerMemoryId);
    if (kind.kind === 'agent') return { memories: await agentChain(kind.agentId), installFirst: false, viaTargetChain: false };
    return { memories: [includerMemoryId], installFirst: false, viaTargetChain: false };
  }

  type Found = {
    node: { id: string; memoryId: string; content: string | null; revSeq: number; role: string | null; nodeType: string | null; data: unknown };
    replacesNodeId?: string;
  };

  /**
   * Nearest live node at `loc` along the chain; RETIRED when only tombstones exist there.
   * Each memory is ADMITTED (its Agent's grant qualified) before its rows are read, so a
   * tombstone or a node in a memory the recipient may not read can never shape the answer.
   */
  async function findByLoc(includerMemoryId: string, loc: string, position: { line: number; column: number }): Promise<Found> {
    const { memories, installFirst, viaTargetChain } = await lookupChain(includerMemoryId);
    let found: Found | null = null;
    let sawTombstone = false;
    for (const [i, memoryId] of memories.entries()) {
      // Before the hit, every memory is ADMITTED: it may decide the answer, so its grant is qualified
      // and planned. After the hit the output is decided; the scan only looks for the node the install
      // node replaces, and it may not widen what the compile reads, plans or refuses on (Cooper).
      if (found) {
        if (!(await admittedQuietly(memoryId, viaTargetChain))) continue;
      } else {
        await admitSource(memoryId, position, viaTargetChain);
      }
      const rows = await db.node.findMany({
        where: { memoryId, loc },
        select: { id: true, memoryId: true, content: true, revSeq: true, role: true, nodeType: true, data: true, deletedAt: true },
      });
      if (!found && rows.some((r) => r.deletedAt)) sawTombstone = true;
      const row = rows.find((r) => !r.deletedAt);
      if (!row) continue;
      // A base's boot prompt is never inherited (R8); only the child's own and the install's count. #5453: that means
      // a base's source and compiled node (and the bare role), never a base's RULE. A rule is in the family now, and
      // derived Agents include their base's rules by loc: the family test here would skip them and stop every such compile.
      const isBase = installFirst ? i >= 2 : i >= 1;
      if (isBase && isBootPromptItselfRole(row.role)) continue;
      if (!found) {
        found = { node: row };
        // Only an install node can replace; anything else ends the lookup at its first hit.
        if (!(installFirst && i === 0)) break;
      } else if (!isBootPromptItselfRole(row.role)) {
        // The Agent-chain node the install node shadows: the nearest one that is not a boot prompt.
        found.replacesNodeId = row.id;
        break;
      }
    }
    if (!found) {
      // RETIRED only when a soft-deleted node holds the address; a skipped base boot prompt is just absent.
      throw new BootCompileRefusal(sawTombstone ? 'BOOT_PROMPT_INCLUDE_RETIRED' : 'BOOT_PROMPT_INCLUDE_UNAVAILABLE', position);
    }
    return found;
  }

  async function findByUrn(urn: string, position: { line: number; column: number }): Promise<Found> {
    let parts: { memoryUrn: string; loc: string };
    try { parts = splitNodeUrn(urn); } catch { throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_MALFORMED', position); }
    const resolved = await includeUrnTarget(db, urn);
    // Preserve the compile's existing retired-node refusal on the direct path;
    // aliases themselves resolve live identities only, never deleted claimants.
    const memory = resolved ? { id: resolved.memoryId } : await db.memory.findUnique({ where: { urn: parts.memoryUrn }, select: { id: true } });
    if (!memory) throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_UNAVAILABLE', position);
    await admitSource(memory.id, position);
    const row = await db.node.findFirst({
      where: resolved ? { id: resolved.id, memoryId: resolved.memoryId, deletedAt: null, memory: { deletedAt: null } } : { memoryId: memory.id, loc: parts.loc, deletedAt: { not: null } },
      orderBy: { deletedAt: { sort: 'asc', nulls: 'first' } },
      select: { id: true, memoryId: true, content: true, revSeq: true, role: true, nodeType: true, data: true, deletedAt: true },
    });
    if (!row) throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_UNAVAILABLE', position);
    if (row.deletedAt) throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_RETIRED', position);
    return { node: row };
  }

  /** Occurrences are bounded as they are recorded; the byte bound is on EMITTED output (see emit). */
  const checkOccurrences = () => {
    if (occurrences.length - 1 > limits.maxOccurrences) throw new BootCompileRefusal('BOOT_PROMPT_COMPILE_LIMIT_EXCEEDED');
  };
  /**
   * The 1 MiB bound is on the compiled OUTPUT (Xavier 6258672877), never on source read: tags
   * vanish from the result, so charging them would refuse a valid result at the boundary.
   * Every output byte leaves through here exactly once, as a literal chunk cut at a tag edge
   * (a character boundary), so the sum of chunk byte lengths IS the final UTF-8 length, and
   * the compile stops at the first chunk that crosses the bound instead of building past it.
   */
  /** #9015: each placed literal body, as a range of the compiled text, for the parse after assembly. */
  const literals: PlacedLiteral[] = [];
  let emittedChars = 0;
  let emitted = 0;
  const emit = (chunk: string): string => {
    emittedChars += chunk.length;
    emitted += Buffer.byteLength(chunk, 'utf8');
    if (emitted > limits.maxBytes) throw new BootCompileRefusal('BOOT_PROMPT_COMPILE_LIMIT_EXCEEDED');
    return chunk;
  };

  async function expand(text: string, memoryId: string, parent: number, depth: number, trail: ReadonlySet<string>): Promise<string> {
    if (!text.includes('{{>')) return emit(text);
    let tags: Array<IncludeTag & { index: number }>;
    try {
      tags = locateIncludeTags(text);
    } catch (e) {
      if (e instanceof IncludeSyntaxError) {
        const at = text.indexOf(e.raw);
        throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_MALFORMED', at >= 0 ? positionOf(text, at) : null);
      }
      throw e;
    }
    let out = '';
    let cursor = 0;
    for (const tag of tags) {
      const position = positionOf(text, tag.index);
      const level = depth + 1;
      if (level > MAX_RESOLVE_DEPTH) throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_TOO_DEEP', position);
      const found = tag.kind === 'urn' ? await findByUrn(tag.target, position) : await findByLoc(memoryId, tag.target, position);
      if (tag.kind === 'loc') await admitSource(found.node.memoryId, position, (await lookupChain(memoryId)).viaTargetChain);
      if (trail.has(found.node.id)) throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_CYCLE', position);
      const target: IncludeTarget = {
        id: found.node.id, memoryId: found.node.memoryId, content: found.node.content, revSeq: found.node.revSeq,
        memory: { id: found.node.memoryId, isEncrypted: false },
      };
      // While signing is not checked `signed` is ignored: judge the tag as if it were not there (#4033).
      const settings = effectiveIncludeSettings(tag.settings);
      // R79: a pin to a revision the target does not have refuses like a missing include.
      if (tag.settings.rev !== undefined && tag.settings.rev > found.node.revSeq) {
        throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_UNAVAILABLE', position);
      }
      // R79: a pin to a revision that is not stored (never kept, or pruned) is a missing include, with
      // `approved` or an enforced `signed` too. Existence is decided on the pin alone, apart from qualification, so an
      // existing revision that merely fails `approved` or `signed` stays REVISION_UNAVAILABLE.
      if (settings.rev !== undefined && (settings.approved || settings.signed)
        && !(await selectIncludeRevision(db, memo, target, { ...settings, approved: false, signed: false }))) {
        throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_UNAVAILABLE', position);
      }
      const selected = await selectIncludeRevision(db, memo, target, settings);
      if (!selected) {
        // An existing revision that does not qualify (approved, or signed while it is checked) is REVISION_UNAVAILABLE; a pin that
        // names no stored revision (never kept, or pruned) is a missing include (R79).
        throw new BootCompileRefusal(
          settings.approved || settings.signed ? 'BOOT_PROMPT_INCLUDE_REVISION_UNAVAILABLE' : 'BOOT_PROMPT_INCLUDE_UNAVAILABLE', position,
        );
      }
      // #9015: a literal node is placed as stored, so it may hold no template syntax at all (encrypted memories
      // never reach assembly, so `data` is plaintext here). A brace at either end is refused too: placed beside
      // another brace (the includer's text, or another literal body) it would form '{{' across the boundary.
      if (isIncludeLiteralNode(found.node) && (selected.text.includes('{{') || selected.text.startsWith('{') || selected.text.endsWith('{'))) {
        throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE', position);
      }
      const order = occurrences.length;
      occurrences.push({
        order, depth: level, parent, kind: found.replacesNodeId ? 'replacement' : 'include',
        nodeId: found.node.id, revNo: selected.revNo, hash: sha256Hex(selected.text),
        ...(found.replacesNodeId ? { replacesNodeId: found.replacesNodeId } : {}),
        position,
        selection: { rev: tag.settings.rev ?? null, approved: tag.settings.approved === true, signed: tag.settings.signed === true },
      });
      checkOccurrences();
      out += emit(text.slice(cursor, tag.index));
      const start = emittedChars;
      out += await expand(selected.text, found.node.memoryId, order, level, new Set([...trail, found.node.id]));
      if (isIncludeLiteralNode(found.node)) literals.push({ start, end: emittedChars, position });
      cursor = tag.index + tag.raw.length;
    }
    return out + emit(text.slice(cursor));
  }

  // The root source: its latest revision, as written (variables stay literal).
  const root = await db.node.findUnique({
    where: { id: input.source.nodeId },
    select: { id: true, memoryId: true, content: true, revSeq: true },
  });
  if (!root) throw new BootCompileRefusal('BOOT_PROMPT_INCLUDE_UNAVAILABLE');
  await admitSource(root.memoryId, null);
  // The Agent being compiled for needs its own entitlement even when the source sits wholly in the install
  // memory (admitted directly above) and traverses none of the Agent's content (cor:agt:040:12, missing grant).
  if (!grantPlans.has(input.target.agentId)) {
    grantPlans.set(input.target.agentId, planGrant(db, input.target.agentId, input.recipient, null));
  }
  await grantPlans.get(input.target.agentId);
  const rootText = root.content ?? '';
  occurrences.push({
    order: 0, depth: 0, parent: null, kind: 'source', nodeId: root.id, revNo: root.revSeq,
    hash: sha256Hex(rootText), selection: { ...LATEST },
  });
  const text = await expand(rootText, root.memoryId, 0, 0, new Set([root.id]));
  refuseActingLiteral(text, literals);

  const grants = await Promise.all([...grantPlans.keys()].sort().map((id) => grantPlans.get(id)!));
  return { text, contentHash: sha256Hex(text), occurrences, grants };
}

/**
 * The grant one used Agent needs (cor:agt:040:08), decided like an install's
 * (planOrgAgentInstallGrant) without its install prerequisite: an active grant
 * passes; a missing same-org grant is provisioned; a revoked or inactive one is
 * never revived; a foreign PUBLIC Agent needs a subscription the compile never
 * makes; a foreign non-public Agent is concealed. A user recipient needs the
 * owner's own active subscription. Read-only: the provisioning is the plan's,
 * made by the deciding transaction (S9-4).
 */
async function planGrant(
  db: Db,
  agentId: string,
  recipient: CompileRecipient,
  position: { line: number; column: number } | null,
): Promise<AssembledGrant> {
  const refuse = (code: BootCompileRefusalCode): never => { throw new BootCompileRefusal(code, position); };
  const agent = await db.agent.findUnique({
    where: { id: agentId },
    select: { organizationId: true, ownerUserId: true, visibility: true, deletedAt: true },
  });
  if (!agent || agent.deletedAt) return refuse('BOOT_PROMPT_INCLUDE_UNAVAILABLE');
  const foreign = (): never =>
    refuse(agent.visibility === 'PUBLIC' ? 'BOOT_PROMPT_GRANT_REQUIRED' : 'BOOT_PROMPT_INCLUDE_UNAVAILABLE');
  if (recipient.kind === 'user') {
    if (agent.ownerUserId === recipient.userId) return { agentId, provision: false };
    const sub = await db.agentSubscription.findUnique({ where: { userId_agentId: { userId: recipient.userId, agentId } } });
    if (sub && isLifecycleActive(sub)) return { agentId, provision: false };
    return foreign();
  }
  const grant = await db.agentOrgGrant.findUnique({ where: { orgId_agentId: { orgId: recipient.orgId, agentId } } });
  if (grant && isLifecycleActive(grant)) return { agentId, provision: false };
  if (agent.organizationId === recipient.orgId) {
    if (grant) return refuse('BOOT_PROMPT_GRANT_REQUIRED');
    return { agentId, provision: true };
  }
  return foreign();
}
