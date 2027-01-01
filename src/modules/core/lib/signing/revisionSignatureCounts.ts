/**
 * #2973 PR1 (cor:dmo:130:09, cor:agt:040:10 R35; Q-E per cor:dmo:130:09 r8) — does revision `revision` of node
 * `nodeId` carry a signature that COUNTS? The per-revision predicate the signed serve selection walks and the include
 * `signed` setting asks.
 *
 * Four legs, all of which must hold for SOME one `NodeSignature` row on the node:
 *
 * - **Coverage** (cor:dmo:130:09): the signature's revision ≤ N, and no revision in [its revision, N] changed the
 *   title, abstract or content — the signature's OWN revision included. This is judged from the REVISION HISTORY —
 *   each covered revision's snapshot (the live row while it is still the live revision's own witness) must still
 *   exist and hash to the signature's own approval hash — never from the live `content_changed_at` marker
 *   (`loadSignatureStatuses` judges that; a later edit must not turn an earlier signature into EARLIER for every
 *   revision). A missing witness fails CLOSED: a deleted snapshot is not evidence of "no change", so deleting the
 *   A→B step of an A→B→A history cannot revive coverage of the restored text. A restore is itself a change and never
 *   revives coverage (cor:dmo:130:04). Span witnesses may come from ANY memory (the #92963 ruling: a witness captured
 *   in another memory is complete-unchanged-HASH evidence, not a content change) — a hash is compared against a hash
 *   already in the serve's own data, so no text crosses memories.
 * - **State (C2)**: re-verified now, on the DB signing clock (`hadron_signing_now()`, the same clock
 *   `loadSignatureStatuses` judges windows by; #3746's `hadron_passkey_now()` is the registration and lifecycle-stamp
 *   clock). The verdict is `deriveSignatureState`'s window logic with "changed" judged per revision above, so: pending
 *   until its first-key window ends normally, cancelled / invalid / not-applicable (an encrypted memory) never, and a
 *   passkey revoked after signing — outside the first-key window — does not stop it counting (cor:dmo:130:04).
 * - **Signer eligibility (C1, Q-E): the ceremony stamp** — judged WHEN THE SIGNATURE WAS MADE, never re-checked now.
 *   The completed request (pins node/revision/hash) is necessary but not sufficient: a seeded row copies any static
 *   column, so the durable verdict is the `ceremony_stamp` HMAC under a retained registry key
 *   (`src/modules/core/lib/signing/stampKeys.ts`), written only by the real completion after its locked check that the
 *   signer may write the node's memory. A stamp absent (the pre-watermark rows) or unverified — unknown key id, tampered
 *   columns — fails closed and never counts. A signer who has since left still counts (their stamp still verifies):
 *   Q-E keeps eligibility an at-signing fact.
 * - **Memory binding (the #92963 fence)**: the memory at signing (the stamp's `stampMemoryId`, the durable
 *   capture-memory record: unprunable, HMAC-bound, impossible to seed) must be the node's current memory. A
 *   cross-memory move ends the old signature's counting (the ceremony judged the OLD memory's writers) and a move BACK
 *   restores it — EXACT counting parity (Xylon 6750288978): a snapshot captured in another memory is not itself a
 *   content change, so a metadata-only revision made elsewhere never blocks the restored count.
 *
 * **One rule for every node (#6153, the owner's ruling).** A signature means one thing wherever it is read: a person who
 * may write the node's memory signed this version of it. The predicate therefore takes no requirement: the signed
 * boot-prompt serve and an include's `signed` setting ask the same question and get the same answer. Until #6153 a
 * `compiled-boot-prompt` ask also demanded the stamp's MANAGER grade naming the memory's current Agent or App; in the
 * two memories that hold boot prompts (an Agent's system memory, an App's install memory) the write gate the ceremony
 * judges admits only whoever manages that Agent or App, so the grade repeated the gate, and it was removed (proof:
 * `src/composition/test/signerGateImpliesManager6153.test.ts`). Rows that carry a manager grade still verify (the stamp
 * tag covers the owner columns as written) and count like every other row.
 *
 * **The interval law (why a WALK must not re-judge every candidate from scratch).** Of the four legs only COVERAGE
 * mentions the asked revision N, and coverage is an interval: per signature, the revisions it covers are exactly
 * [its own revision, `coveredThrough`] — every leg below coverage (request eligibility, stamp, memory binding) and the state
 * verdict are facts about the signature row and the node, the same for every N. So the whole predicate for every
 * revision of one node is ONE bounded set of reads (node, signatures, their requests, the span snapshots from the
 * lowest signed revision up, the clock, the stamp keys), after which each candidate costs an in-memory
 * interval test. Judging candidates one at a time instead — the shape this module had before #3801's serve adoption
 * made it a walk input — re-ran that whole set (the span read growing with the candidate's number) per candidate:
 * a node pushed past the serve's scan ceiling, a thousand approved-but-unsigned candidates over one pre-watermark
 * signature row, cost ~7 s on dev hardware in the author's local reproduction (reproven as a P2028 there — the live
 * requests' own cause stays unclassified in the QA record, which retained no server diagnostics; either way the
 * budget dependency is what the interval law removes). The walk therefore takes `lazyRevisionSignatureCounts`;
 * `revisionSignatureCounts` stays for the single-revision ask (PR3's include) and answers from the same loader.
 * No leg of the load can THROW on a malformed or planted row — the stamp key answers null, the tag check and the
 * record verification answer false, everything else is a fail-closed `continue` — so evaluating a signature that
 * sits above every candidate the walk will ask about cannot reject the walk: the lazy verdict equals the single
 * ask's at every revision at or below the node's head.
 *
 * The predicate NEVER reads the deployment's surface policy: `PASSKEY_SIGNING_ENABLED` is G2's term and belongs to the
 * serve (`servingAppRequiresSignature`), which composes it with the organisation's switch. It reads nothing but the
 * node, its memory, its revision history, its signature records with their passkeys, their signing requests, and the
 * stamp-key registry.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { computeApprovalHash } from '../approvalHash.js';
import { deriveSignatureState } from './state.js';
import { signatureRecordVerifies } from './recordVerify.js';
import { stampTagMatches, stampVerificationKey } from './stampKeys.js';
import type { ApprovalReadMeter } from '../nodeApproval.js';

/** The read-only database surface needed by signature qualification, including transaction clients. */
export type SignatureDb = Pick<PrismaClient, 'node' | 'memory' | 'nodeRevision' | 'nodeSignature' | 'signingRequest' | 'stampSigningKey' | '$queryRaw'>;
type Db = SignatureDb;

