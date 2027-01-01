import { includeUrnTarget } from './includeUrnTarget.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { decryptNodeFields } from '../nodeCrypto.js';
import { sessionKeyCache } from '../sessionKeyCache.js';
import { revisionApprovalOf, revisionCarryingPrunedApproval, newestApprovedRevisionOf, newestApprovedAndSignedRevisionOf, servableRevisionNumbers,
  NEWEST_APPROVED_REVISION_SCAN_CAP, NEWEST_APPROVED_REVISION_SCAN_BATCHES } from '../nodeApproval.js';
import {
  lazyRevisionSignatureCounts, revisionSignatureCounts, revisionsCoveredBy, type CoverageWitness, type SignatureDb,
} from '../signing/revisionSignatureCounts.js';
import { signingSurfacePolicy } from '../../../auth/lib/signing/surface.js';
import {
  locateIncludeTags, locateLiteralIncludeTags, maskCode, IncludeSyntaxError, TooManyIncludeTags, type IncludeTag,
} from './parseIncludeTags.js';
import { LiteralGuardCollision } from './literalGuard.js';
import { ContentResolutionLimitError, ResolutionBudget } from './resolutionBudget.js';

/** Deepest include chain a read follows; past it a reader sees the notice (cor:dmo:150:06). Writes don't enforce it (#2134). */
export const MAX_RESOLVE_DEPTH = 10;

/**
 * What a reader sees where an include can't be resolved (cor:dmo:150:05). One
 * string for every cause, so it never says whether a target the reader can't see exists.
 */
export const BROKEN_INCLUDE_NOTICE = '[Include unavailable]';

/** Node types whose body is a literal record, never a template: an include-shaped string in one is text (#2041). */
export const INCLUDE_LITERAL_NODE_TYPES: ReadonlySet<string> = new Set(['chat-message', 'record']);

/**
 * amalit-server#8314 (cor:dmo:020:04): a run's output and the nodes a run creates are `info`, and stay literal: the run stamps the
 * run's id in `data.appRunId` (the headless output writer and `amalit_create_node` both do), and a body so stamped is text, as a `record`
 * body is. Run output is model-produced text; read as a template, an include-shaped string in it would be spliced. The marker is a
 * `data` key of the node, no new node type; whoever may write the node may also change its type, so it holds no less than the type did.
 */
export const RUN_WRITTEN_DATA_KEY = 'appRunId';

/** True when a node's body is literal text, never a template: by its type (#2041) or by the run that wrote it (#8314). */
export function isIncludeLiteralNode(node: { nodeType?: string | null; data?: unknown }): boolean {
  if (node.nodeType && INCLUDE_LITERAL_NODE_TYPES.has(node.nodeType)) return true;
  const data = node.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  const stamp = (data as Record<string, unknown>)[RUN_WRITTEN_DATA_KEY];
  return typeof stamp === 'string' && stamp !== '';
}

/** `content` is the live row's decrypted text; `memory` is kept so a past revision can be decrypted with the same authorized context. */
export interface IncludeTarget { id: string; memoryId: string; content: string | null; revSeq: number; memory: { id: string; isEncrypted: boolean } }
/**
 * amalit-server#9015 (QAIS = A) — a target as a read loads it: the LIVE row's type and decrypted `data` travel with
 * it, so the splice can tell a literal node (`isIncludeLiteralNode`) from a template. Judged on the live row whatever
 * revision a tag selects: a `rev=N` pin of a node that is literal now is literal, and the reverse.
 */
interface Target extends IncludeTarget { nodeType: string | null; data: unknown }

/**
 * Per-request lookups, and nothing else. It holds a reader's authorized
 * lookups and stored bytes — never a rendered result, because rendering
 * depends on the traversal (ancestors, depth) that reached a node. A memo
 * belongs to one request's principal; it is never shared across callers.
 */
export class IncludeReadMemo {
  readonly targetIdentityByUrn = new Map<string, ReturnType<typeof includeUrnTarget>>();
  readonly targetByAddress = new Map<string, Promise<Target | null>>();
  readonly revisionByKey = new Map<string, Promise<string | null>>();
}

