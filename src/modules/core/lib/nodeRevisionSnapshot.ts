/**
 * Shared NodeRevision snapshot builder (#620).
 *
 * A NodeRevision is a hand-curated subset of Node columns captured at every
 * write site (spec cor:dmo:060:04) — upsertNode, searchReplaceInNodes,
 * moveNode, mergeNodes, restoreNodeRevision, amalit_update_node,
 * amalit_move_node, and mergeMemories. Before #620 each site assembled the
 * row literal by hand, which is exactly how new Node columns kept getting
 * silently dropped from history (the spec-031 lesson). Every site now goes
 * through `buildNodeRevisionSnapshot`, so adding a versioned field is a
 * one-place change (plus the restoreNodeRevision write-back).
 *
 * Editor capture (#620): `editedBy` holds ONLY a User.id. When no user is
 * known, whatever we do know about the principal goes to `editedByInfo`
 * ("github:<login>" / "email:<addr>" / "user:<id>" from AuthContext.clientId,
 * or "app:<App.id>" for App-key principals). The #88 `reason` rationale is
 * captured as `revLabel` — it previously squatted in `editedBy`.
 */

import { currentActor } from '../../../shared/lib/requestActor.js';
import { currentTaskUsed, NO_TASK_USED, type TaskUsedRecord } from '../../../shared/lib/taskUsedScope.js';
import { Prisma, type NodeAuthorshipKind } from '../../../generated/prisma/index.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { clearNodeAuthorship } from './nodeAuthorship.js';
import { normalizeRole } from './enforceNodeSchema.js';
import { isTaskRole, modernTaskKind } from './instructionRoles.js';
import { broughtForwardByFamily, isKeptRecordRole } from './ownedNodeFamilies.js';
import { computeApprovalHash } from './approvalHash.js';
import { carriedRecordOf, newestApprovedRevisionOf } from './nodeApproval.js';
import { revisionsCoveredBy, type CoverageWitness } from './signing/revisionSignatureCounts.js';
import { effectiveMaxRevCount } from './platformRevCap.js';
import { includeHistoryClient, type IncludeHistoryTransaction } from './includes/includeHistoryFence.js';
import { TRACKED_NODE_FIELDS } from './nodeTrackedFields.js';

/**
 * The curated subset of Node fields every snapshot captures. On encrypted
 * memories `content` / `abstract` / `data` are the AT-REST ciphertext,
 * deliberately (revisions store the at-rest form; spec 041).
 */
export interface SnapshotSourceNode {
  id: string;
  memoryId: string;
  loc: string;
  name: string;
  alias: string | null;
  description: string | null;
  abstract: string | null;
  abstractOriginHash: string | null;
  content: string | null;
  tags: unknown;
  nodeType: string;
  objectType: string | null;
  isLink: boolean;
  properties: Prisma.JsonValue | null;
  data: Prisma.JsonValue | null;
  seq: number | null;
  isRunnable: boolean | null;
  /** #1201 — Node.role at capture time; see the schema note on why it is curated. */
  role: string | null;
  llmModel: string | null;
  aiAgent: string | null;
  authorshipKind: NodeAuthorshipKind | null;
  authoredByTask: string | null;
  authoredByRevision: number | null;
  authoredByHuman: string | null;
  authoredAt: Date | null;
}

/** Editor identity split per #620 — see module doc. */
export interface SnapshotEditor {
  /** User.id when a user is known → NodeRevision.editedBy. */
  userId?: string | null;
  /** Fallback principal info when no user → NodeRevision.editedByInfo. */
  info?: string | null;
  /** #1610 — the Worker behind the edit → NodeRevision.editedByWorkerId. */
  workerId?: string | null;
  /** #1610 — the Agent behind the edit → NodeRevision.editedByAgentId. */
  agentId?: string | null;
  /** #6360 — the claim of the edit → NodeRevision.updatedUsing*. Absent for a server-authored reconcile. */
  taskUsed?: Readonly<TaskUsedRecord>;
}

/** #6360 — the running write's claim, for the revision row; absent when it made none. */
function claimedTask(): Pick<SnapshotEditor, 'taskUsed'> {
  const claim = currentTaskUsed();
  return claim === NO_TASK_USED ? {} : { taskUsed: claim };
}

/**
 * Derive the snapshot editor from an auth/resolver context. When a `userId`
 * is present it fully identifies the editor and `info` stays null (#620 —
 * the PK supersedes the OAuth identity string). Without one, whatever is
 * known is captured as info: `clientId` ("github:<login>" / "email:<addr>" /
 * "user:<id>") or, for App-key principals, "app:<App.id>".
 */
export function editorFromAuth(auth: {
  userId?: string | null;
  clientId?: string | null;
  appId?: string | null;
}): SnapshotEditor {
  // #1610: the Worker / Agent come from the request's validated binding
  // (requestActor.ts), never from `auth` fields a caller could shape.
  const actor = currentActor();
  return {
    userId: auth.userId ?? null,
    info: auth.userId
      ? null
      : auth.clientId ?? (auth.appId ? `app:${auth.appId}` : null),
    workerId: actor.workerId,
    agentId: actor.agentId,
    ...claimedTask(),
  };
}