interface SignatureReadOptions {
  /** Bind the verdict to the exact text the selector will return, rather than a later revision read. */
  content?: string;
  meter?: ApprovalReadMeter;
}

/** One revision's text, with the content boundary its row recorded at capture (#6235; null before the column). */
export interface CoverageWitness {
  name: string;
  abstract: string | null;
  content: string | null;
  contentRevSeq: number | null;
}

/** One counting signature's reach: the revisions it covers. */
interface CountingSpan {
  revision: number;
  covered: ReadonlySet<number>;
}

/**
 * #6235 (cor:dmo:130:09; re-gate comment 7727881038, acceptance 2) — the revisions a signature made at `signature.revision`
 * over `signature.approvalHash` COVERS, from `witnesses` (each revision's text: its snapshot, or the live row while no
 * snapshot holds its number), up to `ceiling` (null: every witness). Coverage only: none of the counting legs (request,
 * stamp, memory, state) is judged here, so pruning can ask whether a newer row carries a signature whatever its state
 * (cor:dmo:130:05; acceptance 5).
 *
 * A revision M is covered when M >= the signature's revision, M's text hashes to the signed hash, and either
 * - M's own content boundary says no content changed since the signature: `contentRevSeq <= signature.revision`. The
 *   boundary is the node's, captured with the row, so no other row is needed and pruning an older row (the signed one
 *   included) never ends coverage; or
 * - M has no usable boundary (a row captured before the column, or a value above its own number) and every revision
 *   from the signature's own up to M still has a witness hashing to the signed hash: the gap-free walk, as before.
 *   A missing witness ends that walk (a deleted row is not evidence of "no change").
 * A usable boundary that says the text changed after the signature refuses M even when the walk would reach it, and
 * a witness between the signature's revision and M that is present but does not hash to the signed hash refuses M
 * whatever M's boundary says: a stored row contradicting the signature (an altered row, the signature's own included,
 * Bob P2-D) is never outvoted. Only an ABSENT row (pruned or deleted) is passed over, and only by the boundary.
 */