export interface SpliceOptions {
  /**
   * Allow a URN tag to name a memory other than the includer's. Only a caller
   * whose `access` is the reader's real read filter may set it: `{}` means
   * "unrestricted", and must not turn a foreign URN into a read.
   */
  foreign?: boolean;
  /**
   * #4689 — a per-target reader for a render whose `access` is not a real read filter (`{}`): a URN tag naming
   * another memory is followed only when this answers true for that memory. It is the reader's own read
   * decision (`foreignIncludeReader`), asked after the lookup was charged, so a missing, unreadable and
   * readable target are charged the same budget and answer the same bytes. Not the same latency: an existing
   * target in another memory costs the reader's own read queries, which a missing one does not. Never set
   * with `foreign`.
   */
  foreignReader?: (memoryId: string) => Promise<boolean>;
  memo?: IncludeReadMemo;
  /**
   * #2135 — when set, the `{{>` of every include tag written as code is replaced by this guard in the
   * spliced text, so a later Mustache render cannot treat it as a partial; the caller restores it. Each
   * source text is judged on its own, before assembly. Unset leaves literal tags as written.
   */
  literalGuard?: string;
  /**
   * amalit-server#9015 (QAIS = A) — when set, the text of every included literal node (`isIncludeLiteralNode`) is
   * kept out of the spliced text: it is pushed onto `bodies` and its place holds `guard`, its index, `guard`, so a
   * later Mustache render cannot read any of it (tags, variables, sections, a delimiter change made around it). The
   * caller puts the bodies back after the render (`restoreLiteralBodies`). Unset, the body is spliced as stored,
   * which is already exactly as stored for a caller that renders nothing.
   */
  literalBodies?: LiteralBodies;
  /**
   * Incremented once for each include that resolved to the notice (missing, unreadable, cyclic, too deep, no
   * qualifying revision). The resolver's own verdict, so a caller never has to infer failure by searching the
   * spliced text for the notice, which a successful target may legitimately contain.
   */
  broken?: { count: number };
  /**
   * hadron-internal#40 — this resolution's budget, shared across the whole traversal (and, in
   * `compileTemplate`, with the render that follows). Omitted, `spliceIncludes` makes a fresh
   * one with the default limits, so no caller resolves unbounded.
   */
  budget?: ResolutionBudget;
}

export type IncludeDb = SignatureDb & Pick<PrismaClient, 'urnAlias'>;
type Db = IncludeDb;


/**
 * Decrypt one sealed field with the memory's cached key. A failure (a key that
 * no longer fits, a damaged envelope) is the same "can't resolve" as a missing
 * key: `undefined`, rendered as the notice, never an error that fails the read.
 */
function openSealed(content: string | null, memory: { id: string; isEncrypted: boolean }): string | null | undefined {
  try {
    return decryptNodeFields({ content }, memory).content ?? null;
  } catch {
    return undefined;
  }
}

/** `openSealed` for a whole target row: its content and its `data` (the run stamp, #9015), or undefined if either fails. */
function openSealedRow(
  content: string | null, data: unknown, memory: { id: string; isEncrypted: boolean },
): { content: string | null; data: unknown } | undefined {
  try {
    const opened = decryptNodeFields({ content, data: data as never }, memory);
    return { content: opened.content ?? null, data: opened.data ?? null };
  } catch {
    return undefined;
  }
}

/** The stored text of a node the reader may read, or null for missing, deleted, unreadable and keyless-encrypted alike. */
async function lookupTarget(
  db: Db, access: Record<string, unknown>, memo: IncludeReadMemo, memoryId: string, loc: string, targetId?: string,
  budget?: ResolutionBudget,
  /** The caller already charged this lookup (a URN tag pays for its identity query and its target together). */
  prepaid = false,
): Promise<Target | null> {
  const key = targetId ?? `${memoryId}\u0000${loc}`;
  let hit = memo.targetByAddress.get(key);
  // A miss costs one lookup whatever it finds: missing, unreadable and readable alike (no oracle).
  const miss = !hit;
  if (!hit) {
    if (!prepaid) budget?.chargeLookup();
    hit = (async () => {
      const node = await db.node.findFirst({
        where: { ...(targetId ? { id: targetId } : { loc }), memoryId, deletedAt: null, AND: [access, { memory: { deletedAt: null } }] },
        select: {
          id: true, memoryId: true, content: true, revSeq: true, nodeType: true, data: true,
          memory: { select: { id: true, isEncrypted: true } },
        },
      });
      if (!node) return null;
      const memory = { id: node.memoryId, isEncrypted: node.memory?.isEncrypted === true };
      const base = { id: node.id, memoryId: node.memoryId, revSeq: node.revSeq, nodeType: node.nodeType ?? null, memory };
      if (!memory.isEncrypted) return { ...base, content: node.content, data: node.data };
      if (!sessionKeyCache.getByMemoryId(memory.id)) return null;
      // #9015: `data` holds the run stamp, so it is opened with the content; either failing is the same "can't resolve".
      const opened = openSealedRow(node.content, node.data, memory);
      return opened === undefined ? null : { ...base, ...opened };
    })();
    memo.targetByAddress.set(key, hit);
  }
  const target = await hit;
  // Loaded text is charged only for a row the reader may read (the access filter loaded nothing else).
  if (miss && target) budget?.chargeLoaded(target.content);
  return target;
}

