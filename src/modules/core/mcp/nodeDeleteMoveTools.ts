/**
 * `core`'s node removal and relocation over MCP: `amalit_delete_node` and `amalit_move_node` (#7499, PR 4 of 4: moved from
 * the composition's MCP server).
 *
 * What they asked of the modules above now goes through what `core` declares: the boot-prompt family's claim and the
 * question family's records through `ownedNodeFamilies` (`assertNoOwnerWrittenNodes`; `keptRecords` with the operations
 * `delete`, `rename` and `overwrite`), the Agent definition's authority lock through
 * `memoryAccessRules().writeAuthorityLocks.definition` (both ends of a move in one acquisition, as before), the usage record
 * through `nodesUsed`, the Git mirror of a committed move through `announceNodesMoved`. Each reaches the function the tool
 * called before. `mcpKeptRecordRefusals7499.test.ts` holds the three question refusals word for word.
 */
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { CHAT_SEQ_CONFLICT_MESSAGE, isChatSeqUniqueViolation } from '../../../shared/lib/prismaErrors.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { retryOnDeadlock } from '../../../shared/lib/serializableRetry.js';
import { MemoryWriteConflictError, mapDeadlockToMemoryWriteConflictError } from '../lib/memoryLockConflict.js';
import { UrnNotQualifiedError, assertFullyQualifiedUrn, splitNodeUrn } from '../../../shared/lib/urn.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { carriesNoPlatformRole } from '../../auth/lib/auth/platformRole.js';
import { ownerLimitCaller } from '../../auth/lib/ownerLimits/nodes.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { SHARE_TAKE_OUT_REFUSAL, isShareTakeOut } from '../lib/auth/granteeShareAccess.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import { assertRenameAuthoring, attestedAuthoring } from '../lib/authoringAttestation.js';
import { commentGovernedError } from '../lib/comments/index.js';
import { commentIdsAmong, hardDeleteThreadsOfTargets, softDeleteThreadsOfTargets } from '../lib/comments/lifecycle.js';
import { lockEdgeEndpointMemories } from '../lib/edgeEndpointLock.js';
import { foreignEdgeMemoryIds } from '../lib/foreignEdgeMemories.js';
import { governedAmong, governedRemovalError, lockGovernedRowsIn, lockRemovalRows } from '../lib/governedRemoval.js';
import { includeRefusalText } from '../lib/includes/writeIncludes.js';
import { instructionPlacementRefusalText } from '../lib/instructionRoles.js';
import { escapePrismaLikePattern } from '../lib/literalLocPrefix.js';
import { lockMemoryStructure } from '../lib/memoryStructureLock.js';
import { SubtreeMoveTimedOutError, SubtreeMoveTooLargeError, assertMoveWithinSizeLimit, mapMoveExpiry } from '../lib/moveSizeLimit.js';
import { clearNodeAuthorship } from '../lib/nodeAuthorship.js';
import {
  buildNodeRevisionSnapshot, createNodeRevision, diffNodeChanges, editorFromAuth, ensureCurrentNodeRevisionInTransaction, revisionStateHashRefreshMarker,
} from '../lib/nodeRevisionSnapshot.js';
import { assertRoleWritersForNodes, roleWriterRefusalText } from '../lib/nodeRoleWriters.js';
import { announceNodesMoved } from '../lib/nodesMoved.js';
import { acquireLockSet, ancestorLocs, lockAncestorsForCreate, lockNodeForDelete } from '../lib/nodeSubtreeLock.js';
import {
  CrossMemoryMoveUnsupportedError, SubtreeMoveCollisionError, SubtreeMoveIntoSelfError, SubtreeMoveSchemaViolationError, SubtreeMoveSourceChangedError, moveNodeSubtree, type MoveNodeSubtreeResult,
} from '../lib/nodeSubtreeMove.js';
import { nodesUsed } from '../lib/nodeUse.js';
import { assertNoKeptRecords, assertNoKeptRecordsAmong, assertNoOwnerWrittenNodes, keptRecordRefusalAmong } from '../lib/ownedNodeFamilies.js';
import { deletePendingEdgesTargetingNodes, reconcilePendingEdgeCounts } from '../lib/pendingEdgePromotion.js';
import { nodeFragmentRefusal } from '../lib/splitNodeUrnTolerant.js';
import {
  ArchivePlanExhaustedError, archiveTombstone, discoverArchivePlan, validateArchivePlan, withArchivePlanRetries,
} from '../lib/tombstoneArchive.js';
import { validateLocOrThrow } from '../lib/validateLocOrThrow.js';
import { EXPLICIT_REF, canReadMemory, canWriteToMemory, explainWriteRefusal, isWriteBeyondRead } from './access-control.js';
import { mcpRecoveryCtx } from './callContext.js';
import { SHAPE_HADRON_DELETE_NODE, SHAPE_HADRON_MOVE_NODE } from './coreToolShapes.js';
import { MemoryWriteAccessChangedDuringWriteError, MoveSourceBeyondReadError, assertLockedMemoryWriteAccess } from './edgeWriters.js';
import { emptyNodeLocRefusal, refusalResult, toolErrorResult } from './toolError.js';
import { nodeUrn, resolveMemoryByUrn, resolveVisibleMemoryByUrn } from './urnResolution.js';
import { GraphQLError } from 'graphql';