/** Prisma Json columns reject bare null on write — map it to DbNull. */
export function jsonOrDbNull(v: Prisma.JsonValue | null | undefined) {
  return v == null ? Prisma.DbNull : (v as Prisma.InputJsonValue);
}

/**
 * Cap on `NodeRevision.revLabel` — a user-settable display label (same
 * rationale as USER_API_KEY_LABEL_MAX_LEN: the column is uncapped TEXT and a
 * label is not a document). The updateNodeRevision mutation rejects longer
 * input; the snapshot builder truncates (a long #88 `reason` must not abort
 * the edit that carries it).
 */
export const REV_LABEL_MAX_LEN = 500;

/**
 * Build the `data` payload for a `nodeRevision.create` call from the node's
 * PRE-edit state. `changes` names the fields the edit ABOUT to be applied
 * will modify (the delta between this snapshot and the state replacing it);
 * `revLabel` carries the caller-supplied #88 `reason` / revision label.
 */
export function buildNodeRevisionSnapshot(
  node: SnapshotSourceNode,
  editor: SnapshotEditor,
  opts?: { revLabel?: string | null; changes?: string[] },
) {
  return {
    nodeId: node.id,
    // Snapshot belongs to the memory the content lived in at capture (#602).
    memoryId: node.memoryId,
    loc: node.loc,
    name: node.name,
    alias: node.alias,
    description: node.description,
    abstract: node.abstract,
    abstractOriginHash: node.abstractOriginHash,
    content: node.content,
    tags: (node.tags ?? []) as string[],
    nodeType: node.nodeType,
    objectType: node.objectType,
    isLink: node.isLink,
    properties: jsonOrDbNull(node.properties),
    data: jsonOrDbNull(node.data),
    seq: node.seq,
    isRunnable: node.isRunnable,
    role: node.role,
    llmModel: node.llmModel,
    aiAgent: node.aiAgent,
    authorshipKind: node.authorshipKind,
    authoredByTask: node.authoredByTask,
    authoredByRevision: node.authoredByRevision,
    authoredByHuman: node.authoredByHuman,
    authoredAt: node.authoredAt,
    editedBy: editor.userId ?? null,
    editedByInfo: editor.userId ? null : editor.info ?? null,
    editedByWorkerId: editor.workerId ?? null,
    editedByAgentId: editor.agentId ?? null,
    ...(editor.taskUsed ?? NO_TASK_USED),
    revLabel: opts?.revLabel != null ? opts.revLabel.slice(0, REV_LABEL_MAX_LEN) : null,
    changes: opts?.changes ?? [],
    createdBy: editor.userId ?? editor.info ?? null,
  };
}

/**
 * Column default for `Memory.maxRevCount` (#621) — the per-node cap on
 * retained NodeRevision rows. Also the fallback when the snapshot's memory row
 * can't be read (defensive; every snapshot stamps a real memoryId).
 */
export const DEFAULT_MAX_REV_COUNT = 10;

/**
 * #1323 — internal fingerprint of every AT-REST field NodeRevision captures.
 *
 * This is intentionally not Node.contentHash (external-producer provenance)
 * or the skill artifact hash. PostgreSQL owns the canonical encoding through
 * `hadron_node_revision_state_hash(nodes)`: JSON/array formatting differs
 * between runtimes, so both reconciliation and sanctioned writers ask the DB
 * for the fingerprint rather than trying to duplicate it in JavaScript.
 *
 * The column retains its original `revisionContentHash` name because it is an
 * internal implementation detail introduced in the same unreleased change;
 * semantically it now covers the complete curated revision state.
 */
export async function computeRevisionStateHash(
  db: Pick<PrismaClient, '$queryRaw'>,
  nodeId: string,
): Promise<string | null> {
  const [row] = await db.$queryRaw<Array<{ hash: string }>>`
    SELECT hadron_node_revision_state_hash(n) AS hash
    FROM nodes n
    WHERE n.id = ${nodeId}
  `;
  return row?.hash ?? null;
}

/**
 * Value a sanctioned writer assigns to request a fingerprint refresh. The DB
 * trigger replaces it with the canonical hash of NEW before the row is stored.
 * A bypass writer does not touch the marker, so its tracked-field change leaves
 * the old hash behind and is detectable on the next exposed read.
 */
export function revisionStateHashRefreshMarker(): string {
  return 'refresh';
}

/** `NodeRevision.editedByInfo` of a server-authored drift reconcile — one spelling for writer and reader. */
export const RECONCILE_EDITOR_INFO = 'system:revision-reconcile';

/** #2063 caller cut: a reconciliation read must carry the outer fence's live context.
 * Existing writer callers are migrated in later cuts; this entry has no raw-client fallback.
 */
export async function reconcileNodeWithIncludeHistory(
  history: IncludeHistoryTransaction,
  nodeId: string,
  opts: { expectedMemoryId: string },
): Promise<number | null> {
  return ensureCurrentNodeRevisionInTransaction(includeHistoryClient(history), nodeId, opts);
}

/**
 * Row-lock and reconcile one node inside the caller's transaction. Callers that
 * render or hash node fields use this and then re-read those fields in the SAME
 * transaction: the row lock prevents a writer from pairing revision N+1 with
 * the body from the earlier, pre-lock query.
 */