/** The stored text of one past revision of `target`, or null. History is never resolved against today's targets. */
async function lookupRevision(
  db: Db, memo: IncludeReadMemo, target: IncludeTarget, revNo: number, budget?: ResolutionBudget,
): Promise<string | null> {
  const key = `${target.id}\u0000${revNo}`;
  let hit = memo.revisionByKey.get(key);
  const miss = !hit;
  if (!hit) {
    budget?.chargeLookup();
    hit = (async () => {
      const rev = await db.nodeRevision.findFirst({
        where: { nodeId: target.id, revNo },
        select: { memoryId: true, content: true },
      });
      if (!rev) {
        // The live row is revision `revSeq` and may have no snapshot yet (the same rule revisionApprovalOf uses).
        return revNo === target.revSeq ? target.content : null;
      }
      // A snapshot captured while the node lived in another memory is not this reader's to see.
      if (rev.memoryId != null && rev.memoryId !== target.memoryId) return null;
      // Same memory, so the same authorized key: a sealed snapshot is read as plaintext, never as its envelope.
      if (target.memory.isEncrypted) {
        if (!sessionKeyCache.getByMemoryId(target.memory.id)) return null;
        return openSealed(rev.content, target.memory) ?? null;
      }
      return rev.content ?? null;
    })();
    memo.revisionByKey.set(key, hit);
  }
  const text = await hit;
  if (miss) budget?.chargeLoaded(text);
  return text;
}

/**
 * The text of the revision an `approved` include qualifies for, or null (the notice). `rev=N approved` asks the
 * shared predicate about N; an unpinned one asks `newestApprovedRevisionOf` which revision to try. Either way the
 * text served is the content the predicate's own verdict hashed (`served`), checked again for the chosen number, so
 * a snapshot deleted, altered or replaced after selection can only fail closed: no second read of the revision, no
 * fall back to the live row or to another revision. A search that hit its cap and an exhausted one both end here as
 * null; neither is evidence about approval. A snapshot captured in another memory is not this target's to serve, and
 * an encrypted memory is NOT_APPLICABLE.
 */
async function approvedText(
  db: Db, target: IncludeTarget, pinned: number | undefined, budget?: ResolutionBudget,
): Promise<{ revNo: number; text: string } | null> {
  // Not memoized, so every approved tag pays for its work. The approval helpers charge each query they run
  // and each text they load (the search's verdicts and the chosen revision's alike), so a long approval
  // history is bounded by the read's budget rather than a flat charge (#40).
  let revNo = pinned ?? (await newestApprovedRevisionOf(db, target.id, undefined, budget)).found?.revNo;
  if (revNo === undefined) return null;
  let verdict = await revisionApprovalOf(db, target.id, revNo, budget, target.memoryId);
  if (verdict.absent && pinned !== undefined) {
    // #6235 (QEP B, S11): a pin on an approved revision D3 pruned serves the newest revision carrying its approval.
    const successor = await revisionCarryingPrunedApproval(db, target.id, pinned, budget, target.memoryId);
    if (successor) ({ revNo, verdict } = successor);
  }
  if (verdict.state !== 'APPROVED' || !verdict.served) return null;
  if (verdict.served.memoryId !== target.memoryId) return null;
  return { revNo, text: verdict.served.content ?? '' };
}