export function registerNodeDeleteMoveTools(
  server: AmalitMcpServer,
  { auth }: { auth: AuthContext },
): void {
  const recoveryCtx = (): Context => mcpRecoveryCtx(auth);

  // ── amalit_delete_node ────────────────────────────────────────────────────────
  //
  // #180 Bug 1 — agents had no way to remove a node they created in error.
  // Soft-delete is the default; `hard: true` opts into the row delete.
  //
  // Refuses if the node has descendants (by URN hierarchy) unless the
  // caller passes `recursive: true`. The refusal envelope includes the
  // descendant count so agents can decide what to do. Safest default —
  // an `archive` node with 19 children should not vanish as a side-
  // effect of a single delete call.
  //
  // Hard-delete cascade (per Node FK relations in prisma/schema.prisma):
  //   - Edge (source + target): onDelete: Cascade.
  //   - PendingEdge (source): onDelete: Cascade for the SOURCE side
  //     only. The targetId column is INTENTIONALLY NOT a foreign key
  //     (it points at nodes that don't exist yet), so the target side
  //     does NOT cascade — we delete those rows explicitly inside the
  //     transaction below. Caught in PR-189 review.
  //   - NodeRevision: onDelete: Cascade.
  //   - UsageEvent.nodeId: SetNull — audit history preserved.
  //
  // Cross-memory edge gate (hard-delete only): if any edge bridges this
  // memory to another and either endpoint is in the to-be-deleted set,
  // the call refuses without `cascadeCrossMemoryEdges: true`. The caller
  // has write access here but NOT necessarily to the other memory;
  // cascading would silently mutate data the caller doesn't own.
  //
  // Atomicity: descendant-count → refuse-or-act runs inside a single
  // transaction (#664) so a descendant created mid-flight either appears in the
  // recursive scope or causes the refusal to fire — never a half-complete state
  // where the descendant is silently orphaned. An advisory lock on this node's
  // loc (taken first, keyed identically to the lock every descendant-create
  // holds on it as an ancestor — see nodeSubtreeLock.ts) closes the
  // count-then-act race: a concurrent descendant-create either commits before
  // the lock (counted → refused) or waits until this delete commits (create
  // after delete — tolerated). READ COMMITTED (the default) is required so the
  // count runs on a fresh snapshot taken after the lock is granted.

  server.tool(
    'amalit_delete_node',
    `Delete a node. Soft-delete by default (sets deletedAt; node disappears from find/read/list and is excluded from Related / Referenced-by edge surfaces). Pass \`hard: true\` to remove the row entirely.

Hard-delete cascades to Edge (both directions) and NodeRevision via FK. PendingEdge source-side rows also cascade via FK, but the target-side column is intentionally not a foreign key — those rows are deleted explicitly inside the same transaction. UsageEvent.nodeId is SetNull so audit history is preserved.

Refuses if the node has descendants under its URN prefix unless \`recursive: true\`. Hard-delete additionally refuses if any edge bridges this memory to another (the caller doesn't necessarily own the other memory) unless \`cascadeCrossMemoryEdges: true\`. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>).`,
    SHAPE_HADRON_DELETE_NODE,
    async ({ urn: rawUrn, hard, recursive, cascadeCrossMemoryEdges }) => {
      try {
        assertFullyQualifiedUrn(rawUrn, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
        throw e;
      }

      const { memoryUrn, loc, fragment } = splitNodeUrn(rawUrn);
      const fragRefusal = nodeFragmentRefusal(rawUrn, fragment);
      if (fragRefusal) return refusalResult(fragRefusal);
      const memory = await resolveMemoryByUrn(memoryUrn);
      if (!memory) {
        return refusalResult('Node not found.');
      }
      if (!(await canWriteToMemory(db, auth, memory.id, EXPLICIT_REF))) {
        // Match the "not found" phrasing used elsewhere on access denial
        // so the response doesn't distinguish absence from denial.
        return refusalResult('Node not found.');
      }

      // Find the node by (loc, memoryId). Already-tombstoned nodes are
      // treated as not-found for soft-delete (idempotent no-op shape) but
      // are addressable for hard-delete so callers can compact them.
      const existing = await db.node.findUnique({
        where: { loc_memoryId: { loc, memoryId: memory.id } },
      });
      if (!existing) return refusalResult('Node not found.');
      if (existing.deletedAt && !hard) {
        return textResult(
          'The node is already soft-deleted. Pass hard: true to remove the row entirely.',
        );
      }

      type DeleteResult =
        | { refused: 'descendants'; count: number }
        | { refused: 'crossMem'; count: number }
        | { refused: 'crossMemAccess' }
        | { refused: 'changed' }
        | { refused: 'access' }
        | { refused: 'mintedSpec'; message: string }
        | { refused: 'comment'; message: string }
        | { refused: 'question'; message: string }
        | { refused: 'governed'; message: string }
        | { refused: 'writerLevel'; message: string }
        | { ok: true; descendantCount: number };

      // #449 — source memories whose pending-edge count a hard delete changed.
      let pendingSourceMemories: string[] = [];
      // #5798 (cor:int:010:01): a root-page delete runs the #5640 capture trigger, whose UPDATE memories upgrades the
      // FOR SHARE below and can deadlock with another share holder that then wants the root node's row. Re-run the
      // whole transaction on 40P01 (each attempt re-takes its locks, re-checks write access and re-reads; an aborted
      // attempt wrote nothing) instead of surfacing the deadlock as an internal error. Nothing in the body acts outside
      // the database (the pending-edge reconcile runs after commit). amalit_update_node is NOT wrapped (out of #5798's scope).
      const result: DeleteResult = await retryOnDeadlock(() => db.$transaction(async (tx) => {
        pendingSourceMemories = []; // a retried attempt starts clean
        // Keep the dead-Channel cleanup verdict stable through the delete.
        // Channel resurrection takes this same key before any loc key.
        await lockMemoryStructure(tx, memory.id);
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memory.id} FOR SHARE`;
        if (!(await canWriteToMemory(tx as typeof db, auth, memory.id, EXPLICIT_REF))) {
          return { refused: 'access' };
        }
        // lockNodeForDelete acquires the loc lock and then re-runs the
        // protected-loc gate on a fresh snapshot. While this memory lock is
        // held, a reuse that already won is visible and a later reuse cannot
        // invalidate the verdict.
        await lockNodeForDelete(tx, memory.id, loc);
        // A stable node id can move while this request waits on the old loc.
        // Abort instead of deleting that id at its new address/memory.
        const current = await tx.node.findUnique({
          where: { id: existing.id },
          select: { memoryId: true, loc: true },
        });
        if (!current || current.memoryId !== memory.id || current.loc !== loc) {
          return { refused: 'changed' };
        }
        // Descendants by URN hierarchy: loc startsWith node.loc + ':'.
        // Soft-delete refuses based on LIVE descendants; hard-delete
        // refuses based on the union (a tombstoned descendant still has
        // an FK that the row delete would cascade through, surprising
        // for the caller).
        const descendantWhere = {
          memoryId: memory.id,
          loc: { startsWith: escapePrismaLikePattern(loc + ':') },
          ...(hard ? {} : { deletedAt: null }),
        };
        const descendantCount = await tx.node.count({ where: descendantWhere });
        if (descendantCount > 0 && !recursive) {
          return { refused: 'descendants', count: descendantCount };
        }

        // #1468 — the complete removal scope, under the loc lock above. A hard
        // delete also removes tombstones; a soft delete removes live rows. Hard
        // deletes reuse these ids for the cross-memory check + PendingEdge
        // cleanup.
        const affectedIds =
          recursive && descendantCount > 0
            ? (await tx.node.findMany({
                where: {
                  memoryId: memory.id,
                  ...(hard ? {} : { deletedAt: null }),
                  OR: [{ id: existing.id }, { loc: { startsWith: escapePrismaLikePattern(loc + ':') } }],
                },
                select: { id: true },
              })).map((n) => n.id)
            : [existing.id];
        // Refused before any write, so returning (not throwing) commits nothing.

        // #1606 (cor:dmo:110:04/05) — a comment is removed only by the comment
        // path's thread delete; a target takes its threads with it.
        if ((await commentIdsAmong(tx, affectedIds)).length > 0) {
          return { refused: 'comment', message: commentGovernedError('delete', 'removes').message };
        }
        await assertNoOwnerWrittenNodes(tx, affectedIds, 'delete');
        // #1641 §3.2 — a question is withdrawn, never deleted.
        const keptRecord = await keptRecordRefusalAmong(tx, affectedIds, 'delete');
        if (keptRecord) {
          return { refused: 'question', message: keptRecord.message };
        }
        // A governed node is removed only after its marker is cleared through
        // the kind's door: the whole affected set is judged on locked rows.
        const removed = await lockRemovalRows(tx, memory.id, affectedIds, { hard: !!hard });
        const governedHits = governedAmong(removed);
        if (governedHits.length > 0) {
          return { refused: 'governed', message: governedRemovalError(governedHits, 'mcp').message };
        }
        // #8860: the owner-written refusal above read the subtree without a row lock; judge it again on the rows just locked, so a
        // role committed on a descendant in between is refused too (the governed refusal keeps priority; a single-node delete is
        // serialised by its own loc lock). The early call stays for an unmoved state.
        if (recursive && descendantCount > 0) await assertNoOwnerWrittenNodes(tx, affectedIds, 'delete');
        // cor:acl:130:07 — removing a node writes it: each removed row needs its
        // writer level, judged on the rows locked above.
        try {
          await assertRoleWritersForNodes(tx, auth, removed, { from: memory.id });
        } catch (e) {
          const text = roleWriterRefusalText(e);
          if (text) return { refused: 'writerLevel', message: text };
          throw e;
        }
        if (hard) await hardDeleteThreadsOfTargets(tx, affectedIds);
        else await softDeleteThreadsOfTargets(tx, affectedIds, { deletedBy: auth.userId ?? auth.clientId ?? null, at: new Date() });

        if (hard) {

          if (!cascadeCrossMemoryEdges) {
            const crossMemEdges = await tx.edge.count({
              where: {
                OR: [
                  { targetId: { in: affectedIds }, source: { memoryId: { not: memory.id } } },
                  { sourceId: { in: affectedIds }, target: { memoryId: { not: memory.id } } },
                ],
              },
            });
            if (crossMemEdges > 0) {
              return { refused: 'crossMem', count: crossMemEdges };
            }
          }          // #1647: acknowledging the cascade is not write authority over the other holdings it edits. Refused atomically.
          for (const other of await foreignEdgeMemoryIds(tx, affectedIds, memory.id)) {
            if (!(await canWriteToMemory(tx as typeof db, auth, other, EXPLICIT_REF))) return { refused: 'crossMemAccess' };
          }

          // PendingEdge target-side cleanup — NOT a FK, so the cascade
          // misses these (PR-189 review caught this), in both node-keyed forms (#449).
          pendingSourceMemories = await deletePendingEdgesTargetingNodes(tx, affectedIds);

          if (recursive && descendantCount > 0) {
            // #8896: the ids judged above, not the subtree filter: a row that joined the subtree after the scope read (a
            // comment, whose door takes no address key this delete holds) was not judged, so the write does not reach it.
            await tx.node.deleteMany({ where: { id: { in: affectedIds }, memoryId: memory.id } });
          } else {
            await tx.node.delete({ where: { id: existing.id } });
          }
        } else {
          const now = new Date();
          const deletedBy = auth.userId ?? auth.clientId ?? null;
          if (recursive && descendantCount > 0) {
            // #8896: only the judged ids (see the hard branch).
            await tx.node.updateMany({
              where: { id: { in: affectedIds }, memoryId: memory.id, deletedAt: null },
              data: { deletedAt: now, deletedBy },
            });
          } else {
            await tx.node.update({
              where: { id: existing.id },
              data: { deletedAt: now, deletedBy },
            });
          }
        }

        return { ok: true, descendantCount };
      // #1619 — the 5 s default expires on a large cascade. Same accepted pool/lock
      // trade-off as GraphQL deleteNode (see the comment there).
      }, { timeout: 120_000 }));
      await reconcilePendingEdgeCounts(db, pendingSourceMemories).catch((err) =>
        console.warn('[amalit_delete_node] pending-edge count reconcile failed (the periodic repair will fix it):', err),
      );

      if ('refused' in result) {
        if (result.refused === 'access') {
          return refusalResult('Node not found.');
        }
        if (result.refused === 'crossMemAccess') {
          return textResult(
            'Hard-delete refused: it would remove edges held by a memory you cannot write. Nothing was deleted.',
          );
        }
        if (result.refused === 'changed') {
          return textResult('The node moved while this delete waited; re-read it and retry.');
        }
        if (result.refused === 'comment') {
          return refusalResult(`[role_governed] ${result.message}`);
        }
        if (result.refused === 'question') {
          return refusalResult(`[question_contained] ${result.message}`);
        }
        if (result.refused === 'governed') {
          return refusalResult(`[role_governed] ${result.message}`);
        }
        if (result.refused === 'writerLevel') {
          return refusalResult(result.message);
        }
        if (result.refused === 'descendants') {
          const mode = hard ? 'hard delete' : 'soft delete';
          return textResult(
            `The node has ${result.count} descendant(s). ` +
              `${mode} refuses without recursive: true. ` +
              `Pass recursive: true to apply the same ${hard ? 'hard' : 'soft'} delete to every descendant.`,
          );
        }
        return textResult(
          `Hard-delete refused: ${result.count} edge(s) bridge this memory to another. ` +
            `Pass cascadeCrossMemoryEdges: true to acknowledge that cascading will remove those edges ` +
            `(the other memory's view loses them with no further notice).`,
        );
      }

      // #1061 — a delete is a write, on the addressed node only (a recursive
      // delete's descendants are not counted individually, matching the GraphQL
      // deleteNode). A HARD delete records nothing: the row is gone, so the
      // event's `nodeId` FK has nothing to point at — and unlike the soft case
      // there is no surviving node whose usage series the event belongs to.
      if (!hard) {
        nodesUsed(
          db,
          'write',
          { id: existing.id, loc: existing.loc, memoryId: existing.memoryId },
          auth,
        );
      }

      const totalAffected = (recursive ? result.descendantCount : 0) + 1;
      const mode = hard ? 'Hard-deleted' : 'Soft-deleted';
      const suffix =
        recursive && result.descendantCount > 0
          ? ` (1 node + ${result.descendantCount} descendant(s) = ${totalAffected} total)`
          : '';
      return textResult(`${mode} "${rawUrn}"${suffix}.`);
    },
  );

  // ── amalit_move_node ──────────────────────────────────────────────────────────

  server.tool(
    'amalit_move_node',
    `Move or rename a node, optionally across memories. The node keeps its stable ID so all edge references remain valid. Both URNs MUST be fully qualified (hrn:node:<root>:<memory>:<loc>).

Collision policy: if a live node already occupies \`targetUrn\`, the call refuses with a URN_ALREADY_EXISTS error. Pass \`overwrite: true\` to soft-delete the existing target first; the evicted row is re-stamped to \`<loc>__deleted-<full-id>\` so the unique \`(loc, memoryId)\` constraint doesn't block. Hard-overwrite isn't supported — call amalit_delete_node (hard: true) on the target first if you need that.

Descendants move WITH the node (#768): a node's loc-subtree (every node whose loc is prefixed by \`<loc>:\`) is rebased onto the new loc, so children's URNs follow the parent. This works within one memory OR across memories (#781) — a different memory in \`targetUrn\` relocates the whole subtree there, carrying the moved nodes' embeddings and rewriting the edges whose source moved to the destination memory. A boundary edge to a node left behind becomes a cross-memory edge (its far endpoint is access-gated on read). Moving out of a shared personal memory is the owner's alone: a share grantee, writer included, is refused. Edges that touch the moved subtree are kept in step (#2947): a DERIVED edge loc (one built from its endpoints and name) is re-derived from the new endpoints, an AUTHORED loc is left as written, and every edge URN the move changes keeps its OLD URN resolving; the response lists them. A collision at any DESCENDANT slot refuses the whole move (overwrite only evicts the explicitly-named target loc).

The node's \`name\` (its human-authored display title) is PRESERVED — a move changes the address, not the title, exactly as the GraphQL \`moveNode\` mutation does (#1017). Pass \`renameToLeaf: true\` if you want the name re-derived from the new loc's terminal atom instead. Descendants' names are never rewritten either way.

Atomicity: collision-evict → per-node NodeRevision snapshot → subtree move all run inside a single db.$transaction so a partial failure cannot leave the URN slot empty.

On success returns the moved node's record: new URN, name, type, tags, edge counts, and immediate-child count (empty sections omitted). A cross-memory move also reports raw relative content links that now miss or point to a different node; content is not rewritten. A deadlock the move loses is re-run for you; if every attempt loses, the call refuses with the retryable [memory_write_conflict] (re-run the same call).`,
    SHAPE_HADRON_MOVE_NODE,
    async ({ urn: rawFrom, targetUrn: rawTo, overwrite, renameToLeaf, authoredWith }) => {
      // Spec 022: qualification at the API boundary for both source and target.
      try {
        assertFullyQualifiedUrn(rawFrom, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(`Source: ${refusalText(e)}`);
        throw e;
      }
      try {
        assertFullyQualifiedUrn(rawTo, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return emptyNodeLocRefusal(rawTo, 'toLoc') ?? refusalResult(`Target: ${refusalText(e)}`);
        throw e;
      }

      const { memoryUrn: fromMemoryUrn, loc: fromLoc, fragment: fromFrag } =
        splitNodeUrn(rawFrom);
      const { memoryUrn: toMemoryUrn, loc: toLoc, fragment: toFrag } = splitNodeUrn(rawTo);
      // BOTH ends: a fragment on the destination would move the node to the
      // parent's loc and silently drop the "#data" the caller wrote.
      const moveRefusal =
        nodeFragmentRefusal(rawFrom, fromFrag) ?? nodeFragmentRefusal(rawTo, toFrag);
      if (moveRefusal) return refusalResult(moveRefusal);

      // #1316: BOTH ends conceal at the point their missing branch answers —
      // a later refusal would leak through the loc validation and the source
      // node lookup that run in between.
      const fromMemory = await resolveVisibleMemoryByUrn(auth, fromMemoryUrn, 'write');
      // #2206 (B): a move carries the node's content (and its render, below) to the caller, so a source memory the
      // caller may write but not read answers as one it cannot see.
      if (!fromMemory || (await isWriteBeyondRead(db, auth, fromMemory.id))) {
        return refusalResult('Source memory not found.');
      }
      const toMemory = await resolveVisibleMemoryByUrn(auth, toMemoryUrn, 'write');
      if (!toMemory) {
        return refusalResult('Target memory not found.');
      }

      try {
        validateLocOrThrow(toLoc, 'toLoc');
      } catch (e) {
        return e instanceof GraphQLError && e.extensions.code === 'BAD_USER_INPUT' ? refusalResult(e.message) : toolErrorResult(e, () => (e as Error).message, 'amalit_move_node:validateLoc');
      }

      const existing = await db.node.findUnique({
        where: { loc_memoryId: { loc: fromLoc, memoryId: fromMemory.id } },
      });
      if (!existing) return refusalResult('Node not found.');

      if (!(await canWriteToMemory(db, auth, fromMemory.id, EXPLICIT_REF))) {
        return refusalResult(`Write access denied for source memory.${await explainWriteRefusal(db, auth, fromMemory.id)}`);
      }
      if (toMemory.id !== fromMemory.id && !(await canWriteToMemory(db, auth, toMemory.id, EXPLICIT_REF))) {
        return refusalResult(`Write access denied for target memory.${await explainWriteRefusal(db, auth, toMemory.id)}`);
      }
      // cor:dmo:060:08: a share admits writing the owner's personal memory in place; moving its content into another
      // memory is the owner's.
      if (toMemory.id !== fromMemory.id && await isShareTakeOut(db, auth.userId, fromMemory.id)) {
        return refusalResult(`${SHARE_TAKE_OUT_REFUSAL}.`);
      }

      const isSameSlot = toLoc === fromLoc && toMemory.id === fromMemory.id;

      // Transactional core. Collision-check, eviction-re-stamp, NodeRevision
      // snapshot, and the row move all run inside one transaction. The move
      // itself targets the row BY ID (not by composite key) so the post-
      // move record fetch can't race against a concurrent move into the
      // same slot — `id` is stable across moves.
      type MoveResult =
        | { refused: 'urn-exists'; targetUrn: string }
        | {
            ok: true;
            moved: {
              name: string;
              description: string | null;
              nodeType: string;
              tags: string[];
              outgoingEdges: Array<{ id: string }>;
              incomingEdges: Array<{ id: string }>;
            };
            childCount: number;
          };

      let result: MoveResult;
      // #1095 — the relocated set (each node's id + the loc it LEFT), captured
      // inside the transaction so the git mirror can run after it commits. Empty
      // for the same-slot no-op branch, which relocates nothing.
      let relocated: MoveNodeSubtreeResult['moved'] = [];
      let linkWarnings: MoveNodeSubtreeResult['linkWarnings'] = [];
      let edgeUrnChanges: MoveNodeSubtreeResult['edgeUrnChanges'] = [];
      try {
        // #5855: overwriting the root page soft-deletes it (the #5640 capture trigger) and a move onto the slug loc fires the
        // clear trigger; either trigger's `UPDATE memories` can deadlock with another share holder of that row. A 40P01
        // aborts the whole transaction, so each deadlock attempt re-runs the archive-plan loop from scratch, with its own
        // per-attempt state and transaction budget, as amalit_delete_node does (#5798). Past DEADLOCK_RETRIES the 40P01
        // answers the typed [memory_write_conflict] (#1777).
        const completed = await mapMoveExpiry(() => mapDeadlockToMemoryWriteConflictError(fromMemory.id, () => retryOnDeadlock(() => withArchivePlanRetries(async (timeout) => {
          let relocated: MoveNodeSubtreeResult['moved'] = [];
          let linkWarnings: MoveNodeSubtreeResult['linkWarnings'] = [];
          let edgeUrnChanges: MoveNodeSubtreeResult['edgeUrnChanges'] = [];
          const attemptResult = await db.$transaction<MoveResult>(async (tx) => {
            let attemptAuth = auth;
            const authorizeAttempt = async () => {
              if (auth.userId) {
                const user = await tx.user.findUnique({ where: { id: auth.userId }, select: { roles: true, deletedAt: true } });
                if (!user || user.deletedAt) throw new MemoryWriteAccessChangedDuringWriteError('[node_write_conflict] Memory write access changed while this write waited — re-read and retry.');
                attemptAuth = { ...auth, roles: carriesNoPlatformRole(auth) ? [] : user.roles };
              }
              await assertLockedMemoryWriteAccess(tx, attemptAuth, fromMemory.id);
              await assertLockedMemoryWriteAccess(tx, attemptAuth, toMemory.id);
              // #3052 (MCP twin of #3039/#3031): a move carries the source's content, so the preflight's content-read
              // refusal is repeated here on the transaction client with the refreshed roles, after the authority wait
              // and on every attempt. Same refusal as the preflight, byte for byte; install audiences stay in their own gate.
              if (await isWriteBeyondRead(tx as never, attemptAuth, fromMemory.id)) throw new MoveSourceBeyondReadError();
            };
            // #2206 (#2233): an Agent definition's authority, at either end, before any loc or row lock.
            await memoryAccessRules().writeAuthorityLocks.definition({ tx, actorUserId: auth.userId ?? null, memoryId: [fromMemory.id, toMemory.id] });
            await authorizeAttempt();
            // #664/#752: moving a node INTO a subtree is the same orphan vector as
            // creating there — lock the destination's ancestor path first (matching
            // the GraphQL moveNode resolver and amalit_delete_node's own-loc lock),
            // so a concurrent non-recursive delete of a destination ancestor can't
            // count zero descendants and then let this move land under it. Taken
            // before any row-locking statement to keep advisory-before-row ordering
            // consistent with the delete path (no lock-order inversion).
            // #1187 (@codex + @copilot on PR #1211) — DECLARE the complete key
            // set first, in the one global order, exactly as the GraphQL
            // `moveNode` resolver does. This surface was missed when that
            // protocol landed: it took the destination ancestors here and reached
            // the source path only later, inside `moveNodeSubtree`
            // (`lockSourceForMove`). For source `a` and destination `z:child`
            // that is `z` then `a`, while the GraphQL path takes `a` then `z` —
            // so the two SURFACES could deadlock against each other, and two MCP
            // moves with opposing paths against themselves.
            //
            // Enumerating the multi-key callers from the GraphQL resolvers alone
            // is how this was missed; the writers are enumerated by STATE (who
            // takes two keys), never by the call sites one happens to know.
            // #1466: an edge writer holds this memory key across endpoint
            // validation and insertion. Take it before any loc lock so an edge
            // cannot land after archiveTombstone enumerates the target's edges.
            // #1213: an owning move holds the full source/destination set before its loc and row locks.
            await lockEdgeEndpointMemories(tx, [fromMemory.id, toMemory.id]);
            const archivePlan = await discoverArchivePlan(tx, toMemory.id, toLoc);
            await acquireLockSet(tx, [
              ...archivePlan.descendantLocs.map(loc => ({ memoryId: toMemory.id, loc })),
              ...ancestorLocs(toLoc).map((loc) => ({ memoryId: toMemory.id, loc })),
              ...ancestorLocs(fromLoc).map((loc) => ({ memoryId: fromMemory.id, loc })),
              { memoryId: fromMemory.id, loc: fromLoc },
              { memoryId: toMemory.id, loc: toLoc },
            ]);
            await lockAncestorsForCreate(tx, toMemory.id, toLoc);
            await authorizeAttempt();
            await validateArchivePlan(tx, archivePlan);

            if (isSameSlot) {
              // Same-slot "move": source and target address are identical, so the
              // ONLY thing left to do is the opt-in leaf rename (#1017). Without
              // it this is a literal no-op — writing a NodeRevision for it would
              // record a change that did not happen, and on a memory with a
              // maxRevCount cap it would evict real history to store nothing.
              //
              // The rename is itself skipped when the name ALREADY equals the
              // leaf (PR #1018 review, Copilot): re-stamping an identical value
              // is the same no-op-history problem one line up, and a same-slot
              // call is exactly where it is most likely — a caller normalizing a
              // name that is already normalized.
              const newName = toLoc.split(':').pop()!;
              if (renameToLeaf === true && existing.name !== newName) {
                // Row lock + drift reconciled as its own revision, then the
                // authoritative re-read the snapshot is built from — the rule on
                // every single-row revisioned writer (PR #1339 review).
                // Re-validate BEFORE reconciling (@copilot, PR #1339): the row
                // must still be the live node at the authorized (memory, loc),
                // or this would reconcile — and then rename — a row that moved.
                // #1777 D1777-fence: this direct same-slot rename bypasses moveNodeSubtree but still snapshots
                // history. Hold the source encryption flag (the memory row) before the node row.
                await tx.$queryRaw`SELECT "id" FROM "memories" WHERE "id" = ${fromMemory.id} FOR SHARE`;
                await tx.$queryRaw`SELECT "id" FROM "nodes" WHERE "id" = ${existing.id} FOR UPDATE`;
                await assertLockedMemoryWriteAccess(tx, attemptAuth, fromMemory.id);
                const still = await tx.node.findUnique({
                  where: { id: existing.id },
                  select: { memoryId: true, loc: true, deletedAt: true },
                });
                if (!still || still.deletedAt || still.memoryId !== fromMemory.id || still.loc !== fromLoc) {
                  throw new SubtreeMoveSourceChangedError(existing.id);
                }
                await ensureCurrentNodeRevisionInTransaction(tx, existing.id, { expectedMemoryId: fromMemory.id });
                const locked = await tx.node.findUniqueOrThrow({ where: { id: existing.id } });
                // #1641 — a question's name is its rendered `<code>: <title>`,
                // which its approval covers; only the question doors change it.
                assertNoKeptRecords([locked], 'rename');
                // #1328 — the name is authored; the address is not.
                const renameStamp = await assertRenameAuthoring(tx, fromMemory.id, toMemory.id, {
                  priorRole: locked.role, priorRunnable: locked.isRunnable,
                  role: locked.role, runnable: locked.isRunnable, mintHuman: true, authoredChange: true,
                }, attestedAuthoring(recoveryCtx(), authoredWith));
                await createNodeRevision(tx, {
                  id: generateId(),
                  ...buildNodeRevisionSnapshot(locked, editorFromAuth(auth), {
                    changes: diffNodeChanges(locked, { loc: toLoc, name: newName, memoryId: toMemory.id }),
                  }),
                });
                await tx.node.update({
                  where: { id: existing.id },
                  data: {
                    loc: toLoc,
                    name: newName,
                    memoryId: toMemory.id,
                    ...(renameStamp ?? clearNodeAuthorship()),
                    revisionContentHash: revisionStateHashRefreshMarker(),
                  },
                });
              }
            } else {
              const crossMemory = toMemory.id !== fromMemory.id;

              // Collision policy for the EXPLICITLY-named target loc: a live
              // occupant refuses unless overwrite:true, which soft-deletes it and
              // re-stamps its loc out of the way so the (loc, memoryId) unique
              // doesn't block. Use the FULL id in the archived loc — UUIDv7's first
              // 6 bytes are the ms timestamp, so an 8-char slice was timestamp-only
              // entropy (PR-189). Descendant-slot collisions are always refused —
              // moveNodeSubtree throws SubtreeMoveCollisionError (caught below).
              // #5128 (cor:api:190:01): an over-limit subtree is refused before the occupant is touched or any node is
              // locked or written; the read and write gates above have already run (advisory locks above are not the move's work).
              await assertMoveWithinSizeLimit(tx, existing);
              const existingTarget = await tx.node.findUnique({
                where: { loc_memoryId: { loc: toLoc, memoryId: toMemory.id } },
              });
              if (existingTarget && !existingTarget.deletedAt && !overwrite) {
                const targetUrn = await nodeUrn(toLoc, toMemory.id);
                return { refused: 'urn-exists', targetUrn };
              }
              // #1777 D1777-fence (LOCAL F2): an overwrite touches the occupant's node row (soft delete, archive) before
              // moveNodeSubtree would take the memory rows, so take them here first, sorted, at the mode the move uses
              // (FOR NO KEY UPDATE: no upgrade later), then judge write access on the locked rows.
              if (existingTarget) {
                for (const memoryId of [...new Set([fromMemory.id, toMemory.id])].sort()) {
                  await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR NO KEY UPDATE`;
                }
                await authorizeAttempt();
              }
              // #1331 — overwriting evicts the occupant: its role's writer level applies.
              if (existingTarget && !existingTarget.deletedAt) {
                await assertRoleWritersForNodes(tx, attemptAuth, [existingTarget], { from: toMemory.id });
              }
              if (existingTarget) {
                if (!existingTarget.deletedAt) {
                  await tx.node.update({
                    where: { id: existingTarget.id },
                    data: { deletedAt: new Date(), deletedBy: auth.userId ?? auth.clientId ?? null },
                  });
                }
                // #1466: the old node's edges keep locs derived from this address.
                // Rekey them with the tombstone inside the same move transaction,
                // before the mover takes the address and can create its own edges.
                await archiveTombstone(tx, existingTarget, archivePlan);
              }

              // #768/#781: rebase the whole loc-subtree via the shared helper (the
              // ONE implementation the GraphQL moveNode resolver also uses) — SAME-
              // memory or CROSS-memory (destMemoryId carries nodes + embeddings +
              // outgoing edges across). It locks + revalidates the source and
              // writes a NodeRevision per moved node.
              //
              // #1017: renameSourceLeaf is now the CALLER's choice, defaulting off.
              // It used to be hardcoded true, which silently overwrote the moved
              // node's human-authored `name` with the target loc's terminal atom —
              // unconditional, undocumented, and the opposite of what the GraphQL
              // `moveNode` resolver does with the same helper. Two surfaces of one
              // operation disagreeing is bad enough; the tool's own description
              // enumerated what survives a move (id, edges, descendants) and never
              // mentioned `name`, so the contract actively taught the wrong thing.
              // The damage was quiet, too — loc and name are usually similar
              // enough that a clobbered title still reads plausibly.
              const subtreeResult = await moveNodeSubtree(tx, {
                source: existing,
                destLoc: toLoc,
                destMemoryId: crossMemory ? toMemory.id : undefined,
                editor: editorFromAuth(auth),
                renameSourceLeaf: renameToLeaf === true,
                renameAuthoring: attestedAuthoring(recoveryCtx(), authoredWith),
                authorizeLockedMemory: (memoryId) => assertLockedMemoryWriteAccess(tx, attemptAuth, memoryId),
                principal: attemptAuth,
                canReadMemoryId: memoryId => canReadMemory(tx as typeof db, attemptAuth, memoryId, EXPLICIT_REF),
                ownerLimitCaller: ownerLimitCaller(auth),
              });
              relocated = subtreeResult.moved;
              linkWarnings = subtreeResult.linkWarnings;
              edgeUrnChanges = subtreeResult.edgeUrnChanges;
              // Preserve question and governed-node checks on the overwritten occupant.
              if (existingTarget) {

                // #1641 §3.2 — evicting a question would delete it.
                await assertNoKeptRecordsAmong(tx, [existingTarget.id], 'overwrite');
                // Evicting a live occupant is a removal: a governed occupant is
                // replaced only after its marker is cleared through the kind's
                // door. A tombstoned occupant is only re-keyed.
                if (!existingTarget.deletedAt) {
                  const governedOccupant = await lockGovernedRowsIn(tx, toMemory.id, [existingTarget.id]);
                  if (governedOccupant.length > 0) throw governedRemovalError(governedOccupant, 'mcp', 'overwrite');
                }
              }
            }

            // Move BY ID — id is stable across moves, so this refetch can't race a
            // concurrent move into the same slot.
            // #6994 — a same-address move takes no row lock, so a hard delete can commit under it: no row is a
            // concurrent source change, not a fault.
            const moved = await tx.node.findUnique({
              where: { id: existing.id },
              include: {
                outgoingEdges: {
                  where: { deletedAt: null, target: { deletedAt: null } },
                  select: { id: true },
                },
                incomingEdges: {
                  where: { deletedAt: null, source: { deletedAt: null } },
                  select: { id: true },
                },
              },
            });
            if (!moved) throw new SubtreeMoveSourceChangedError(existing.id);

            // Immediate children now living under the destination loc (the moved
            // descendants plus any that were pre-staged there).
            const childCount = await tx.node.count({
              where: {
                memoryId: toMemory.id,
                loc: { startsWith: escapePrismaLikePattern(toLoc + ':') },
                deletedAt: null,
              },
            });

            return { ok: true, moved, childCount };
          },
          // A large same-memory subtree touches many rows (two updates + a revision
          // per node); the default 5s interactive-txn timeout is too tight — match
          // the GraphQL moveNode path so inputs that succeed there don't time out
          // here (mirrors extractParentNodeGraph / cloneMemory).
          { timeout });
          return { result: attemptResult, relocated, linkWarnings, edgeUrnChanges };
        }))));
        result = completed.result;
        relocated = completed.relocated;
        linkWarnings = completed.linkWarnings;
        edgeUrnChanges = completed.edgeUrnChanges;
      } catch (e) {
        // #3786 (Charles QA F1, from #3776's stamped QA matrix): the move is
        // the third inline writer that can drive the #992 per-chat seq
        // constraint — a rebase of a seq-bearing chat-message into a taken
        // (chat, seq). Without this branch the caller saw the raw P2002 as an
        // internal error while the GraphQL moveNode answered the typed
        // refusal; the refused move itself was already atomic.
        if (isChatSeqUniqueViolation(e)) {
          return refusalResult(`[chat_message_seq_conflict] ${CHAT_SEQ_CONFLICT_MESSAGE}`);
        }
        if (e instanceof MemoryWriteConflictError) return refusalResult(e.message); // #1777: retryable, typed
        if (e instanceof ArchivePlanExhaustedError) return refusalResult('The node was moved concurrently; re-read it and retry.');
        if (e instanceof MoveSourceBeyondReadError) return refusalResult('Source memory not found.');
        if (e instanceof MemoryWriteAccessChangedDuringWriteError) return refusalResult(e.message);
        // A descendant-slot collision (or a move-into-own-subtree) aborts the
        // whole transaction — including any overwrite eviction — and surfaces as
        // a refusal, not a partial move.
        if (e instanceof SubtreeMoveCollisionError) {
          return textResult(
            `URN_ALREADY_EXISTS: A node already occupies loc "${e.loc}" in the destination memory ` +
              `(a descendant slot of this move). Free it first, then retry.`,
          );
        }
        if (e instanceof SubtreeMoveIntoSelfError) {
          return refusalResult('Cannot move a node into its own subtree.');
        }
        if (e instanceof SubtreeMoveTooLargeError) {
          return refusalResult(`[move_too_large] ${e.message}`);
        }
        if (e instanceof SubtreeMoveTimedOutError) {
          return refusalResult(`[move_timed_out] ${e.message}`);
        }

        if (e instanceof GraphQLError && e.extensions?.code === 'ROLE_GOVERNED' && e.extensions?.op === 'overwrite') {
          return refusalResult(`[role_governed] ${e.message}`);
        }
        if (e instanceof SubtreeMoveSourceChangedError) {
          return refusalResult('[conflict] The node was moved concurrently; re-read it and retry.');
        }
        const placementText = instructionPlacementRefusalText(e);
        if (placementText) return refusalResult(placementText);
        const includeText = includeRefusalText(e);
        if (includeText) return refusalResult(includeText);
        const writerRefusal = roleWriterRefusalText(e);
        if (writerRefusal) return refusalResult(writerRefusal);
        if (
          e instanceof CrossMemoryMoveUnsupportedError ||
          e instanceof SubtreeMoveSchemaViolationError
        ) {
          return refusalResult(e.message);
        }
        throw e;
      }

      const fromUrn = await nodeUrn(fromLoc, fromMemory.id);
      const toUrn = await nodeUrn(toLoc, toMemory.id);

      if ('refused' in result) {
        return textResult(
          `URN_ALREADY_EXISTS: A live node already occupies "${result.targetUrn}". ` +
            `Pass overwrite: true to soft-delete it first and move into its place, ` +
            `or use amalit_delete_node (hard: true) to compact it before retrying.`,
        );
      }

      const { moved, childCount } = result;

      // #1061 — a move is a write, recorded at the node's POST-move address
      // (matching the GraphQL moveNode); rebased descendants are not counted
      // individually. The PK comes from `existing` rather than `moved` because
      // the transaction's declared return shape omits it — and a move never
      // changes the PK, which is the whole point of relocating in place.
      nodesUsed(db, 'write', { id: existing.id, loc: toLoc, memoryId: toMemory.id }, auth);

      // #1095 — mirror the move into the affected repos (destination gains the
      // files, source loses them). Fired after the commit and NOT awaited: a
      // mirror never fails a write that already landed. Same call the GraphQL
      // moveNode resolver makes, so the two surfaces mirror identically.
      announceNodesMoved(db, {
        fromMemoryId: fromMemory.id,
        toMemoryId: toMemory.id,
        moved: relocated,
        clientId: auth.clientId ?? null,
      });

      // Empty sections omitted, matching amalit_get_node's pattern (PR-189
      // review feedback).
      const lines: string[] = [
        `Moved "${fromUrn}" → "${toUrn}".`,
        ``,
        `**${moved.name}**`,
        toUrn,
      ];
      if (moved.description) lines.push(`> ${moved.description}`);
      lines.push(`Type: ${moved.nodeType}`);
      if (moved.tags.length) lines.push(`Tags: ${moved.tags.join(', ')}`);
      const outgoing = moved.outgoingEdges.length;
      const incoming = moved.incomingEdges.length;
      if (outgoing + incoming > 0) {
        lines.push(`Edges: ${outgoing} outgoing, ${incoming} incoming.`);
      }
      if (childCount > 0) {
        lines.push(`Children: ${childCount} immediate descendant(s).`);
      }
      // #2947: every edge whose URN this move changed. Each old URN keeps resolving through an alias (ruling 0162).
      if (edgeUrnChanges.length > 0) {
        lines.push('', `Edge URNs changed (${edgeUrnChanges.length}); each old URN still resolves:`);
        for (const c of edgeUrnChanges.slice(0, 50)) lines.push(`${c.previousUrn} -> ${c.urn}`);
        if (edgeUrnChanges.length > 50) lines.push(`(and ${edgeUrnChanges.length - 50} more)`);
      }
      if (linkWarnings.length > 0) {
        lines.push('', `Broken content links (${linkWarnings.length}):`);
        for (const warning of linkWarnings) {
          lines.push(
            `${warning.nodeLoc}: ${warning.raw} — ` +
              (warning.status === 'MISSING'
                ? 'missing in destination'
                : warning.status === 'AMBIGUOUS'
                  ? 'ambiguous in destination'
                  : 'points to a different node in destination'),
          );
        }
      }

      return textResult(lines.join('\n'));
    },
  );
}