export function revisionsCoveredBy(
  signature: { revision: number; approvalHash: string },
  witnesses: ReadonlyMap<number, CoverageWitness>,
  ceiling: number | null,
): Set<number> {
  const covered = new Set<number>();
  const hashOf = (f: CoverageWitness) => computeApprovalHash({ title: f.name, abstract: f.abstract, content: f.content });
  const boundaryOf = (f: CoverageWitness, revNo: number) =>
    f.contentRevSeq != null && f.contentRevSeq <= revNo ? f.contentRevSeq : null;
  let walkEnd = signature.revision - 1;
  for (let r = signature.revision; ceiling == null || r <= ceiling; r++) {
    const f = witnesses.get(r);
    if (!f || hashOf(f) !== signature.approvalHash) break;
    walkEnd = r;
  }
  // The first present witness at or above the signature's revision that contradicts it: nothing from there on is covered.
  let contradicted = Number.POSITIVE_INFINITY;
  for (const [revNo, f] of witnesses) {
    if (revNo >= signature.revision && revNo < contradicted && hashOf(f) !== signature.approvalHash) contradicted = revNo;
  }
  for (const [revNo, f] of witnesses) {
    if (revNo < signature.revision || revNo >= contradicted || (ceiling != null && revNo > ceiling)) continue;
    const boundary = boundaryOf(f, revNo);
    if (boundary != null ? boundary > signature.revision : revNo > walkEnd) continue;
    covered.add(revNo);
  }
  return covered;
}

/**
 * Every counting signature of the node, as intervals — the one evaluation both exported predicates answer from. The
 * legs run in the order the per-candidate form ran them (request eligibility, stamp, memory binding, coverage, state), each
 * fail-closed `continue` unchanged; only coverage's shape moved: instead of a yes/no at one asked revision it walks
 * the witness run upward ONCE and records where it ends. `askCeiling` bounds both the signatures considered (one
 * above the asked revision cannot count there — today's `revision: { lte: revision }` filter) and the coverage walk
 * (the single-revision ask must not read beyond its own ask); `null` — a walk's factory — lets the interval run to
 * its natural end (a missing or differing witness, the live row's own number passed), reading the span to the
 * node's HEAD. That can exceed one per-candidate call read at the newest CANDIDATE when unapproved draft revisions
 * sit above it (their rows come along, content columns included) — but it is ONE read where the per-candidate form
 * paid one PER CANDIDATE, each as large, so the total stays far below it (Bob P3-1, BLIND delta at f22b3340). Pure
 * read; `db` may be a transaction client. A node that no longer exists, or an encrypted memory, counts nothing
 * (cor:dmo:120:00 mirror: no hash-dependent work is done on an encrypted node's records at all).
 */