/**
 * #6235 (QEP B; hrn:node:hadronmemory.com:specs:cor:dmo:150:07, S11) — the revision that serves a pin on a signed
 * revision automatic pruning removed under D3: the NEWEST revision, servable from the target's memory, that a
 * signature made ON `pinned` covers (`revisionsCoveredBy`: same text, no content change since by the row's own
 * boundary). D3 prunes a signed revision only once such a row is kept in its place. Null when a row still holds
 * `pinned`, when `pinned` is not a past revision, when no signature was made on it (a pin on a revision that only
 * inherited a signature by coverage stays broken), or in an encrypted memory. A `signed` pin still has the chosen
 * revision's signature re-counted by the caller. Every query is charged to `budget` before it runs.
 */
async function revisionCoveredForPrunedSignedPin(
  db: Db, target: IncludeTarget, pinned: number, budget?: ResolutionBudget,
): Promise<number | null> {
  if (target.memory.isEncrypted || pinned >= target.revSeq) return null;
  budget?.chargeLookup(2);
  const [own, signatures] = await Promise.all([
    db.nodeRevision.findFirst({ where: { nodeId: target.id, revNo: pinned }, select: { id: true } }),
    db.nodeSignature.findMany({ where: { nodeId: target.id, revision: pinned }, select: { revision: true, approvalHash: true } }),
  ]);
  if (own || signatures.length === 0) return null;
  budget?.chargeLookup(2);
  const [rows, live] = await Promise.all([
    db.nodeRevision.findMany({
      where: { nodeId: target.id, revNo: { gt: pinned } },
      orderBy: { id: 'desc' },
      select: { revNo: true, memoryId: true, name: true, abstract: true, content: true, contentRevSeq: true },
    }),
    db.node.findUnique({ where: { id: target.id }, select: { revSeq: true, contentRevSeq: true, name: true, abstract: true, content: true } }),
  ]);
  if (!live) return null;
  budget?.chargeLoaded(live.name); budget?.chargeLoaded(live.abstract); budget?.chargeLoaded(live.content);
  const witnesses = new Map<number, CoverageWitness & { memoryId: string | null }>();
  for (const r of rows) {
    budget?.chargeLoaded(r.name); budget?.chargeLoaded(r.abstract); budget?.chargeLoaded(r.content);
    if (r.revNo != null && !witnesses.has(r.revNo)) witnesses.set(r.revNo, r);
  }
  if (!witnesses.has(live.revSeq)) witnesses.set(live.revSeq, { ...live, memoryId: target.memoryId });
  const covered = new Set<number>();
  for (const s of signatures) for (const m of revisionsCoveredBy(s, witnesses, null)) covered.add(m);
  for (const m of [...covered].sort((a, b) => b - a)) {
    if (m > pinned && (witnesses.get(m)!.memoryId ?? target.memoryId) === target.memoryId) return m;
  }
  return null;
}

/**
 * #4033 — the settings a tag EFFECTIVELY carries: while the deployment does not check signatures, `signed` is
 * accepted and stored but ignored (cor:dmo:150:02), so every decision made from a tag's settings (the selector, the
 * compile's existence pre-check and refusal class, the null-body fast path) reads this, never `tag.settings`, and
 * answers exactly as it would for the same tag without `signed`. The policy is read per call (G2: live, never cached
 * at boot, and not snapshotted per operation: no spec asks for a snapshot, and the flag is a deployment constant that
 * only a restart changes). Provenance and lint keep the tag's own `signed`: it is what the author wrote.
 */
export function effectiveIncludeSettings(settings: IncludeTag['settings']): IncludeTag['settings'] {
  return settings.signed && !signingSurfacePolicy().signing ? { ...settings, signed: false } : settings;
}

/** The one warning text for a `signed` include while signing is not checked, shared by the source and compiled lints. */
export const SIGNING_NOT_CHECKED_TEXT =
  'The "signed" setting is not checked: this deployment does not check signatures, so this include is served as if it were not signed.';