export async function ensureCurrentNodeRevisionInTransaction(
  tx: Prisma.TransactionClient,
  nodeId: string,
  opts: {
    /**
     * REQUIRED: the memory the caller AUTHORIZED this node in. A READ that selected the
     * node in one memory must never reconcile it after a concurrent relocation
     * into another — that would write a revision (and possibly prune history)
     * in a tenant the reader may not even see (@codex P1, PR #1339). When the
     * locked row is elsewhere this returns null WITHOUT writing; the caller
     * treats it as not found.
     */
    expectedMemoryId: string;
  },
): Promise<number | null> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "nodes" WHERE "id" = ${nodeId} FOR UPDATE`;
  if (locked.length === 0) return null;
  const node = await tx.node.findUnique({ where: { id: nodeId } });
  if (!node) return null;
  if (node.memoryId !== opts.expectedMemoryId) return null;

  const actual = await computeRevisionStateHash(tx, node.id);
  if (actual == null) return null;
  if (node.revisionContentHash === actual) return node.revSeq;
  if (node.revisionContentHash == null) {
    await tx.node.update({
      where: { id: node.id },
      data: { revisionContentHash: actual },
    });
    return node.revSeq;
  }

  await createNodeRevision(
    tx,
    buildNodeRevisionSnapshot(
      // The old authored content is already gone: an out-of-band writer
      // changed the live row without a predecessor snapshot. The reconciled
      // state cannot truthfully inherit its old task/human stamp, either in
      // this new revision or on the live row. Known structural writers keep
      // their stamp by refreshing the fingerprint in their own transaction.
      { ...node, ...clearNodeAuthorship() },
      { userId: null, info: RECONCILE_EDITOR_INFO },
      {
        revLabel: 'Reconciled state changed outside a revisioned writer (#1323)',
        changes: [],
      },
    ),
  );
  await tx.node.update({
    where: { id: node.id },
    // The fingerprint computed above included the stale stamp. Recompute it
    // from the cleared live state, or the next read sees a second false drift.
    data: {
      ...clearNodeAuthorship(),
      revisionContentHash: revisionStateHashRefreshMarker(),
      // #1611: an approval that still claims the text, but whose hash the found
      // text no longer matches, was changed outside the revision system. The
      // reconcile is not a supported content change, so it does not move the
      // boundary by itself; do it here so the approval reads as no longer
      // covering the text (never APPROVED) while verify, which also reads this
      // reconcile snapshot, keeps reporting TAMPERED.
      // #6235 (cor:dmo:130:09): the same for a signature whose boundary says the text is unchanged since it was
      // made: once rows carry the boundary, coverage reads it instead of walking the history, so a text changed and
      // changed back outside the platform must move it or the restored text would read as covered again.
      ...(await approvalContradictedBy(tx, node) || await signatureContradictedBy(tx, node)
        ? { contentRevSeq: node.revSeq + 1 } : {}),
    },
  });
  return node.revSeq + 1;
}

/**
 * #6235 — whether a signature on `node` still claims its text by the content boundary (made at or after the last
 * content change, `contentRevSeq <= revision`) yet the text hashes differently: the text was changed outside the
 * revision system. An encrypted memory has no signature coverage to contradict.
 */
async function signatureContradictedBy(
  tx: Prisma.TransactionClient,
  node: { id: string; memoryId: string; name: string; abstract: string | null; content: string | null; revSeq: number; contentRevSeq: number },
): Promise<boolean> {
  const claiming = await tx.nodeSignature.findMany({
    where: { nodeId: node.id, revision: { gte: node.contentRevSeq, lte: node.revSeq } },
    select: { approvalHash: true },
  });
  if (claiming.length === 0) return false;
  const memory = await tx.memory.findUnique({ where: { id: node.memoryId }, select: { isEncrypted: true } });
  if (!memory || memory.isEncrypted) return false;
  const hash = computeApprovalHash({ title: node.name, abstract: node.abstract, content: node.content });
  return claiming.some((s) => s.approvalHash !== hash);
}

/**
 * Whether `node` holds an approval that still claims its text (#1611) yet the
 * text hashes differently. An encrypted memory has no approvals to contradict.
 */
async function approvalContradictedBy(
  tx: Prisma.TransactionClient,
  node: { memoryId: string; name: string; abstract: string | null; content: string | null; approvedRevNo: number | null; approvalHash: string | null; contentRevSeq: number },
): Promise<boolean> {
  if (node.approvedRevNo == null || node.approvalHash == null || node.contentRevSeq > node.approvedRevNo) return false;
  const memory = await tx.memory.findUnique({ where: { id: node.memoryId }, select: { isEncrypted: true } });
  if (!memory || memory.isEncrypted) return false;
  return computeApprovalHash({ title: node.name, abstract: node.abstract, content: node.content }) !== node.approvalHash;
}

/** The live node's approval columns (#1591), with the content boundary that says whether the approval still stands (#1611). */
const NODE_APPROVAL_SELECT = {
  approvedRevNo: true,
  approvedBy: true,
  approvedByInfo: true,
  approvedAt: true,
  approvalHash: true,
  contentRevSeq: true,
} as const;

interface NodeApprovalColumns {
  approvedRevNo: number | null;
  approvedBy: string | null;
  approvedByInfo: string | null;
  approvedAt: Date | null;
  approvalHash: string | null;
  contentRevSeq: number;
}

/**
 * #1591, #5481 — the approval a snapshot of revision `revNo` carries. A revision is approved only when its own row
 * carries an approval (`revisionApprovalOf`), so this is where an approval is recorded AT a revision:
 *
 * - the revision the approval was recorded at (`approvedRevNo === revNo`): the node's approval is copied as it is,
 *   as it always was (a hashless one too: an approval ended on encrypted entry keeps who, when and which revision);
 * - a LATER revision the approval was still in force at (#5481): the approval is copied with the revision it was
 *   recorded at (`approvedRevNo`), when no revision since the record changed the title, abstract or content. That is
 *   the node's own status rule (`contentRevSeq <= approvedRevNo`, #1611, cor:dmo:120:04) read at capture, before the
 *   edit that replaces this revision is applied. It is revision arithmetic, never a comparison of texts: a revision
 *   whose text merely equals an approved text gets nothing (Holger, 2026-11-28).
 *
 * `node` must be the node row as it is when this revision is captured, with the edit that replaces it not yet
 * applied. A caller that had already applied a content change would only make this copy nothing (the boundary has
 * moved), never too much. The reader re-checks that the row's text still hashes to what it carries.
 */
function approvalForSnapshot(node: NodeApprovalColumns | null, revNo: number) {
  if (!node || node.approvedRevNo == null) return {};
  const copied = {
    approvedBy: node.approvedBy,
    approvedByInfo: node.approvedByInfo,
    approvedAt: node.approvedAt,
    approvalHash: node.approvalHash,
  };
  if (node.approvedRevNo === revNo) return copied;
  const stillInForce = node.approvedRevNo < revNo
    && node.approvalHash != null && node.approvedAt != null
    && node.contentRevSeq <= node.approvedRevNo;
  return stillInForce ? { ...copied, approvedRevNo: node.approvedRevNo } : {};
}

/**
 * Create a NodeRevision and prune the node's history to `Memory.maxRevCount`
 * (#621), clamped by the platform cap (#5431, `platformRevCap.ts`). Every
 * revision-write site goes through here (not a bare `nodeRevision.create`) so
 * the cap is enforced in ONE place. After the insert, any revisions beyond the
 * newest effective cap for this node are deleted.
 *
 * `db` may be the base client or a transaction client (both satisfy the Pick).
 * The cap is read from the snapshot's memory — the memory the node lived in at
 * capture (#602); for a move that's the source memory, which is correct (the
 * pre-move history belonged there).
 */
export async function createNodeRevision(
  db: Pick<PrismaClient, 'nodeRevision' | 'memory' | 'node' | 'nodeSignature' | '$queryRaw'>,
  data: Prisma.NodeRevisionUncheckedCreateInput,
): Promise<void> {
  // #696/#1323: Node.revSeq names the LIVE state. Snapshot the pre-edit state
  // at its current number, then atomically advance the live row. The increment
  // remains the race-safe allocator; subtracting one from the returned value
  // gives the snapshot number. Skip when a guarded caller already claimed and
  // supplied the pre-edit number.
  let revNo = data.revNo ?? null;
  let approval: NodeApprovalColumns | null;
  if (revNo == null) {
    const bumped = await db.node.update({
      where: { id: data.nodeId },
      data: { revSeq: { increment: 1 } },
      select: { revSeq: true, ...NODE_APPROVAL_SELECT },
    });
    revNo = bumped.revSeq - 1;
    approval = bumped;
  } else {
    approval = await db.node.findUnique({ where: { id: data.nodeId }, select: NODE_APPROVAL_SELECT });
  }
  // #6235: the content boundary as it stood before this edit, so coverage of this row needs no other row (cor:dmo:130:09).
  // It is read from the live row, so a reconcile snapshot of text changed outside the platform stores the boundary
  // from BEFORE that drift beside the drifted text (SECOND F2 at e1193b8f). The boundary alone never proves coverage:
  // `revisionsCoveredBy` also requires the row's text to hash to the signed hash, which drifted text does not.
  await db.nodeRevision.create({
    data: { ...data, revNo, contentRevSeq: approval?.contentRevSeq ?? null, ...approvalForSnapshot(approval, revNo) },
  });

  // The cap is per (node, memory). A node MOVED across memories keeps its id
  // and carries revisions from each memory it lived in (moveNode snapshots the
  // SOURCE memory); maxRevCount lives on Memory. So this memory's cap must only
  // ever prune ITS OWN snapshots of the node — never another memory's retained
  // history (#621 review, Codex P2). A legacy NULL-memory snapshot has nothing
  // to scope to, so we skip pruning for it.
  const memoryId = data.memoryId;
  if (!memoryId) return;
  // #1641 §3.2 — a question's history is its audit trail, and its approvals
  // and signatures are revision-keyed: never pruned. The snapshot carries the
  // role at capture; a question's role never changes.
  const role = data.role !== undefined
    ? data.role
    : (await db.node.findUnique({ where: { id: data.nodeId }, select: { role: true } }))?.role;
  if (isKeptRecordRole(role)) return;

  // #5431: the platform cap clamps the memory's own.
  const max = effectiveMaxRevCount(
    (
      await db.memory.findUnique({
        where: { id: memoryId },
        select: { maxRevCount: true },
      })
    )?.maxRevCount ?? DEFAULT_MAX_REV_COUNT,
  );
  // Defensive: chk_memory_max_rev_count_positive enforces >= 1 at the DB.
  if (max < 1) return;

  // Cutoff = the `max`-th newest revision of this node in this memory
  // (createdAt desc, id as a deterministic tiebreak for same-ms rows). A single
  // range delete then removes everything older, so the prune stays O(1) in
  // query parameters even against a huge pre-cap / cap-lowered history — no
  // `id IN (…thousands…)` list that could blow the parameter limit (#621
  // review, Copilot).
  const cutoff = (
    await db.nodeRevision.findMany({
      where: { nodeId: data.nodeId, memoryId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: max - 1,
      take: 1,
      select: { id: true, createdAt: true },
    })
  )[0];
  if (!cutoff) return; // fewer than `max` rows for this memory → nothing to prune

  // Automatic pruning never removes a revision in the exempt set (see
  // revisionsExemptFromPruning); deliberate history clears still may.
  const exempt = [...(await revisionsExemptFromPruning(db, data.nodeId, memoryId))];
  await db.nodeRevision.deleteMany({
    where: {
      nodeId: data.nodeId,
      memoryId,
      AND: [
        { OR: [
          { createdAt: { lt: cutoff.createdAt } },
          { createdAt: cutoff.createdAt, id: { lt: cutoff.id } },
        ] },
        ...(exempt.length ? [{ OR: [{ revNo: null }, { revNo: { notIn: exempt } }] }] : []),
      ],
    },
  });
}

/**
 * The revision numbers of a node that automatic cap-pruning must keep: the ONE
 * seam every retention reason joins (#1838, #2063 replacement P4; #2047's
 * served revisions add their set here, never a second prune rule).
 *
 * - #1632 (cor:dmo:130:05, Holger #9901): a revision a signature was made on.
 * - #1838, #5481, #6235 (cor:dmo:060:04): for each approval record, ONE row: the
 *   newest row in this memory that carries it (#5481: the revision it was
 *   recorded at, or a later one it was carried forward to while the title,
 *   abstract and content stayed unchanged) and still hashes to it. Until a
 *   later row carries the record that is the revision it was recorded at, as
 *   before; once one does, D3 lets the older one go (Holger, 2026-12-07: "Older
 *   signed or approved revisions can be pruned, if there is a new revision
 *   matching that revision's configuration"; QEO A, 2026-12-08: the newer one
 *   carries at least the same approval). The record is identified by the
 *   revision it was recorded at, its time and its hash, never by text (#5481),
 *   and every row carrying it has the same title, abstract and content, so a
 *   pin on a pruned one reads the kept one (QEP B, `revisionCarryingPrunedApproval`).
 *   Older carriers are ordinary history, so non-content revisions under a
 *   standing approval do not pile up. An approval the newer row carries that the
 *   older did not is another record, with its own kept row (QEO A: extras do not
 *   matter).
 * - #2063, #5481 (hrn:node:hadronmemory.com:specs:cor:dmo:150:07): the newest
 *   approved revision, by the one approval predicate: the revision a serve
 *   and an `approved` include pick. Includes themselves add no retention
 *   exemption.
 * - #2047 (cor:dmo:150:07, cor:dmo:060:04): the compiled revision an open
 *   session or an unfinished run was served (`served_prompts`). Revision
 *   identity there is `Node.revSeq`, which is `NodeRevision.revNo`.
 *
 * Deliberate deletion (`deleteNodeRevision`, `clearNodeHistory`, restore) is
 * not governed by this and stays allowed. A legacy row with no revNo can carry
 * neither a signature nor a pinnable approval, so it is never in the set and
 * stays prunable.
 */
export async function revisionsExemptFromPruning(
  db: Pick<PrismaClient, 'nodeSignature' | 'nodeRevision' | 'node' | 'memory' | '$queryRaw'> | Prisma.TransactionClient,
  nodeId: string,
  memoryId: string,
): Promise<Set<number>> {
  const [signed, carriers, servedOpen, memory] = await Promise.all([
    db.nodeSignature.findMany({ where: { nodeId }, select: { revision: true, approvalHash: true } }),
    db.nodeRevision.findMany({
      where: { nodeId, memoryId, approvalHash: { not: null }, revNo: { not: null } },
      select: {
        revNo: true, name: true, abstract: true, content: true, contentRevSeq: true,
        approvedRevNo: true, approvedBy: true, approvedByInfo: true, approvedAt: true, approvalHash: true,
      },
    }),
    // #2047 (cor:dmo:150:07): the compiled revision an OPEN session or an unfinished run was served. A chat's record
    // retains nothing (the rule names sessions and runs), and an owner that has ended releases its own revision only.
    db.$queryRaw<Array<{ rev: number }>>`
      SELECT DISTINCT sp.served_rev_seq AS rev
      FROM served_prompts sp
      LEFT JOIN sessions s ON sp.kind = 'BIND' AND s.id = sp.session_id
      LEFT JOIN app_runs r ON sp.kind = 'RUN' AND r.id = sp.run_id
      WHERE sp.compiled_node_id = ${nodeId}
        AND ((sp.kind = 'BIND' AND s.id IS NOT NULL AND s.ended_at IS NULL)
          OR (sp.kind = 'RUN' AND r.status IN ('PENDING', 'RUNNING')))`,
    db.memory.findUnique({ where: { id: memoryId }, select: { isEncrypted: true } }),
  ]);
  // An encrypted memory judges no approval (NOT_APPLICABLE, cor:dmo:120:00 mirror) and hashes no sealed text, so D3
  // matches nothing there: each record keeps its own row, as before #6235.
  const sealed = memory?.isEncrypted !== false;
  const out = new Set<number>();
  // #6235: one row per approval record, the newest that carries it. A row whose text does not hash to its record (an
  // altered row, or one sealed by an encrypted memory) carries nothing (`revisionApprovalOf` reads it NOT_APPROVED), so
  // it never stands in for a genuine carrier; the record's own such row is kept as before, for the integrity check.
  // A carrier stands in for the record's own row only when it records a usable content boundary (BLIND F1 at
  // e1193b8f): every signature covering an older carrier then covers it by its own boundary (no content changed from
  // the signature through the record's revision to it), so no prune can end that coverage. A row captured before the
  // column could be covered only by the gap-free walk through the very rows this prune would remove, so while no
  // carrier with a boundary exists the record's own row stays, as before #6235 (or, if it is gone, the newest carrier).
  // The record's key is its revision, time and hash; the revision alone already identifies it (`approveNode` records
  // only while no approval holds, and one ends only when the text changes, which moves the revision; BLIND F3), so
  // `revisionCarryingPrunedApproval` finding it by revision is the same identity.
  const carrierOf = new Map<string, { standIn: number; own: boolean; newest: number; revision: number }>();
  for (const c of carriers) {
    const record = carriedRecordOf(c);
    if (!record || c.revNo == null) continue;
    if (sealed || computeApprovalHash({ title: c.name, abstract: c.abstract, content: c.content }) !== record.hash) {
      if (record.revision === c.revNo) out.add(c.revNo);
      continue;
    }
    const key = `${record.revision}\u0000${record.approvedAt.toISOString()}\u0000${record.hash}`;
    const k = carrierOf.get(key) ?? { standIn: -1, own: false, newest: -1, revision: record.revision };
    if (c.revNo === record.revision) k.own = true;
    if (c.revNo > k.newest) k.newest = c.revNo;
    if (c.revNo !== record.revision && c.contentRevSeq != null && c.contentRevSeq <= c.revNo && c.revNo > k.standIn) k.standIn = c.revNo;
    carrierOf.set(key, k);
  }
  for (const k of carrierOf.values()) out.add(k.standIn >= 0 ? k.standIn : k.own ? k.revision : k.newest);
  // #6235: a signed revision is kept until a newer stored row carries every signature and the approval it carries;
  // then that row is kept in its place (`newestSignatureMatch`). The history and each signature's coverage are read
  // once for every signed revision (BLIND F5 at e1193b8f), not once per revision.
  const always = new Set<number>(servedOpen.map((sv) => Number(sv.rev)));
  const signedRevisions = [...new Set(signed.map((s) => s.revision))];
  const matchable = sealed ? [] : signedRevisions.filter((revNo) => !always.has(revNo));
  const coverage = matchable.length ? await signatureCoverage(db, nodeId, signed) : null;
  for (const revNo of signedRevisions) {
    const match = coverage && matchable.includes(revNo) ? newestSignatureMatch(coverage, memoryId, revNo) : null;
    out.add(match ?? revNo);
  }
  for (const revNo of always) out.add(revNo);
  // #2751: absence, not a bounded qualification scan, can prove there is
  // nothing approved to retain. Check ALL hashed carriers for this node:
  // the memory-scoped exemption list above misses legacy NULL-memory rows.
  // Foreign/invalid carriers conservatively keep the existing full scan;
  // only revisionApprovalOf decides whether their evidence qualifies.
  // Use the caller's same locked write transaction for the live hash read.
  const [anyCarrier, live] = await Promise.all([
    db.nodeRevision.findFirst({ where: { nodeId, approvalHash: { not: null } }, select: { id: true } }),
    db.node.findUnique({ where: { id: nodeId }, select: { approvalHash: true } }),
  ]);
  if (!anyCarrier && live?.approvalHash == null) return out;
  // The serving helper's default scan cap is an answer budget, not permission
  // to prune an older qualifying revision. Examine the entire retained set
  // plus the live candidate here; keep exactly the helper's current/historical
  // qualification (including capture-memory and encryption boundaries).
  const retained = await db.nodeRevision.count({ where: { nodeId, revNo: { not: null } } });
  const newest = await newestApprovedRevisionOf(db, nodeId, retained + 1);
  if (newest.found) out.add(newest.found.revNo);
  return out;
}

/** The node's history from its lowest signature up, and each signature's coverage of it, read once per prune. */
interface SignatureCoverage {
  byNumber: Map<number, { revNo: number | null; memoryId: string | null; name: string; abstract: string | null; content: string | null;
    contentRevSeq: number | null; approvedRevNo: number | null; approvedBy: string | null; approvedByInfo: string | null;
    approvedAt: Date | null; approvalHash: string | null }>;
  signatures: Array<{ revision: number; covered: Set<number> }>;
}

async function signatureCoverage(
  db: Pick<PrismaClient, 'nodeRevision' | 'node'> | Prisma.TransactionClient,
  nodeId: string,
  signatures: ReadonlyArray<{ revision: number; approvalHash: string }>,
): Promise<SignatureCoverage> {
  let lowest = Number.POSITIVE_INFINITY;
  for (const s of signatures) if (s.revision < lowest) lowest = s.revision;
  const [rows, live] = await Promise.all([
    db.nodeRevision.findMany({
      where: { nodeId, revNo: { gte: lowest } },
      orderBy: { id: 'desc' },
      select: {
        revNo: true, memoryId: true, name: true, abstract: true, content: true, contentRevSeq: true,
        approvedRevNo: true, approvedBy: true, approvedByInfo: true, approvedAt: true, approvalHash: true,
      },
    }),
    db.node.findUnique({ where: { id: nodeId }, select: { revSeq: true, contentRevSeq: true, name: true, abstract: true, content: true } }),
  ]);
  // The newest row at each number, as every revision read resolves duplicates; witnesses from any memory.
  const byNumber: SignatureCoverage['byNumber'] = new Map();
  for (const r of rows) if (r.revNo != null && !byNumber.has(r.revNo)) byNumber.set(r.revNo, r);
  const witnesses = new Map<number, CoverageWitness>(byNumber);
  if (live && !witnesses.has(live.revSeq)) witnesses.set(live.revSeq, { ...live });
  return { byNumber, signatures: signatures.map((s) => ({ revision: s.revision, covered: revisionsCoveredBy(s, witnesses, null) })) };
}

/**
 * #6235 (D3; hrn:node:hadronmemory.com:specs:cor:dmo:060:04, cor:dmo:130:05, cor:dmo:130:09; QEN A, QEO A; re-gate
 * comment 7727881038, acceptance 4 and 5) — the stored row that keeps signed revision `revNo`'s place, or null when
 * none does and `revNo` itself stays. It is the NEWEST row of the node in this memory, above `revNo` (never the live
 * revision: it has no row to keep), that
 * - records a usable content boundary (a row captured before the column cannot stand in: its coverage would depend
 *   on the very rows this prune removes);
 * - has `revNo`'s title, abstract and content;
 * - is covered by every signature that covers `revNo`, the one made on it and any made earlier (QEN A: covering is
 *   carrying), judged on coverage alone, whatever the signature's state, never on the counting legs (cor:dmo:130:05);
 * - carries the approval record `revNo`'s row carries, if any: the same record (QEO A, by identity). Extra
 *   signatures and approvals on it do not matter.
 * Every signature covering `revNo` then covers the kept row by its own boundary, so its count and its record survive
 * the prune (acceptance 4). Once `revNo`'s row is gone its record cannot be read, and none is needed (BLIND F2 at
 * e1193b8f): a row a signature made on `revNo` covers has had no content change since `revNo`, so the approval
 * `revNo` carried (recorded at or before it) still held there and that row carries the same record. Pure.
 */
function newestSignatureMatch(coverage: SignatureCoverage, memoryId: string, revNo: number): number | null {
  const { byNumber } = coverage;
  const older = byNumber.get(revNo);
  if (older && (older.memoryId ?? memoryId) !== memoryId) return null;
  // Present: every signature that covers it. Already pruned (a match kept in its place earlier): the signatures made
  // on it, whose coverage of a row by that row's own boundary implies every earlier covering signature's too.
  const carriedBy = coverage.signatures
    .filter((s) => (older ? s.covered.has(revNo) : s.revision === revNo))
    .map((s) => s.covered);
  if (carriedBy.length === 0) return null;
  const olderRecord = older ? carriedRecordOf(older) : null;
  for (const m of [...byNumber.keys()].sort((a, b) => b - a)) {
    if (m <= revNo) break;
    const newer = byNumber.get(m)!;
    if ((newer.memoryId ?? memoryId) !== memoryId) continue;
    if (newer.contentRevSeq == null || newer.contentRevSeq > m) continue;
    if (older && (newer.name !== older.name || newer.abstract !== older.abstract || newer.content !== older.content)) continue;
    if (!carriedBy.every((covered) => covered.has(m))) continue;
    if (olderRecord) {
      const record = carriedRecordOf(newer);
      if (!record || record.revision !== olderRecord.revision || record.hash !== olderRecord.hash
        || record.approvedAt.getTime() !== olderRecord.approvedAt.getTime()) continue;
    }
    return m;
  }
  return null;
}

// The tracked and the authored node fields live in `nodeTrackedFields.ts`, which imports nothing at run time (#6153).
export { TRACKED_NODE_FIELDS, ATTRIBUTED_NODE_FIELDS } from './nodeTrackedFields.js';

/**
 * Key-order-insensitive JSON encoding: Postgres JSONB does not preserve
 * object key order, so a caller re-sending a stored object in its own key
 * order must still compare equal (arrays stay order-sensitive — element
 * order is data).
 */
function stableStringify(v: unknown): string {
  return JSON.stringify(v, (_key, val) =>
    val && typeof val === 'object' && !Array.isArray(val)
      ? Object.fromEntries(
          Object.entries(val as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : val,
  );
}

/** Structural equality — arrays/objects via stable JSON encoding. */
function fieldEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return a == null && b == null;
  if (typeof a === 'object' || typeof b === 'object') {
    return stableStringify(a) === stableStringify(b);
  }
  return false;
}

/**
 * Compute the `changes` list for a snapshot: the versioned fields the update
 * payload will actually modify. Only keys the caller SUPPLIED (value !==
 * undefined) are considered — omit-means-preserve, matching the update
 * contracts. On encrypted memories a supplied plaintext value is compared
 * against at-rest ciphertext and thus reads as changed; that over-report is
 * accepted (we cannot compare without decrypting, and the write happens
 * regardless).
 */
export function diffNodeChanges(
  existing: Partial<Record<(typeof TRACKED_NODE_FIELDS)[number], unknown>>,
  updates: Record<string, unknown>,
): string[] {
  const changed: string[] = [];
  for (const field of TRACKED_NODE_FIELDS) {
    if (!(field in updates) || updates[field] === undefined) continue;
    if (!fieldEquals(existing[field], updates[field])) changed.push(field);
  }
  return changed;
}

/** Whether two rows describe the same revisioned Node state. */
export function revisionStateMatches(
  left: Partial<SnapshotSourceNode>,
  right: Partial<SnapshotSourceNode>,
): boolean {
  if (left.id !== right.id) return false;
  return TRACKED_NODE_FIELDS.every((field) => fieldEquals(left[field], right[field]));
}

/**
 * The node fields a snapshot restores (restoreNodeRevision) — ONE home for
 * both the pre-restore `changes` diff and the write-back, so the field list
 * and the legacy sentinel can't drift between them (the spec-031 silent-drop
 * pattern). A NULL `nodeType` marks a pre-#620 LEGACY snapshot that never
 * captured the newer fields — restoring them would wipe live values to NULL,
 * so they are omitted entirely. Values are returned RAW (at-rest form); the
 * write site maps `properties`/`data` through jsonOrDbNull.
 */
export function restorableNodeFields(revision: {
  name: string;
  alias: string | null;
  description: string | null;
  abstract: string | null;
  abstractOriginHash: string | null;
  content: string | null;
  tags: unknown;
  nodeType: string | null;
  objectType: string | null;
  isLink: boolean | null;
  properties: Prisma.JsonValue | null;
  data: Prisma.JsonValue | null;
  seq: number | null;
  isRunnable: boolean | null;
  /** #1201 — Node.role at capture time; see the schema note on why it is curated. */
  role: string | null;
  llmModel: string | null;
  aiAgent: string | null;
  authorshipKind: NodeAuthorshipKind | null;
  authoredByTask: string | null;
  authoredByRevision: number | null;
  authoredByHuman: string | null;
  authoredAt: Date | null;
}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: revision.name,
    alias: revision.alias,
    description: revision.description,
    abstract: revision.abstract,
    abstractOriginHash: revision.abstractOriginHash,
    content: revision.content,
    tags: (revision.tags ?? []) as string[],
  };
  if (revision.nodeType == null) return base;
  // #5453: a revision captured before a family a module above owns renamed its node type or roles holds the old
  // spelling. History rows are left as they were captured; a restore writes today's kind, which the family states
  // (`broughtForward`, core/needs.ts), so no restore brings a retired type or role back.
  // #5485: and the role `role-task` becomes `task.role`, a runnable node with no role `task`. The node type is not
  // remapped here (no placement is known); a task role never goes onto a row that is not runnable.
  const mapped = modernTaskKind(broughtForwardByFamily({ nodeType: revision.nodeType, role: revision.role }), { isRunnable: revision.isRunnable });
  const kind = revision.isRunnable === true || !isTaskRole(mapped.role) ? mapped : { ...mapped, role: null };
  return {
    ...base,
    nodeType: kind.nodeType,
    objectType: revision.objectType,
    isLink: revision.isLink ?? false,
    properties: revision.properties,
    data: revision.data,
    seq: revision.seq,
    isRunnable: revision.isRunnable,
    // #1201 (@codex + @copilot, PR #1203). Captured but not restored is the
    // worst of both: restoring a pre-review snapshot would leave the live node
    // still marked `role: 'review'`, so the restore silently disagrees with the
    // revision it claims to reproduce. A field in the curated subset has to
    // round-trip both ways or it is decoration.
    // #1219: a historical '' (stored before the normalization) is the one
    // exception — restoring it RAW would resurrect a shape no write path can
    // produce anymore, so it restores as what it always meant: no role.
    role: normalizeRole(kind.role) ?? null,
    llmModel: revision.llmModel,
    aiAgent: revision.aiAgent,
    authorshipKind: revision.authorshipKind,
    authoredByTask: revision.authoredByTask,
    authoredByRevision: revision.authoredByRevision,
    authoredByHuman: revision.authoredByHuman,
    authoredAt: revision.authoredAt,
  };
}