async function countingSignatureSpans(
  db: Db,
  nodeId: string,
  askCeiling: number | null,
  /** #2973 PR2: when given, a signature that would count but for its first-key window (state PENDING) is recorded here. */
  pendingOut?: CountingSpan[],
  options: SignatureReadOptions = {},
): Promise<CountingSpan[]> {
  const { meter } = options;
  // No present-day eligibility re-derivation: the at-signing stamp is the verdict, the same for every node (#6153).
  meter?.chargeLookup();
  const node = await db.node.findUnique({
    where: { id: nodeId },
    select: { revSeq: true, contentRevSeq: true, name: true, abstract: true, content: true, memoryId: true, memory: { select: { isEncrypted: true } } },
  });
  if (!node || node.memory.isEncrypted) return [];
  meter?.chargeLoaded(node.name); meter?.chargeLoaded(node.abstract); meter?.chargeLoaded(node.content);

  meter?.chargeLookup();
  const all = await db.nodeSignature.findMany({
    where: { nodeId },
    include: { passkey: { select: { credentialId: true, publicKey: true, revokedAt: true, windowEndsAt: true, windowEndedAt: true, windowOutcome: true } } },
  });
  if (all.length === 0) return [];
  const signatures = askCeiling == null ? all : all.filter((s) => s.revision <= askCeiling);
  if (signatures.length === 0) return [];

  // The ceremony's verdict for each signature's request, read once: a request the ceremony completed, pinning this
  // node at this revision and this hash. A request still open, or ended any other way (withdrawn, declined, expired,
  // stale), is not a completed signing — necessary, not sufficient: the stamp below is the signer-bound verdict.
  meter?.chargeLookup();
  const requests = await db.signingRequest.findMany({
    where: { id: { in: [...new Set(signatures.map((s) => s.signingRequestId))] } },
    select: { id: true, state: true, nodeId: true, revision: true, approvalHash: true },
  });
  const requestOf = new Map(requests.map((r) => [r.id, r]));

  meter?.chargeLookup();
  const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`;

  // One registry read (a query plus an AES-GCM unwrap) per DISTINCT key id this node's signatures
  // name, not one per signature (Bob item 6, delta review of deef730133): a node signed across a
  // generation change names two ids however many signatures it carries. The cache lives for this
  // call only — the registry is small and a rotation between calls must be seen afresh.
  const stampKeys = new Map<number, Buffer | null>();
  const stampKeyOf = async (keyId: number): Promise<Buffer | null> => {
    if (!stampKeys.has(keyId)) {
      meter?.chargeLookup();
      stampKeys.set(keyId, await stampVerificationKey(db, keyId));
    }
    return stampKeys.get(keyId) ?? null;
  };

  // Phase 1 — ELIGIBILITY, judged before any witness is read (#3826): no input of these legs consumes a snapshot field,
  // so a signature the ceremony never made eligible costs no history read at all, and the witness read below starts at
  // the lowest signature that survives, not the lowest candidate. Same legs, same order, each fail-closed `continue`
  // unchanged: only WHEN the snapshots are read moved, never what counts.
  const eligible: typeof signatures = [];
  for (const sig of signatures) {
    // Eligibility (C1 / Q-E): the ceremony's durable verdict only, never a present-day re-derivation.
    const req = requestOf.get(sig.signingRequestId);
    if (!req || req.state !== 'completed' || req.nodeId !== nodeId || req.revision !== sig.revision || req.approvalHash !== sig.approvalHash) continue;

    // The stamp: present, and verifying under the retained key it names, over the row's own identity fields plus the
    // attested columns beside it (a tampered column breaks the tag; the rows are append-only, so this catches seeds).
    // Unknown or undecryptable key ids fail closed. Pre-watermark rows (all stamp columns NULL) fail closed here.
    if (sig.ceremonyStamp == null || sig.stampKeyId == null || sig.stampMemoryId == null) continue;
    const stampKey = await stampKeyOf(sig.stampKeyId);
    if (stampKey == null) continue;
    const stampInputOk = stampTagMatches(stampKey, {
      keyId: sig.stampKeyId,
      nodeId: sig.nodeId,
      signingRequestId: sig.signingRequestId,
      signerId: sig.signerId,
      credentialId: Buffer.from(sig.passkey.credentialId),
      revision: sig.revision,
      approvalHash: sig.approvalHash,
      memoryId: sig.stampMemoryId,
      ownerKind: sig.stampOwnerKind as 'AGENT' | 'APP' | null,
      ownerId: sig.stampOwnerId,
    }, Buffer.from(sig.ceremonyStamp));
    if (!stampInputOk) continue;

    // The #92963 fence: the memory at signing is the node's current memory — the signer was judged a writer of THIS
    // memory, never of a different one before a move. The stamp's `stampMemoryId` carries the capture-memory binding
    // ALONE — durable and HMAC-bound, so a pruned history cannot weaken it and a metadata-only revision captured in
    // another memory cannot trip it (exact counting parity; no extra NOT_SIGNED refusal). The owner columns are read
    // only by the tag above (#6153: no owner is asked of any signature).
    if (sig.stampMemoryId !== node.memoryId) continue;

    eligible.push(sig);
  }
  if (eligible.length === 0) return [];

  // The span evidence, read once for every revision any ELIGIBLE signature must be judged over: the newest snapshot
  // at each number (by id, as every other revision read resolves duplicates), whichever memory captured it — only a
  // HASH is compared against a hash already in the serve's own data, so a snapshot captured in another memory is an
  // honest witness here without any text crossing memories (and, per the fence ruling above, without its capture
  // memory ever counting against the signature).
  // A loop, not Math.min(...spread): a node with more signatures than the engine's argument cap must not
  // RangeError the serve (Bob old-7, delta review of 77c9fda85b).
  let lowestSigned = Number.MAX_SAFE_INTEGER;
  for (const s of eligible) if (s.revision < lowestSigned) lowestSigned = s.revision;
  meter?.chargeLookup();
  const snapshots = await db.nodeRevision.findMany({
    where: askCeiling == null
      ? { nodeId, revNo: { gte: lowestSigned } }
      : { nodeId, revNo: { gte: lowestSigned, lte: askCeiling } },
    orderBy: { id: 'desc' },
    select: { revNo: true, name: true, abstract: true, content: true, contentRevSeq: true },
  });
  const spanFields = new Map<number, CoverageWitness>();
  for (const s of snapshots) {
    meter?.chargeLoaded(s.name); meter?.chargeLoaded(s.abstract); meter?.chargeLoaded(s.content);
    if (s.revNo != null && !spanFields.has(s.revNo)) spanFields.set(s.revNo, { name: s.name, abstract: s.abstract, content: s.content, contentRevSeq: s.contentRevSeq });
  }
  // The live row is revision `revSeq`'s own witness while no snapshot holds its number.
  if (!spanFields.has(node.revSeq) && (askCeiling == null || node.revSeq <= askCeiling)) {
    spanFields.set(node.revSeq, { name: node.name, abstract: node.abstract, content: node.content, contentRevSeq: node.contentRevSeq });
  }
  // The caller already captured the served text. A changed/deleted/replaced witness must not sign different bytes.
  if (options.content !== undefined && askCeiling != null) {
    const fields = spanFields.get(askCeiling) ?? (askCeiling === node.revSeq ? node : null);
    if (!fields || (fields.content ?? '') !== options.content) return [];
  }

  // Phase 2 — coverage and state, per eligible signature.
  const spans: CountingSpan[] = [];
  for (const sig of eligible) {
    // Coverage (cor:dmo:130:09), by `revisionsCoveredBy` (#6235): each revision's own content boundary where its row
    // records one, the gap-free witness walk from the signature's own revision where it does not. Every covered
    // revision's text is re-hashed against the signed hash, the signature's own included, NOT trusted on the
    // ceremony's at-signing attestation alone: that attested the text AS IT WAS THEN, while a witness row can be
    // rewritten after the fact (Bob P2-D, BLIND delta at 804d44cc). The request eligibility check above
    // (req.approvalHash === sig.approvalHash, stamp-HMAC-bound) still pins WHICH hash the ceremony attested. The live
    // row is revision `revSeq`'s own witness while no snapshot holds its number. `askCeiling` caps the reach only for
    // the single-revision ask, so it never reads past its question.
    const covered = revisionsCoveredBy(sig, spanFields, askCeiling);
    if (covered.size === 0) continue;

    // State (C2): re-verified on the signing clock. `contentChangedAt` is deliberately null — change is judged per
    // revision above, never from the live marker.
    const valid = await signatureRecordVerifies(
      {
        id: sig.id, nodeId: sig.nodeId, approvalHash: sig.approvalHash, payloadVersion: sig.payloadVersion, requestId: sig.signingRequestId,
        authenticatorData: Buffer.from(sig.authenticatorData), clientDataJson: Buffer.from(sig.clientDataJson), signature: Buffer.from(sig.signature),
      },
      { credentialId: Buffer.from(sig.passkey.credentialId), publicKey: Buffer.from(sig.passkey.publicKey), counter: 0n },
      // The record's own RP ID, never the current config: a domain change must not invalidate signatures made
      // before it (#10470).
      sig.rpId,
    );
    const state = deriveSignatureState({
      verifiedAt: sig.verifiedAt, valid, passkey: sig.passkey, contentChangedAt: null, memoryEncrypted: false, now,
    });
    if (state === 'CURRENT') spans.push({ revision: sig.revision, covered });
    else if (state === 'PENDING' && pendingOut) pendingOut.push({ revision: sig.revision, covered });
  }
  return spans;
}

function spanCovers(spans: CountingSpan[], revision: number): boolean {
  for (const s of spans) if (s.covered.has(revision)) return true;
  return false;
}

/**
 * True only when some signature on the node covers `revision`, re-verifies to a counting state now, was made
 * through a request the ceremony completed AND carries that ceremony's stamp, made in the node's current memory — the
 * durable at-signing verdict. The single-revision ask (PR3's include `signed` setting); a walk over many candidates of one
 * node takes `lazyRevisionSignatureCounts` instead, which answers every candidate from one set of reads. Pure read;
 * `db` may be a transaction client. A node that no longer exists, or an encrypted memory, counts nothing
 * (cor:dmo:120:00 mirror: no hash-dependent work is done on an encrypted node's records at all).
 */
export async function revisionSignatureCounts(
  db: Db,
  nodeId: string,
  revision: number,
  options?: SignatureReadOptions,
): Promise<boolean> {
  const spans = await countingSignatureSpans(db, nodeId, revision, undefined, options);
  return spanCovers(spans, revision);
}

/**
 * The same predicate for a WALK that will ask about MANY revisions of one node (the signed serve selection, #3801's
 * continued batches): one lazy evaluation — the reads happen on the first ask, never when no candidate turns out
 * approved enough to ask — and every candidate after that is an in-memory interval test, so a node pushed past the
 * serve's scan ceiling costs one span read, not one per candidate (the interval law in the module doc). The lazy
 * value lives for this ONE predicate: nothing is cached across serves, and a failed load is not kept (the next ask
 * retries — which is meaningful OUTSIDE a transaction; inside one a failed query has already aborted it and the
 * error simply propagates, Bob P3-5, BLIND delta at f22b3340). The spans and the signing clock are captured ONCE,
 * at the first ask: a signature row, a passkey or the registry changing between the walk's batches is seen by the
 * NEXT resolve, not the one in flight — the same race class the per-candidate form had between one candidate and
 * the next, and the only lock the serve holds is the node row's share lock (Bob Q2, delta review of 77c9fda85b);
 * no new window is opened, the old one is widened by at most one request. The verdict equals
 * `revisionSignatureCounts` at every revision at or below the node's head, where the walk's candidates live.
 */
export function lazyRevisionSignatureCounts(
  db: Db,
  nodeId: string,
  meter?: ApprovalReadMeter,
): (revision: number) => Promise<boolean> {
  let spans: Promise<CountingSpan[]> | null = null;
  return async (revision: number) => {
    if (spans == null) {
      const loading = countingSignatureSpans(db, nodeId, null, undefined, { meter });
      loading.catch(() => { if (spans === loading) spans = null; });
      spans = loading;
    }
    return spanCovers(await spans, revision);
  };
}

/**
 * #2973 PR2 (cor:agt:040:09, "signature pending") — the lazy predicate's companion for the switch PREVIEW: for a revision,
 * does a signature COUNT there, and if not, is one PENDING there (made with a first passkey still in its cooling-off
 * window, so it will count when the window ends normally; cor:dmo:130:04). One set of reads answers every ask, captured once,
 * exactly as `lazyRevisionSignatureCounts` does; the `counts` verdict equals it.
 */
export function lazyRevisionSignatureStatus(
  db: Db,
  nodeId: string,
): (revision: number) => Promise<{ counts: boolean; pending: boolean }> {
  let loaded: Promise<{ spans: CountingSpan[]; pending: CountingSpan[] }> | null = null;
  return async (revision: number) => {
    if (loaded == null) {
      const pending: CountingSpan[] = [];
      const loading = countingSignatureSpans(db, nodeId, null, pending).then((spans) => ({ spans, pending }));
      loading.catch(() => { if (loaded === loading) loaded = null; });
      loaded = loading;
    }
    const { spans, pending } = await loaded;
    return { counts: spanCovers(spans, revision), pending: spanCovers(pending, revision) };
  };
}