/**
 * #2046 — THE include selector (cor:dmo:150:02), shared by every read and by the
 * boot-prompt compile so the two cannot disagree about which revision a tag
 * serves. `approved` (pinned or not) serves the revision the shared approval
 * predicate qualifies; `rev=N` alone serves stored revision N; no settings
 * serves the latest. While the deployment's signing policy is on, `signed`
 * requires the included memory's at-signing writer stamp (cor:dmo:130:09).
 * Null when no revision qualifies: a reader shows the notice, a compile refuses.
 *
 * The signed search without a pin is bounded: it examines at most `NEWEST_APPROVED_REVISION_SCAN_CAP` candidates
 * per batch and `NEWEST_APPROVED_REVISION_SCAN_BATCHES` batches (1,000 newest servable revisions). A signed revision
 * older than that is not reached and the include does not resolve (fail closed); a pin (`rev=N`) is not searched.
 * An encrypted target is never selected by `signed`.
 */
export async function selectIncludeRevision(
  db: IncludeDb, memo: IncludeReadMemo, target: IncludeTarget, settings: IncludeTag['settings'],
  /** A read's budget. The boot-prompt compile passes none: it has its own limits (cor:agt:040:12). */
  budget?: ResolutionBudget,
): Promise<{ revNo: number; text: string } | null> {
  if (settings.signed && signingSurfacePolicy().signing) {
    if (target.memory.isEncrypted) return null;
    const counts = lazyRevisionSignatureCounts(db, target.id, budget);
    let revNo = settings.rev;
    // #6235 (QEP B, S11): a pin on a signed revision D3 pruned serves the newest revision its signature covers.
    if (revNo !== undefined) revNo = (await revisionCoveredForPrunedSignedPin(db, target, revNo, budget)) ?? revNo;
    if (revNo === undefined) {
      let below: number | undefined;
      // A batch boundary is not evidence that no revision qualifies. Continue within the same hard ceiling
      // as the serve walk; metered reads also stop loudly when their resolution budget runs out.
      for (let batch = 0; batch < NEWEST_APPROVED_REVISION_SCAN_BATCHES; batch++) {
        if (settings.approved) {
          const result = await newestApprovedAndSignedRevisionOf(db, target.id, counts, undefined, budget, below);
          revNo = result.found?.revNo;
          if (revNo !== undefined || !result.truncated || result.resumeBelow == null) break;
          below = result.resumeBelow;
        } else {
          const { candidates } = await servableRevisionNumbers(db, target.id, NEWEST_APPROVED_REVISION_SCAN_CAP, budget, below);
          const examined = candidates.slice(0, NEWEST_APPROVED_REVISION_SCAN_CAP);
          for (const candidate of examined) {
            if (await counts(candidate)) { revNo = candidate; break; }
          }
          if (revNo !== undefined || candidates.length <= NEWEST_APPROVED_REVISION_SCAN_CAP) break;
          below = examined[examined.length - 1];
        }
      }
    }
    if (revNo === undefined) return null;
    const selected = settings.approved
      ? await approvedText(db, target, revNo, budget)
      : await lookupRevision(db, memo, target, revNo, budget).then(text => text == null ? null : { revNo: revNo!, text });
    if (!selected) return null;
    // Revalidate against captured served bytes, so a selector/retrieval race cannot substitute unsigned text.
    return await revisionSignatureCounts(db, target.id, revNo, { content: selected.text, meter: budget }) ? selected : null;
  }
  if (settings.approved) return approvedText(db, target, settings.rev, budget);
  if (settings.rev !== undefined) {
    const text = await lookupRevision(db, memo, target, settings.rev, budget);
    if (text != null) return { revNo: settings.rev, text };
    // #6235 (hrn:node:hadronmemory.com:specs:cor:dmo:150:07): a plain pin on an approved revision D3 pruned serves the
    // newest revision carrying its approval, the same text. A pin on a pruned plain revision stays broken (S4).
    const successor = await revisionCarryingPrunedApproval(db, target.id, settings.rev, budget, target.memoryId);
    if (successor?.verdict.served) return { revNo: successor.revNo, text: successor.verdict.served.content ?? '' };
    // The same for a signed revision: the newest revision a signature made on it covers (S11).
    const covered = await revisionCoveredForPrunedSignedPin(db, target, settings.rev, budget);
    if (covered == null) return null;
    const coveredText = await lookupRevision(db, memo, target, covered, budget);
    return coveredText == null ? null : { revNo: covered, text: coveredText };
  }
  return { revNo: target.revSeq, text: target.content ?? '' };
}

/** The bodies `SpliceOptions.literalBodies` holds out of a render, and the per-render guard that marks their places. */
export interface LiteralBodies { guard: string; bodies: string[] }

/** #9015: an included literal node's selected text, as stored: spliced in, or held out of the render behind a placeholder. */
function placeLiteralBody(opts: SpliceOptions, text: string): string {
  const held = opts.literalBodies;
  // Charged as spliced text either way: it reaches the output, and the placeholder must not make it free (#40).
  opts.budget?.chargeSpliced(text);
  if (!held) return text;
  // The body itself needs no guard check: it goes back after every restore, so none runs over its text. Every
  // text the render does see is checked (`spliceWithin`, and the view in `compileTemplate`).
  held.bodies.push(text);
  return `${held.guard}${held.bodies.length - 1}${held.guard}`;
}

/**
 * #9015 — put the bodies `placeLiteralBody` held out back into the rendered text. A section may have dropped a
 * placeholder or repeated it; each one placed is charged as rendered output, since the render only paid for the
 * placeholder (#40). A placeholder that does not name a held body cannot come from the splice (every text the render
 * saw was checked for the guard), so it is an error, never text.
 */
export function restoreLiteralBodies(text: string, held: LiteralBodies, budget?: ResolutionBudget): string {
  if (held.bodies.length === 0 && !text.includes(held.guard)) return text;
  const parts = text.split(held.guard);
  if (parts.length % 2 === 0) throw new Error('literal body placeholder is unbalanced');
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const index = /^\d+$/.test(parts[i]!) ? Number(parts[i]) : -1;
    const body = held.bodies[index];
    if (body === undefined) throw new Error('literal body placeholder names no body');
    budget?.chargeRendered(body);
    out += body + parts[i + 1]!;
  }
  return out;
}

function unresolved(opts: SpliceOptions): string {
  if (opts.broken) opts.broken.count += 1;
  // The notice is served text: the same bytes for every cause, so it reveals nothing about the target.
  opts.budget?.chargeSpliced(BROKEN_INCLUDE_NOTICE);
  return BROKEN_INCLUDE_NOTICE;
}

async function expandTag(
  db: Db, access: Record<string, unknown>, memo: IncludeReadMemo, opts: SpliceOptions,
  tag: IncludeTag, includerMemoryId: string, trail: ReadonlySet<string>, level: number,
): Promise<string> {
  // #40: every expansion is charged first, before depth, cycle or any lookup, so an
  // empty-leaf fan-out (which serves no bytes) is still bounded.
  opts.budget?.chargeExpansion();
  if (level > MAX_RESOLVE_DEPTH) return unresolved(opts);
  let memoryId = includerMemoryId;
  let loc = tag.target;
  let targetId: string | undefined;
  let prepaid = false;
  if (tag.kind === 'urn') {
    let identity = memo.targetIdentityByUrn.get(tag.target);
    if (!identity) {
      // #40: the identity query AND the target lookup are charged here, before
      // anything depends on what the identity finds. A missing node, a foreign one this read may not follow, an
      // unreadable one and a readable one then cost the same, so the lookup bound is no existence oracle.
      opts.budget?.chargeLookup(2);
      prepaid = true;
      identity = includeUrnTarget(db, tag.target);
      memo.targetIdentityByUrn.set(tag.target, identity);
    }
    const resolved = await identity;
    if (!resolved) return unresolved(opts);
    if (resolved.memoryId !== includerMemoryId && !opts.foreign &&
        !(opts.foreignReader && await opts.foreignReader(resolved.memoryId))) return unresolved(opts);
    memoryId = resolved.memoryId;
    loc = resolved.loc;
    targetId = resolved.id;
  }
  const target = await lookupTarget(db, access, memo, memoryId, loc, targetId, opts.budget, prepaid);
  if (!target || trail.has(target.id)) return unresolved(opts);
  const settings = effectiveIncludeSettings(tag.settings);
  const selected = await selectIncludeRevision(db, memo, target, settings, opts.budget);
  if (!selected) return unresolved(opts);
  if (!settings.approved && !settings.signed && settings.rev === undefined && target.content == null) return '';
  // #9015 (QAIS = A): a literal node's text is placed exactly as stored. Its own tags are not followed, and with
  // `literalBodies` its text is held out of the render that follows.
  if (isIncludeLiteralNode(target)) return placeLiteralBody(opts, selected.text);
  // Rendered per traversal: this node's ancestors and depth travel with it.
  return spliceWithin(db, access, memo, opts, selected.text, target.memoryId, new Set([...trail, target.id]), level + 1);
}

async function spliceWithin(
  db: Db, access: Record<string, unknown>, memo: IncludeReadMemo, opts: SpliceOptions,
  content: string, memoryId: string, trail: ReadonlySet<string>, level: number,
): Promise<string> {
  const guard = opts.literalGuard;
  // The guard must be absent from every text it will be restored out of, whether or not that text has a tag.
  if (guard && content.includes(guard)) throw new LiteralGuardCollision();
  if (opts.literalBodies && content.includes(opts.literalBodies.guard)) throw new LiteralGuardCollision();
  // #40: every piece of text that reaches the output is charged where it is appended, as UTF-8 and
  // before anything is assembled or parsed. A nested result is made of its own charged pieces, so
  // it is not charged again; each repetition of a target (a diamond) is charged once per tag.
  if (!content.includes('{{>')) {
    opts.budget?.chargeSpliced(content);
    return content;
  }
  // #40: the text is masked once, and the bounded parse runs first, so a text with more tags than the
  // expansions left refuses before anything else walks its tags. Literal tags are found after the parse.
  const masked = maskCode(content);
  let literal: Array<{ index: number; raw: string }> = [];
  // Copy `content[from, to)`, guarding the opener of each literal tag inside it.
  const copy = (from: number, to: number): string => {
    let text = '';
    let at = from;
    for (const l of literal) {
      if (l.index < from || l.index >= to) continue;
      text += content.slice(at, l.index) + guard + content.slice(l.index + 3, l.index + l.raw.length);
      at = l.index + l.raw.length;
    }
    return text + content.slice(at, to);
  };
  let tags: Array<IncludeTag & { index: number }>;
  try {
    // #40: every tag located here is expanded, and each expansion is charged, so the
    // parse builds no more tags than the expansions still allowed. One more refuses before it is built.
    tags = locateIncludeTags(content, opts.budget?.remainingExpansions(), masked);
  } catch (e) {
    if (e instanceof TooManyIncludeTags) throw new ContentResolutionLimitError('expansions');
    if (e instanceof IncludeSyntaxError) { // a stored malformed tag renders as it always did
      if (guard) literal = locateLiteralIncludeTags(content, masked);
      const text = copy(0, content.length);
      opts.budget?.chargeSpliced(text);
      return text;
    }
    throw e;
  }
  if (guard) literal = locateLiteralIncludeTags(content, masked);
  const literalText = (from: number, to: number): string => {
    const text = copy(from, to);
    opts.budget?.chargeSpliced(text);
    return text;
  };
  let out = '';
  let cursor = 0;
  for (const tag of tags) {
    out += literalText(cursor, tag.index);
    out += await expandTag(db, access, memo, opts, tag, memoryId, trail, level);
    cursor = tag.index + tag.raw.length;
  }
  return out + literalText(cursor, content.length);
}

/**
 * Replace every include tag in `content` with the target's stored text, read
 * with `access` (the reader's own filter, cor:dmo:150:04) and nested up to
 * `MAX_RESOLVE_DEPTH`. A target that is missing, deleted, unreadable,
 * undecryptable, on the way back to an ancestor, or past the cap becomes
 * `BROKEN_INCLUDE_NOTICE`, and the rest of the text still resolves. Writes nothing.
 * `nodeId` is the includer, so a cycle through it is caught at its first repeat.
 */
export async function spliceIncludes(
  db: Db, access: Record<string, unknown>, content: string, includer: { id?: string; memoryId: string },
  opts: SpliceOptions = {},
): Promise<string> {
  const budget = opts.budget ?? new ResolutionBudget();
  // The root text is loaded text like every text an include loads (hadron-internal#42): charged before it is
  // masked or its tags are located, so that work is bounded by the loaded limit. async, so a refusal rejects.
  budget.chargeLoaded(content);
  return spliceWithin(
    db, access, opts.memo ?? new IncludeReadMemo(), { ...opts, budget }, content, includer.memoryId,
    new Set(includer.id ? [includer.id] : []), 1,
  );
}
