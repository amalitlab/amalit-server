/**
 * `core`'s node writes over MCP: `amalit_create_node` and `amalit_update_node` (#7499, PR 3 of 4: moved from the
 * composition's MCP server), with the install-memory writer both call.
 *
 * What they asked of the modules above now goes through what `core` declares: the boot-prompt family's claim and the
 * message family's `seq` through `ownedNodeFamilies` (`assertGenericNodeWriteAllowed`, `assertGenericSeqWriteAllowed`), the
 * container parents through `containerParents`, the authority locks through `memoryAccessRules().writeAuthorityLocks`
 * (`allFirst`, and `definition` for the Agent definition), the usage record through `nodesUsed`, the install write through
 * `core`'s own `nodeMutations`. The message family's refusal is recognised by its code (`isSeqProtectedRefusal`). The lint
 * text a boot-prompt source adds to the answer comes from the host (`writeLint`).
 */
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { EdgeNotFoundError, NodeAbstractTooLongError } from '../../../shared/lib/entityRef/errors.js';
import { isId } from '../../../shared/lib/entityRef/shape.js';
import { generateId } from '../../../shared/lib/id.js';
import { CHAT_SEQ_CONFLICT_MESSAGE, isChatSeqUniqueViolation } from '../../../shared/lib/prismaErrors.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { retryOnDeadlock } from '../../../shared/lib/serializableRetry.js';
import { MemoryWriteConflictError, mapDeadlockToMemoryWriteConflictError } from '../lib/memoryLockConflict.js';
import { edgeTextFields } from '../../../shared/lib/unstorableTextInput.js';
import { UrnNotQualifiedError, assertFullyQualifiedUrn, splitNodeUrn } from '../../../shared/lib/urn.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { ownerLimitCaller, requireNodeHeadroom } from '../../auth/lib/ownerLimits/nodes.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { deleteEdgeInDoorTx, nodeDoorTxContext, nodeMutations } from '../api/graphql/schema/resolvers.mutation.node.js';
import { deriveAbstractOriginHash } from '../lib/abstractOriginHash.js';
import { joinAppendedContent } from '../lib/appendContent.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import { assertAuthoring, attestedAuthoring } from '../lib/authoringAttestation.js';
import { assertNotCommentWrite, isCommentGovernedError } from '../lib/comments/index.js';
import { createContainerParents, missingContainerParents } from '../lib/containerParents.js';
import { computeContentHash } from '../lib/contentHash.js';
import { memoryIsVectorIndexed } from '../lib/embedding/indexing.js';
import { normalizeRole, validateNodeSchemaOnWrite } from '../lib/enforceNodeSchema.js';
import { resolveEdgeRef } from '../lib/entityRef/edgeRef.js';
import { publishNodeWritten } from '../lib/events/nodeWritten.js';
import {
  RoleGovernedError, RoleNotDeclaredError, assertGovernedWrite, assertRoleDeclaredForWrite, mergedGovernedState,
} from '../lib/governedRole.js';
import { includePinWarningsFor, renderIncludePinWarnings, safePlainPinWarnings } from '../lib/includes/plainPinWarnings.js';
import { dropIncludeEdgesIfLiteral, includeRefusalText } from '../lib/includes/writeIncludes.js';
import {
  TASK_ROLE_NOT_RUNNABLE_MESSAGE, assertInstructionPlacement, assertTaskRoleRunnable, instructionPlacementRefusalText, isTaskRoleNotRunnableRefusal,
} from '../lib/instructionRoles.js';
import { authoredContentChanged, clearNodeAuthorship } from '../lib/nodeAuthorship.js';
import { assertNodeContentSize, resultingNodeContent } from '../lib/nodeContentLimit.js';
import { decryptNodeFieldsWithKey, encryptNodeFieldsWithKey } from '../lib/nodeCrypto.js';
import {
  buildNodeRevisionSnapshot, createNodeRevision, diffNodeChanges, editorFromAuth, ensureCurrentNodeRevisionInTransaction, revisionStateHashRefreshMarker,
} from '../lib/nodeRevisionSnapshot.js';
import { assertRoleWritersForWrite, roleWriterRefusalText } from '../lib/nodeRoleWriters.js';
import { assertRootAllocationAllowed, lockRootSiblings, nextSiblingSeq } from '../lib/nodeSeq.js';
import { acquireLockSet, ancestorLocs, lockAncestorsForCreate, lockLocForWrite } from '../lib/nodeSubtreeLock.js';
import { nodesUsed } from '../lib/nodeUse.js';
import { assertGenericNodeWriteAllowed, assertGenericSeqWriteAllowed } from '../lib/ownedNodeFamilies.js';
import { promotePendingEdgeForTarget } from '../lib/pendingEdgePromotion.js';
import { LocProtectedError, assertLocWritable } from '../lib/protectedLoc.js';
import { renderReverseEdgeAdvice, type WrittenLink } from '../lib/reverseEdgeWarning.js';
import { sessionKeyCache } from '../lib/sessionKeyCache.js';
import { assertSpecPlacement } from '../lib/specPlacement.js';
import { nodeFragmentRefusal } from '../lib/splitNodeUrnTolerant.js';
import { assertTaskUsed, recordTaskUsed, withTaskUsed } from '../lib/taskUsed.js';
import { validateLocOrThrow } from '../lib/validateLocOrThrow.js';
import { NodeSchemaViolation } from '../lib/validateNodeAgainstSchema.js';
import { enqueueNodeEmbedding, pendingAtForRevival } from '../services/embedding/enqueue.js';
import { stampEmbeddingObligation } from '../services/embedding/obligation.js';
import { EXPLICIT_REF, canWriteToMemory, explainWriteRefusal } from './access-control.js';
import { mcpDoorCtx, mcpObjectCtx, mcpRecoveryCtx, mcpScopeCtx } from './callContext.js';
import { SHAPE_HADRON_CREATE_NODE, SHAPE_HADRON_UPDATE_NODE } from './coreToolShapes.js';
import {
  EdgeLocConflictError, InlineEdgeEndpointError, MemoryEncryptionChangedDuringWriteError, MemoryWriteAccessChangedDuringWriteError, NodeMovedDuringWriteError, addOutgoingEdgesInTransaction, applyIncludesInTransaction, assertLockedMemoryWriteAccess, assertMemoryEncryptionStateForWrite, liveOutgoingLinks, lockOutgoingEdgeMemories, mcpReverseEdgeWarnings, replaceOutgoingEdgesInTransaction, resolveEdgeRefs, type ResolvedEdge,
} from './edgeWriters.js';
import { mcpDoorCanReplay } from './governedDoorTools.js';
import {
  emptyNodeLocRefusal, entryConditionRefusal, isSeqProtectedRefusal, refusalResult, reservedJsonKeyRefusal, toolErrorResult, unstorableTextRefusal,
} from './toolError.js';
import { nodeUrn, resolveVisibleMemoryByUrn } from './urnResolution.js';
import { GraphQLError } from 'graphql';

export function registerNodeWriteTools(
  server: AmalitMcpServer,
  { auth, writeLint }: {
    auth: AuthContext;
    /** #2048: the lint warnings that hold now for a node just written, as text to append ('' when none). */
    writeLint: (node: string | { memoryId: string; loc: string }) => Promise<string>;
  },
): void {
  const scopeCtx = (): Context => mcpScopeCtx(auth);

  const recoveryCtx = (): Context => mcpRecoveryCtx(auth);

  const objectCtx = (): Context => mcpObjectCtx(auth);

  /** The GraphQL context for a delegated door call. */
  const doorCtx = (canReplay?: Context['governedCanReplay']): Context => mcpDoorCtx(auth, canReplay);

  // Spec 031 — normalize an inbound `abstract` value before the DB write.
  // Length cap on the raw input; then trim-then-check (empty AND
  // whitespace-only collapse to null; non-empty trimmed values persist
  // untrimmed so intentional surrounding whitespace on real paragraphs
  // is lossless). `undefined` (key absent on amalit_update_node) is passed
  // through unchanged so the caller can implement "omitted = preserve"
  // by spreading conditionally. The throw is the typed-error class —
  // the MCP transport catches and surfaces the error message to the
  // caller as a tool-result error.
  function normalizeAbstract(raw: string | null | undefined): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (raw.length > 2000) {
      throw new NodeAbstractTooLongError(raw.length);
    }
    if (raw.trim() === '') return null;
    return raw;
  }

  // #2044 (cor:agt:040:06): `install: { app, agent }` on amalit_create_node / amalit_update_node
  // targets an App's install memory. Both delegate to the GraphQL createNode / updateNode, so the
  // first-customisation create, the authority anchors and the gates are the ones the portal uses.
  const writeInstallNodeViaGraphql = async (
    op: 'create' | 'update',
    install: { app: string; agent: string },
    fields: Record<string, unknown>,
  ) => {
    const ctx = doorCtx(() => true);
    const input = { ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), install: { appRef: install.app, agentRef: install.agent } };
    try {
      const node = op === 'create'
        ? await nodeMutations.createNode({}, { input: input as never }, ctx)
        : await nodeMutations.updateNode({}, { input: input as never }, ctx);
      const urn = await nodeUrn(node.loc, node.memoryId);
      return textResult(`${op === 'create' ? 'Node created' : 'Node updated'} in the App's install memory: ${urn} (id: ${node.id})${renderIncludePinWarnings(await includePinWarningsFor(ctx, node))}`);
    } catch (e) {
      return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : `${op} failed`}`, `amalit_${op}_node:install`);
    }
  };

  // ── amalit_create_node ───────────────────────────────────────────────────────────

  server.tool(
    'amalit_create_node',
    'Add a NEW node to the memory graph. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>). Requires write access to the memory. CREATE-ONLY: a loc that already holds a live node is REFUSED, not overwritten — use amalit_update_node to edit an existing node (#1181; same contract as the GraphQL createNode mutation). A loc holding a SOFT-DELETED node is the one exception: that row is resurrected and rewritten, so an omitted `description`, `abstract`, `content` or `tags` is CLEARED rather than carried over from the tombstone (the other fields — nodeType, objectType, isRunnable, seq, properties, data, llmModel, aiAgent — are kept when omitted). Resurrection snapshots the prior state to revision history first (#976), and encryption is honored. A concurrent write can make this call lose a database deadlock; it then refuses with the retryable [memory_write_conflict] (re-run the same call).',
    SHAPE_HADRON_CREATE_NODE,
    async ({ urn: rawUrn, authoredWith, name, nodeType, objectType, isRunnable, role: rawRole, description, abstract, content, seq, tags, properties, data: nodeData, llmModel, aiAgent, edges, install }) => {
      // #2044: an App's install memory is written through the GraphQL operation (one write path
      // for the first-customisation create), not this inline parity writer.
      if (install) {
        if (edges || isRunnable) return textResult('`install` does not support `edges` or `isRunnable`; write those with a plain memory node.');
        return writeInstallNodeViaGraphql('create', install, {
          authoredWith,
          loc: rawUrn, name, nodeType, objectType, role: rawRole, description, abstract, content, seq, tags: tags as never,
          properties, data: nodeData, llmModel, aiAgent,
        });
      }
      // #1219 — this tool is an inline parity writer, NOT a writeNodeCore
      // delegate (#206), so the core's role normalization does not reach it:
      // normalize here, before the governance probe and the payload build.
      const role = normalizeRole(rawRole);
      // Spec 022: enforce qualification at the API boundary. Relative-form
      // URNs (e.g., `review:sort-imports` without org+memory) reject here
      // before any DB lookup runs.
      try {
        assertFullyQualifiedUrn(rawUrn, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return emptyNodeLocRefusal(rawUrn, 'loc') ?? refusalResult(refusalText(e));
        throw e;
      }

      // Split into memory URN + loc and resolve the memory.
      const { memoryUrn, loc, fragment } = splitNodeUrn(rawUrn);
      const fragRefusal = nodeFragmentRefusal(rawUrn, fragment);
      if (fragRefusal) return refusalResult(fragRefusal);
      // #1316: hidden from this caller ⇒ the missing branch; a reader keeps the denial.
      const memory = await resolveVisibleMemoryByUrn(auth, memoryUrn, 'write');
      if (!memory) {
        return refusalResult('Memory not found.');
      }
      const memoryId = memory.id;

      try {
        validateLocOrThrow(loc, 'loc');
      } catch (e) {
        return e instanceof GraphQLError && e.extensions.code === 'BAD_USER_INPUT' ? refusalResult(e.message) : toolErrorResult(e, () => (e as Error).message, 'amalit_create_node:validateLoc');
      }

      if (!(await canWriteToMemory(db, auth, memoryId, EXPLICIT_REF))) {
        return refusalResult(`Write access denied for this memory.${await explainWriteRefusal(db, auth, memoryId)}`);
      }
      // #4096: as amalit_create_parent_node — typed refusal, field named, before any write and after authorization.
      const unstorableCreate = unstorableTextRefusal({ name, description, abstract, content, tags, role: rawRole, nodeType, objectType, llmModel, aiAgent, properties, data: nodeData, ...edgeTextFields(edges) });
      if (unstorableCreate) return unstorableCreate;
      // #5733: a `__proto__` JSON key cannot be stored; the node core's refusal, after authorization and before any write.
      const reservedCreate = reservedJsonKeyRefusal({ properties, data: nodeData, ...edgeTextFields(edges) });
      if (reservedCreate) return reservedCreate;
      // #4039 (B4): an invalid entry condition on a conversation node never lands, before any write (parity with writeNodeCore).
      const entryRefusal = entryConditionRefusal(loc, nodeData);
      if (entryRefusal) return entryRefusal;

      // #1201 — the GOVERNED-KIND gate, on the state this create would PRODUCE.
      // Inline here for the same reason as on amalit_update_node: this handler
      // is a parity implementation of writeNodeCore (#206), not a delegate, and
      // MCP is the surface an agent actually reaches — which makes it the
      // threat this mechanism exists for rather than an afterthought. No
      // ownsKind is ever passed: there is deliberately no MCP door, and that
      // absence is what keeps the agent surface on the refused path.
      //
      // MERGED with whatever is at the loc, tombstone included (@copilot,
      // PR #1203 round 2) — the identical defect to the one fixed in
      // writeNodeCore, left behind here because this handler is a PARITY
      // implementation and I fixed one consumer of the shared rule and not the
      // other. This tool resurrects a soft-deleted row and preserves the fields
      // the caller omits, so the resulting state can be governed while the
      // input names nothing.
      //
      // The probe is read AFTER this point in the handler, so it is read here
      // instead; it is the same stale-read-for-payload-purposes row, and the
      // authoritative decision for a RACE is the one writeNodeCore takes under
      // the lock. What this closes is the ordinary, unraced case.
      const governedProbe = await db.node.findUnique({
        where: { loc_memoryId: { loc, memoryId } },
        select: { role: true, isRunnable: true, deletedAt: true, nodeType: true },
      });
      try {
        // #1606 (cor:dmo:110:04) — no generic create makes or resurrects a comment.
        assertNotCommentWrite(governedProbe?.nodeType, nodeType, 'create');
        // #2987 (V13): the seq gate for a create runs UNDER the lock, on the full locked row. It cannot run here:
        // this probe selects no seq (a same-seq tombstone recreation would read as a change), and it would answer
        // before the Channel gate, which lives in the lock helper (Beckett LOCAL review).
        assertGenericNodeWriteAllowed(governedProbe, { nodeType, role: normalizeRole(role) }, 'create');
        assertGovernedWrite(
          governedProbe,
          mergedGovernedState(governedProbe, { role, isRunnable }),
          'create',
          undefined,
          // A LIVE node at this loc makes any create a NODE_LOC_CONFLICT, the
          // create doors included (@codex, PR #1305).
          // …and only when that kind's door could replay this exact call.
          // Not for a RESURRECTION either (@codex, PR #1305 round 6): this
          // tool CLEARS the fields a resurrecting call omits, while the doors
          // PRESERVE them, so no door replays it. A route is offered only when
          // the loc holds no row at all — the conservative rule, closing the
          // class rather than chasing each field.
          governedProbe
            ? {}
            : {
                context: 'node-write',
                surface: 'mcp',
                canReplay: (kind) =>
                  mcpDoorCanReplay({ name, nodeType, objectType, isRunnable, role, description, abstract, content, seq, tags, properties, data: nodeData, llmModel, aiAgent, edges }, kind, 'create'),
              },
        );
      } catch (e) {
        if (e instanceof RoleGovernedError || isCommentGovernedError(e)) return refusalResult(`[role_governed] ${(e as Error).message}`);
        if (isSeqProtectedRefusal(e)) return refusalResult(`[seq_protected] ${e.message}`);
        throw e;
      }

      // Resolve edge targets BEFORE the source upsert so an
      // unresolvable target rolls back cleanly with no source-node
      // mutation (parallel to the GraphQL upsertNode resolver from
      // #106). Issue #107 review feedback.
      //
      // Spec 022: each edge target MUST be a fully-qualified URN (or an
      // ID-shape value via spec 007 dispatch). Pre-validate so short-loc
      // targets reject at the API boundary, before resolveEdgeRefs.
      let resolvedEdges: ResolvedEdge[] | null = null;
      const createdLinks: WrittenLink[] = []; // #6948: the links this call made new, for the reverse-link advice
      if (edges) {
        for (const edge of edges) {
          try {
            if (!isId(edge.targetUrn)) {
              assertFullyQualifiedUrn(edge.targetUrn, 'node');
            }
          } catch (e) {
            if (e instanceof UrnNotQualifiedError) {
              return refusalResult(`Edge target: ${refusalText(e)}`);
            }
            throw e;
          }
        }
        const r = await resolveEdgeRefs(
          edges.map((e) => ({
            targetId: e.targetUrn,
            name: e.name ?? null,
            loc: e.loc ?? null,
            description: e.description ?? null,
            isRunnable: e.isRunnable ?? null,
            type: e.type ?? null,
          })),
          memoryId,
          auth,
        );
        if ('error' in r) return refusalResult(r.error);
        resolvedEdges = r.resolved;
      }

      // A STALE read, kept for PAYLOAD PREPARATION only — never for a decision.
      // It supplies the create-payload `id`, the auto-assigned `seq` for a new
      // node, and the preserve-on-omit fallbacks for `objectType` / `properties`.
      // It is read before the loc write lock is taken, so it may be out of date
      // by the time anything is written; treat it as "what was probably there",
      // not as the state of the row.
      const existing = await db.node.findUnique({ where: { loc_memoryId: { loc, memoryId } } });

      // Issue #1181 — a LIVE node at (loc, memoryId) REFUSES rather than being
      // overwritten, which is parity with the two sibling surfaces: the GraphQL
      // `createNode` mutation (writeNodeCore mode 'create', spec 039 Phase 0 D1,
      // resolvers.mutation.node.ts) and the runner's own amalit_create_node tool
      // (src/lib/runner/tools/nodeTools.ts). Until that gate existed, one tool
      // name had two opposite behaviours on the operation that decides whether
      // the node at an address is still the same node — and the overwriting one
      // was the surface AGENTS drive, i.e. the callers least able to notice.
      //
      // That gate is NOT here, and no refusal short-circuits at this point: the
      // handler enters the transaction below for a free loc and an occupied one
      // alike, and the authoritative decision is a re-read taken there under the
      // loc's write lock. `existing` cannot make it — being pre-lock, two racing
      // calls both see no row. An early-out here would pass every test the real
      // gate passes while doing nothing in the one case that matters, so it is
      // deliberately absent rather than kept as a "fast path": a redundant check
      // that no test can distinguish from the authoritative one is how the
      // authoritative one gets deleted later.
      //
      // To be explicit for anyone pruning: the probe above still earns its
      // keep for the payload reasons listed on it. It is the GATE that is
      // absent here, not the READ.
      //
      // Issue #543 — amalit_create_node resurrects a SOFT-DELETED node at the
      // target loc (the gate tests liveness, so a tombstone falls through).
      // Writing to it must clear deletedAt/deletedBy, matching the GraphQL
      // createNode contract (resolvers.mutation.node.ts `isResurrect`). Note
      // this flag is derived from the STALE probe and is overridden inside the
      // transaction from the authoritative row. Without this the
      // update branch below writes the new fields but leaves the row flagged
      // deleted — the "worst of both worlds": findable nowhere, yet still
      // feeding compiled reads only via stale paths.
      const isResurrect = !!existing?.deletedAt;

      // Spec 031 — length-cap + trim-then-check the abstract before write.
      let normalizedAbstract: string | null;
      try {
        normalizedAbstract = normalizeAbstract(abstract) ?? null;
      } catch (e) {
        if (e instanceof NodeAbstractTooLongError) return refusalResult(e.message);
        throw e;
      }

      // Spec 032 — every call that REACHES a write writes the full set of
      // provided fields, so there is no field-level merge to reason about.
      // Since #1181 the calls that reach one are a fresh create and a
      // soft-deleted-node resurrection; a live loc returns before any write, so
      // read "every call writes" as scoped to those two rather than as the old
      // upsert-semantics claim. If the caller is supplying an abstract, the hash
      // is recomputed from the supplied content (FR-003). Null/empty content
      // with an abstract yields null hash (FR-007). No abstract → no hash
      // (FR-006). Hash is computed on plaintext content (FR-009).
      const nextAbstractOriginHash: string | null =
        normalizedAbstract !== null ? computeContentHash(content ?? null) : null;

      // Spec: cor:dmo:020:01 (Node ordering).
      // Auto-assign `seq` for a NEW node joining an already-ordered sibling
      // list (parity with the GraphQL upsertNode resolver). Create-only; an
      // explicit `seq` arg wins; an unordered / empty list leaves it null.
      // #443: root and nested allocation both read inside the write transaction (root under K).
      const createSeq = seq !== undefined ? seq : null;

      // Spec 041 (PR-2, closes #206 write-side): on an encrypted memory,
      // encrypt with this session's key — or REJECT when locked. Pre-041 the
      // MCP path silently stored plaintext rows into encrypted memories.
      // abstractOriginHash above is computed on PLAINTEXT (FR-009), before
      // this envelope; the enqueueNodeEmbedding call below keeps the
      // in-closure plaintext (FR-027 prompt-drain).
      const memEncRow = await db.memory.findUnique({
        where: { id: memoryId },
        select: { isEncrypted: true, schema: true },
      });
      // Payload diff hint only. #1186 validates resulting schema fields from
      // the locked row in snapshotOverwrittenNode, never from this probe.
      const resultObjectType =
        objectType !== undefined ? (objectType.trim() || null) : (existing?.objectType ?? null);
      let storedContent = content ?? null;
      let storedAbstract = normalizedAbstract;
      let storedData = (nodeData ?? undefined) as unknown;
      if (memEncRow?.isEncrypted) {
        const key = sessionKeyCache.getByMemoryId(memoryId);
        if (!key) {
          return textResult(
            'This memory is encrypted and locked — call amalit_unlock_memory first (spec 041).',
          );
        }
        const enc = encryptNodeFieldsWithKey(
          { content: storedContent, abstract: storedAbstract, data: storedData ?? null },
          key,
        );
        storedContent = enc.content ?? null;
        storedAbstract = enc.abstract ?? null;
        storedData = enc.data ?? undefined;
      }

      const upsertArgs = {
        where: { loc_memoryId: { loc, memoryId } },
        create: {
          id: existing?.id ?? generateId(),
          memoryId,
          loc,
          name,
          nodeType: nodeType ?? 'info',
          objectType: objectType?.trim() || null,
          isRunnable: isRunnable ?? null,
          role: role ?? null,
          description: description ?? null,
          abstract: storedAbstract,
          abstractOriginHash: nextAbstractOriginHash,
          content: storedContent,
          revisionContentHash: revisionStateHashRefreshMarker(),
          seq: createSeq,
          tags: tags ?? [],
          properties: properties as any ?? undefined,
          data: storedData as any ?? undefined,
          llmModel: llmModel ?? null,
          aiAgent: aiAgent ?? null,
          createdBy: auth.clientId ?? null,
        },
        update: {
          name,
          ...(nodeType ? { nodeType } : {}),
          ...(objectType !== undefined ? { objectType: objectType.trim() || null } : {}),
          ...(isRunnable !== undefined ? { isRunnable } : {}),
          ...(role !== undefined ? { role } : {}),
          description: description ?? null,
          abstract: storedAbstract,
          abstractOriginHash: nextAbstractOriginHash,
          content: storedContent,
          revisionContentHash: revisionStateHashRefreshMarker(),
          // seq is structural ordering, not content: preserve it on update when
          // omitted (parity with the upsertNode resolver) so a content-only
          // re-write doesn't wipe a node out of its ordered list (PR #309 review).
          ...(seq !== undefined ? { seq } : {}),
          tags: tags ?? [],
          ...(properties !== undefined ? { properties: properties as any } : {}),
          ...(nodeData !== undefined ? { data: storedData as any } : {}),
          ...(llmModel ? { llmModel } : {}),
          ...(aiAgent ? { aiAgent } : {}),
          // Resurrect a soft-deleted node on write (#543).
          ...(isResurrect ? { deletedAt: null, deletedBy: null } : {}),
          updatedBy: auth.clientId ?? null,
        } as any,
      };

      /**
       * #976 — snapshot the row this "create" is about to OVERWRITE.
       * amalit_create_node WAS create-OR-update (#543), and its update branch
       * used to write no NodeRevision at all, so re-minting an existing loc
       * destroyed the prior content with no recoverable history — while every
       * sibling surface snapshots (amalit_update_node, amalit_replace_text and
       * amalit_update_node_data via the resolver, amalit_move_node, and
       * writeNodeCore's own `if (existing)` branch).
       *
       * Since #1181 a LIVE row is refused before reaching here, so the only row
       * this can still overwrite is a SOFT-DELETED one being resurrected. That
       * narrows what it protects but does not retire it: a tombstone's content
       * is still real content, and losing it silently was the #976 defect.
       *
       * The create-vs-overwrite decision is made HERE, under the loc's write
       * lock — never from the `existing` probe above, which is read before the
       * transaction and can be stale by the time we write (PR #977 review, both
       * bots: two concurrent calls both see no row, one creates, and the other
       * would overwrite it believing it created it). Returns the pre-write row
       * so the caller can also derive the resurrect decision from it.
       *
       * On an encrypted memory this stores the at-rest CIPHERTEXT row,
       * deliberately — same contract as amalit_update_node. `changes` compares
       * against the values this upsert will actually write, which for the
       * clobber-semantics fields (description/abstract/content/tags) is the
       * resolved `?? null` / `?? []` value, not the raw argument.
       */
      let takeOverwriteSnapshot: (() => Promise<unknown>) | null = null;
      const snapshotOverwrittenNode = async (tx: Prisma.TransactionClient) => {
        takeOverwriteSnapshot = null;
        const prior = await tx.node.findUnique({
          where: { loc_memoryId: { loc, memoryId } },
          select: { id: true },
        });
        if (prior) await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${prior.id} FOR UPDATE`;
        let pre = prior ? await tx.node.findUnique({ where: { id: prior.id } }) : null;
        if (pre && (pre.loc !== loc || pre.memoryId !== memoryId)) {
          throw new NodeMovedDuringWriteError(
            `[write_conflict] the node at "${loc}" moved while this write waited — re-read and retry.`,
          );
        }
        if (pre && !pre.deletedAt) throw LIVE_LOC_CONFLICT;
        // #1186: use the locked tombstone, or the new-row input when absent,
        // before reconciliation/snapshot can produce any revision side effect.
        await validateNodeSchemaOnWrite(
          tx, memoryId,
          objectType !== undefined ? (objectType.trim() || null) : pre?.objectType,
          properties !== undefined ? properties : pre?.properties,
        );
        if (!pre) return null;
        await ensureCurrentNodeRevisionInTransaction(tx, pre.id, { expectedMemoryId: memoryId });
        pre = await tx.node.findUniqueOrThrow({ where: { id: pre.id } });
        const overwritten = pre;
        // #6360 (Bianca P2-1) — the snapshot reads the claim `assertAuthoring` judges below: taken after it.
        takeOverwriteSnapshot = () => createNodeRevision(tx, {
          id: generateId(),
          ...buildNodeRevisionSnapshot(overwritten, editorFromAuth(auth), {
            changes: diffNodeChanges(overwritten, {
              name,
              nodeType,
              objectType: resultObjectType,
              isRunnable,
              description: description ?? null,
              abstract: storedAbstract,
              content: storedContent,
              // #1127 review — an overwrite that only re-stamps the
              // fingerprint is still a change to restorable state, so this
              // snapshot reports it. NOT every diff caller passes this field
              // (@copilot, same review): the move paths omit it because a move
              // cannot change the hash, `restoreNodeRevision` already carries
              // it via restorableNodeFields, and the GraphQL upsert computes
              // its hash AFTER its diff — the same ordering this tool had. That
              // last one is a cosmetic omission rather than the defect fixed
              // here: with no `abstractStillAccurate` on that surface, a hash
              // change always rides along with an abstract or content change
              // the diff already names, so `changes` is never empty there.
              abstractOriginHash: nextAbstractOriginHash,
              seq,
              tags: tags ?? [],
              properties,
              data: storedData,
              llmModel,
              aiAgent,
            }),
          }),
        });
        return pre;
      };

      // #664 (Model A — see nodeSubtreeLock.ts): serialize this create against a
      // concurrent ancestor-delete by holding advisory locks on the node's
      // ancestor path across the upsert, matching the GraphQL createNode path.
      // READ COMMITTED (the default) is required so the delete's descendant
      // count sees this row once our commit releases the lock.
      //
      // #976: EVERY write takes the transaction now, root-level locs included.
      // Two reasons, both about the snapshot: it must commit with the write it
      // records (else a failed upsert leaves an orphan revision —
      // amalit_move_node is the precedent), and the create-vs-overwrite
      // decision must be made under the loc's own write lock. Deciding from the
      // pre-transaction `existing` probe lost a revision under concurrency: two
      // calls both saw no row, one created it, the other overwrote it on the
      // create branch (PR #977 review, both bots). lockLocForWrite takes the
      // same key as an ancestor-create and as lockNodeForDelete. This path
      // declares ancestors plus own-loc together, then re-enters only subsets (#2054).
      // #1181 — thrown from INSIDE the transaction by the authoritative gate
      // below and mapped to a refusal outside it. A sentinel rather than a
      // string match: throwing aborts the transaction, which is exactly what we
      // want (no revision written, no upsert), and identity comparison cannot
      // be confused with a genuine Prisma error.
      const LIVE_LOC_CONFLICT = Symbol('live-loc-conflict');

      let upserted;
      try {
        // #5855: reviving a tombstone at the memory's slug loc fires the #5640 root-page clear trigger, whose `UPDATE
        // memories` can deadlock with another share holder of the row this transaction holds FOR SHARE
        // (assertMemoryEncryptionStateForWrite). A 40P01 aborts the whole transaction, so the whole transaction is re-run,
        // as amalit_delete_node does (#5798): every gate and lock below is taken again, and nothing in it writes outside
        // the database. Past DEADLOCK_RETRIES the 40P01 answers the typed [memory_write_conflict] (#1777).
        upserted = await withTaskUsed(recoveryCtx(), authoredWith, null, () => mapDeadlockToMemoryWriteConflictError(memoryId, () => retryOnDeadlock(() => db.$transaction(async (tx) => {
          // #443: a second root allocation in one transaction is refused before ANY lock of its own is taken.
          if (seq === undefined && !loc.includes(':')) await assertRootAllocationAllowed(tx, memoryId);
          // #2206 (Xan's parity ruling on #2233): an Agent definition's authority before any memory/node/loc lock.
          await memoryAccessRules().writeAuthorityLocks.definition({ tx, actorUserId: auth.userId ?? null, memoryId });
          if (resolvedEdges !== null) {
            await lockOutgoingEdgeMemories(tx, memoryId, resolvedEdges);
          }
          await acquireLockSet(tx, [...ancestorLocs(loc), loc].map(loc => ({ memoryId, loc })));
          await lockAncestorsForCreate(tx, memoryId, loc); // subset; no-op at a root-level loc
          await lockLocForWrite(tx, memoryId, loc);

          // #1181 — THE AUTHORITATIVE live-collision gate, and the ONLY one.
          // The pre-transaction `existing` probe far above is payload
          // preparation, not a first line of defence: it is read before this
          // lock, so two racing calls both see no row (the same staleness #977
          // fixed for the snapshot decision, one line below, for the same
          // reason). Re-reading here, under the loc's own write lock, is what
          // makes the refusal true: the second caller sees the first's
          // committed row and is told, instead of overwriting it through the
          // upsert's update branch.
          //
          // This is what makes create-over-a-live-loc genuinely unreachable
          // rather than merely unlikely, and it is the property #1178 needs from
          // a citation allocator — one attempt, a typed refusal, no lease.
          const authoritative = await tx.node.findUnique({
            where: { loc_memoryId: { loc, memoryId } },
          });
          if (authoritative && !authoritative.deletedAt) throw LIVE_LOC_CONFLICT;

          // #1777 D1777-fence: the memory row (FOR SHARE, with the live write-access recheck) before the tombstone's node row.
          const { memoryClass } = await assertMemoryEncryptionStateForWrite(tx, memoryId, memEncRow?.isEncrypted ?? false, auth);
          if (authoritative) {
            await tx.$queryRaw`SELECT "id" FROM "nodes" WHERE "id" = ${authoritative.id} FOR UPDATE`;
            // #1777 D1777-fence (LOCAL F1): access revoked while this write waited on the tombstone's row still refuses.
            await assertLockedMemoryWriteAccess(tx, auth, memoryId);
          }

          const pre = await snapshotOverwrittenNode(tx);
          // #2987 — re-judged on the locked tombstone, before anything is written.
          assertGenericSeqWriteAllowed(pre, nodeType, seq, 'create');

          // #1330 — H1 strict sub-roles, as writeNodeCore judges them (this
          // handler is its parity implementation, so the gate is repeated here).
          // Judged on `pre`, the tombstone as LOCKED by the snapshot, not on the
          // unlocked `authoritative` read: a writer that takes no loc lock (git
          // sync) could change the tombstone's role in between, and a stale
          // prior role would make an undeclared one read as unchanged (#1400
          // review). A refusal rolls the snapshot back with everything else.
          await assertRoleDeclaredForWrite(tx, memoryId, {
            role: role === undefined ? (pre?.role ?? null) : role,
            priorRole: pre?.role ?? null,
            runnableAfter: mergedGovernedState(pre, { role, isRunnable }).isRunnable,
          });
          // #1331 — the writer level of the role before AND after, on the locked tombstone.
          await assertRoleWritersForWrite(tx, auth, memoryId, {
            priorRole: pre?.role ?? null,
            nextRole: role === undefined ? (pre?.role ?? null) : role,
            priorRunnable: pre?.isRunnable ?? null,
            nextRunnable: mergedGovernedState(pre, { role, isRunnable }).isRunnable,
          });
          // #1328 — parity with writeNodeCore: a new row or a revived tombstone
          // is authored, with the tombstone's role judged on the locked row.
          const authoredStamp = await assertAuthoring(tx, memoryId, {
            priorRole: pre?.role ?? null, priorRunnable: pre?.isRunnable ?? null,
            role: role === undefined ? (pre?.role ?? null) : role,
            runnable: mergedGovernedState(pre, { role, isRunnable }).isRunnable,
            mintHuman: true, authoredChange: true,
          }, attestedAuthoring(recoveryCtx(), authoredWith));
          await takeOverwriteSnapshot?.();
          // #5489 review (Ella F1, Bob P2) — the task-role CHECK, typed, on the locked tombstone or the new row, after the gates.
          assertTaskRoleRunnable({ ...mergedGovernedState(pre, { role, isRunnable }), nodeType: nodeType ?? pre?.nodeType ?? null });
          // #6153 — parity with writeNodeCore: an instruction role is placed in a system memory, under a known kind; the
          // locked tombstone as it was is admitted.
          assertInstructionPlacement({
            prior: pre ? { role: pre.role, memoryId: pre.memoryId } : null,
            next: { role: role === undefined ? (pre?.role ?? null) : role, memoryId, memoryClass },
          });
          // #6228, #6248 — parity with writeNodeCore: some memories take no spec. This tool clears omitted tags.
          await assertSpecPlacement(tx, { prior: pre, next: { role: role === undefined ? pre?.role : role, tags: tags ?? [], memoryId } });
          // #5019 (cor:dmo:060:19) — the resulting node in plaintext: this tool clears an omitted body or description, and a
          // revived tombstone keeps its omitted data and properties. #5160: after the role and authoring gates, as in
          // writeNodeCore; the snapshot above rolls back with a refusal. A kept field is measured at rest (ciphertext, never
          // smaller than its plaintext) only when the key lapses during this call: without one the call was refused above.
          assertNodeContentSize(() => {
            const sizeKey = memEncRow?.isEncrypted ? sessionKeyCache.getByMemoryId(memoryId) : null;
            return resultingNodeContent(
              { content: content ?? null, description: description ?? null, data: nodeData, properties },
              pre && sizeKey ? decryptNodeFieldsWithKey({ ...pre }, sizeKey) : pre,
            );
          });
          // #1460 — the locked tombstone can retain vectors from its old
          // plaintext. Purge both kinds before the upsert makes it searchable.
          if (pre?.deletedAt) {
            await tx.nodeEmbedding.deleteMany({ where: { nodeId: pre.id } });
            await tx.node.updateMany({ where: { id: pre.id }, data: { embeddingTruncatedChunks: null } });
          }
          // Invalidate an old in-flight embed before the asynchronous enqueue
          // restamps the marker after commit.
          const indexed = pre?.deletedAt
            ? await tx.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { vectorIndexEnabled: true, class: true } })
            : null;
          const revivedPendingAt = pre?.deletedAt
            ? pendingAtForRevival(pre.embeddingPendingAt, memoryIsVectorIndexed(indexed!))
            : undefined;
          // #443: nested siblings already share the held immediate-parent key.
          // Allocate on this writing transaction only after that wait.
          // A ROOT has no parent key: it takes K (held to commit) before the read.
          // Keyed on the AUTHORITATIVE read under the locks, not the stale pre-transaction probe: a row that appeared after
          // the probe must not make this root take K after its FOR UPDATE and revision writes.
          const autoSeq = seq === undefined && pre == null;
          if (autoSeq && !loc.includes(':')) await lockRootSiblings(tx, memoryId);
          const nestedSeq = autoSeq ? await nextSiblingSeq(tx, memoryId, loc) : null;
          // #5015 (cor:acl:150:04) — every write that reaches here adds a live node (a live loc refused above): an insert,
          // or a tombstone revived. The memory row is held FOR SHARE (assertMemoryEncryptionStateForWrite), so the owner
          // read is the one at commit; the owner-limit key is this write's last lock (gate ruling 5).
          // #5390 — parity with writeNodeCore: a conversation, stage or prompt node also gets its missing container parents,
          // under the ancestor keys held above, counted with it (cor:acl:150:04).
          const containers = await missingContainerParents(tx, memoryId, [loc]);
          await requireNodeHeadroom(tx, { memoryId, amount: 1n + BigInt(containers.length), caller: ownerLimitCaller(auth) });
          await createContainerParents(tx, memoryId, containers, auth.clientId ?? null);
          const written = await tx.node.upsert({
            ...upsertArgs,
            create: { ...upsertArgs.create, ...(authoredStamp ?? {}), ...(nestedSeq != null ? { seq: nestedSeq } : {}) },
            // Resurrect (#543) on the authoritative row, not the stale probe: a
            // tombstone that appeared after it would otherwise stay flagged
            // deleted while taking the new content.
            update: {
              ...upsertArgs.update,
              ...(pre ? (authoredStamp ?? clearNodeAuthorship()) : {}),
              ...(pre?.deletedAt ? { deletedAt: null, deletedBy: null, embeddingPendingAt: revivedPendingAt } : {}),
            } as any,
          });
          if (resolvedEdges !== null) {
            const edgeError = await replaceOutgoingEdgesInTransaction(tx, {
              sourceNodeId: written.id,
              sourceLoc: written.loc,
              sourceMemoryId: written.memoryId,
              resolved: resolvedEdges,
              createdBy: auth.clientId ?? null,
            }, createdLinks);
            if (edgeError) throw new InlineEdgeEndpointError(edgeError);
          }
          await applyIncludesInTransaction(tx, written, content ?? null, auth, null);
          written.embeddingWorkToken = await stampEmbeddingObligation(tx, written.id, written.memoryId);
          return written;
        }))));
      } catch (e) {
        if (e instanceof MemoryWriteConflictError) return refusalResult(e.message); // #1777: retryable, typed
        // #2622: this tool writes through its own inline Prisma calls (not
        // writeNodeCore), so the #992 per-chat seq conflict must be typed HERE
        // or the caller sees a raw internal error instead of the named refusal.
        if (isChatSeqUniqueViolation(e)) {
          return refusalResult(`[chat_message_seq_conflict] ${CHAT_SEQ_CONFLICT_MESSAGE}`);
        }
        if (e instanceof NodeSchemaViolation) return refusalResult(`Schema violation: ${e.message}`);
        if (e === LIVE_LOC_CONFLICT) {
          return refusalResult(`Node already exists at "${rawUrn}" — use amalit_update_node.`);
        }
        if (e instanceof RoleNotDeclaredError) return refusalResult(`[role_not_declared] ${e.message}`);
        if (isSeqProtectedRefusal(e)) return refusalResult(`[seq_protected] ${e.message}`);
        if (isTaskRoleNotRunnableRefusal(e)) return refusalResult(`[task_role_not_runnable] ${TASK_ROLE_NOT_RUNNABLE_MESSAGE}`);
        const placementText = instructionPlacementRefusalText(e);
        if (placementText) return refusalResult(placementText);
        const includeText = includeRefusalText(e);
        if (includeText) return refusalResult(includeText);
        const writerRefusal = roleWriterRefusalText(e);
        if (writerRefusal) return refusalResult(writerRefusal);
        if (e instanceof InlineEdgeEndpointError) return refusalResult(e.message);
        if (e instanceof EdgeLocConflictError) return refusalResult(e.message);
        if (e instanceof MemoryEncryptionChangedDuringWriteError) return refusalResult(e.message);
        if (e instanceof MemoryWriteAccessChangedDuringWriteError) return refusalResult(e.message);

        throw e;
      }

      // Resolve any PendingEdges waiting for this node (by ID or loc).
      // Spec 037: the promoted Edge lives in its SOURCE node's memory and
      // gets a loc (the pending edge's authored loc, else derived from the
      // source loc + name + this newly-arrived target's loc).
      const pendingByLoc = await db.pendingEdge.findMany({ where: { targetId: loc } });
      const pendingById = await db.pendingEdge.findMany({ where: { targetId: upserted.id } });
      const pendingIds = new Set([...pendingByLoc, ...pendingById].map((pending) => pending.id));
      for (const pendingId of pendingIds) {
        await promotePendingEdgeForTarget(pendingId, upserted.id);
      }

      // Record usage event (#796 memoryId + 046 FR-001 attribution, as in
      // amalit_get_node's event — see the shared recorder).
      nodesUsed(db, 'write', { id: upserted.id, loc, memoryId }, auth);

      // Announce the write (event pivot): the git mirror subscriber re-reads
      // and mirrors — this replaced the re-fetch + direct writeNodeToGit.
      // Note: on an ENCRYPTED memory the subscriber punts, so MCP writes
      // (which store plaintext on the row, #206) no longer git-mirror there —
      // acceptable in the #206 gray zone and safer than pushing maybe-mixed
      // rows.
      void publishNodeWritten({
        nodeId: upserted.id,
        memoryId,
        ownerRepo: '',
        clientId: auth.clientId,
      });

      // 033 — (re-)embed on write. MCP stores plaintext on the row (#206), and
      // `content`/`normalizedAbstract` are plaintext here.
      void enqueueNodeEmbedding(db, {
        nodeId: upserted.id,
        workToken: upserted.embeddingWorkToken,
        memoryId,
        plaintext: { content: content ?? null, abstract: normalizedAbstract },
      });

      const savedUrn = await nodeUrn(loc, memoryId);
      // #322: return the stable PK too — edges/replies created against the URN
      // break if the node is later moved/renamed; the id never changes.
      // #2048 (cor:agt:040:13): a boot-prompt source's link-lint warnings ride on the result; they never block the write.
      return textResult(`Node saved: ${savedUrn} (id: ${upserted.id})${renderIncludePinWarnings(await safePlainPinWarnings(scopeCtx(), { memoryId }, content))}${await writeLint(upserted.id)}${renderReverseEdgeAdvice(await mcpReverseEdgeWarnings(auth, createdLinks))}`);
    },
  );

  // ── amalit_update_node ────────────────────────────────────────────────────────

  server.tool(
    'amalit_update_node',
    'Partially update an existing node. Only the fields you provide are changed — everything else is preserved. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>). Pass expectedRevision from amalit_get_node to refuse atomically if the node changed since you read it. A concurrent write can make this call lose a database deadlock; it then refuses with the retryable [memory_write_conflict] (re-run the same call).',
    SHAPE_HADRON_UPDATE_NODE,
    async (mcpArgs) => {
      const { urn: rawUrn, authoredWith, expectedRevision, name, nodeType, objectType, isRunnable, role: rawRole, description, abstract, content, appendContent, prependContent, separator, abstractStillAccurate, seq, tags, properties, data: nodeData, llmModel, aiAgent, edges, addEdges: rawAddEdges, removeEdges: rawRemoveEdges, reason, install } = mcpArgs;
      // #4929 (item 4): an empty addEdges / removeEdges is absent, exactly as if omitted (no write, snapshot, event or receipt line). Not `edges`: `edges: []` still clears (cor:api:210:02).
      const addEdges = rawAddEdges?.length ? rawAddEdges : undefined;
      const removeEdges = rawRemoveEdges?.length ? rawRemoveEdges : undefined;
      // #340: append/prepend join the body read under the row lock (inside the transaction below). The argument refusals need
      // no read, so they come first and write nothing.
      const appending = appendContent !== undefined || prependContent !== undefined;
      if (content !== undefined && appending) {
        return refusalResult('`content` cannot be combined with `appendContent` or `prependContent`: `content` replaces the whole body, the other two add to it. Send one or the other.');
      }
      if (separator !== undefined && !appending) {
        return refusalResult('`separator` applies only with `appendContent` or `prependContent`.');
      }
      if (install) {
        // #340: writeInstallNodeViaGraphql has no append, so the new arguments are refused here rather than dropped.
        if (edges || addEdges || removeEdges || isRunnable || abstractStillAccurate || appending || separator !== undefined) return textResult('`install` does not support `edges`, `addEdges`, `removeEdges`, `isRunnable`, `abstractStillAccurate`, `appendContent`, `prependContent` or `separator`.');
        return writeInstallNodeViaGraphql('update', install, {
          authoredWith,
          loc: rawUrn, expectedRevision, name, nodeType, objectType, role: rawRole, description, abstract, content, seq, tags: tags as never,
          properties, data: nodeData, llmModel, aiAgent, reason,
        });
      }
      // #1219 — inline parity writer, not a writeNodeCore delegate (#206):
      // normalize before mergedGovernedState, the door replay and the payload.
      const role = normalizeRole(rawRole);
      // Spec 022: qualification at the API boundary.
      try {
        assertFullyQualifiedUrn(rawUrn, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
        throw e;
      }

      const { memoryUrn, loc, fragment } = splitNodeUrn(rawUrn);
      const fragRefusal = nodeFragmentRefusal(rawUrn, fragment);
      if (fragRefusal) return refusalResult(fragRefusal);
      // #1316: hidden from this caller ⇒ the missing branch; a reader keeps the denial.
      const memory = await resolveVisibleMemoryByUrn(auth, memoryUrn, 'write');
      if (!memory) {
        return refusalResult('Memory not found.');
      }

      // Auth BEFORE any node-existence probe: returning "not found" for an
      // existing-but-forbidden node while "access denied" for others would be
      // a membership oracle (Gemini review). Gate on the resolved memory.id
      // first — matches amalit_create_node's auth-first ordering.
      if (!(await canWriteToMemory(db, auth, memory.id, EXPLICIT_REF))) {
        return refusalResult(`Write access denied for this memory.${await explainWriteRefusal(db, auth, memory.id)}`);
      }
      // #860: `edges` replaces the whole set; the additive pair is a different intent, so the two never combine.
      // Judged after authorization (no oracle) and before any write or edge resolution.
      if (edges !== undefined && (addEdges !== undefined || removeEdges !== undefined)) {
        return refusalResult('`edges` replaces the whole outgoing set and cannot be combined with `addEdges` or `removeEdges`; use `addEdges` / `removeEdges` alone to change some edges and keep the rest.');
      }
      // #4096: typed refusal for caller text carrying a NUL, after authorization and before any write.
      const unstorableUpdate = unstorableTextRefusal({ name, description, abstract, content, appendContent, prependContent, separator, tags, role: rawRole, nodeType, objectType, llmModel, aiAgent, reason, properties, data: nodeData, removeEdgeRefs: removeEdges, ...edgeTextFields(edges ?? addEdges) });
      if (unstorableUpdate) return unstorableUpdate;
      // #5733: as amalit_create_node.
      const reservedUpdate = reservedJsonKeyRefusal({ properties, data: nodeData, ...edgeTextFields(edges ?? addEdges) });
      if (reservedUpdate) return reservedUpdate;
      // #4039 (B4): the same save-time check as amalit_create_node, before any write.
      const entryRefusal = entryConditionRefusal(loc, nodeData);
      if (entryRefusal) return entryRefusal;
      // Spec 049 S4: an in-place update takes no lock, so the gate is explicit.
      try {
        await assertLocWritable(db, memory.id, loc, 'update');
      } catch (e) {
        if (e instanceof LocProtectedError) return refusalResult(`[loc_protected] ${e.message}`);
        if (e instanceof NodeMovedDuringWriteError) return refusalResult(e.message);
        throw e;
      }

      const existing = await db.node.findUnique({
        where: { loc_memoryId: { loc, memoryId: memory.id } },
      });

      // #1201 — the GOVERNED-KIND gate, on the RESULTING state. This handler is
      // an INLINE parity implementation of writeNodeCore (#206), not a delegate,
      // so the gate has to be here too: MCP is the surface an agent actually
      // reaches, which makes it the threat this mechanism exists for rather
      // than an afterthought. Never passes an ownsKind — there is no MCP door,
      // by design.
      try {
        // #1606 (cor:dmo:110:04) — no generic update edits, makes or unmakes a comment.
        assertNotCommentWrite(existing?.nodeType, nodeType, 'update');
        // #2987 (V13) — see amalit_create_node; judged only for a live row, a missing one is NODE_NOT_FOUND below.
        if (existing && !existing.deletedAt) assertGenericSeqWriteAllowed(existing, nodeType, seq, 'update');
        // #5453 Ask 5: the compiled-node guard alone. A worker session's update of a source or a rule needs no grant.
        assertGenericNodeWriteAllowed(existing, { nodeType, role: normalizeRole(role) }, 'update');
        assertGovernedWrite(
          existing,
          mergedGovernedState(existing, { role, isRunnable }),
          'update',
          undefined,
          // A route only for a LIVE node (a tombstone is NODE_NOT_FOUND to the
          // update doors too) and a call the door could replay (@codex, #1305).
          existing && existing.deletedAt == null
            ? {
                context: 'node-write',
                surface: 'mcp',
                canReplay: (kind) =>
                  // #340: appendContent/prependContent/separator are carried by no governed door, so a call with them never replays.
                  mcpDoorCanReplay({ name, nodeType, objectType, isRunnable, role, description, abstract, content, appendContent, prependContent, separator, abstractStillAccurate, seq, tags, properties, data: nodeData, llmModel, aiAgent, edges, addEdges, removeEdges, reason, expectedRevision }, kind, 'update'),
              }
            : {},
        );
      } catch (e) {
        if (e instanceof RoleGovernedError || isCommentGovernedError(e)) return refusalResult(`[role_governed] ${(e as Error).message}`);
        if (isSeqProtectedRefusal(e)) return refusalResult(`[seq_protected] ${e.message}`);
        throw e;
      }

      // A soft-deleted node is treated as not-found here (#543), mirroring the
      // GraphQL update-mode contract (resolvers.mutation.node.ts) and every MCP
      // read/find/list path, which all exclude deletedAt. amalit_update_node is
      // a partial update, not a resurrect — a caller who wants a deleted loc
      // back must recreate it via amalit_create_node (which resurrects).
      if (!existing || existing.deletedAt) {
        return refusalResult('Node not found');
      }

      // Resolve edge targets BEFORE the revision snapshot + node update
      // so an unresolvable target rolls back cleanly with no source-
      // node mutation. Issue #107 review feedback.
      //
      // Spec 022: pre-validate edge URN qualification (matches amalit_create_node).
      let resolvedEdges: ResolvedEdge[] | null = null;
      if (edges !== undefined) {
        for (const edge of edges) {
          try {
            if (!isId(edge.targetUrn)) {
              assertFullyQualifiedUrn(edge.targetUrn, 'node');
            }
          } catch (e) {
            if (e instanceof UrnNotQualifiedError) {
              return refusalResult(`Edge target: ${refusalText(e)}`);
            }
            throw e;
          }
        }
        const r = await resolveEdgeRefs(
          edges.map((e) => ({
            targetId: e.targetUrn,
            name: e.name ?? null,
            loc: e.loc ?? null,
            description: e.description ?? null,
            isRunnable: e.isRunnable ?? null,
            type: e.type ?? null,
          })),
          existing.memoryId,
          auth,
        );
        if ('error' in r) return refusalResult(r.error);
        resolvedEdges = r.resolved;
      }

      // #860: the additive pair. addEdges takes exactly what `edges` takes, through the same resolver; removeEdges names
      // edges of THIS node by the identifier amalit_delete_edge takes. Both are resolved before any write.
      let resolvedAdds: ResolvedEdge[] | null = null;
      const updatedLinks: WrittenLink[] = []; // #6948: the links this call made new, for the reverse-link advice
      if (addEdges !== undefined) {
        for (const edge of addEdges) {
          try {
            if (!isId(edge.targetUrn)) assertFullyQualifiedUrn(edge.targetUrn, 'node');
          } catch (e) {
            if (e instanceof UrnNotQualifiedError) return refusalResult(`Edge target: ${refusalText(e)}`);
            throw e;
          }
        }
        const r = await resolveEdgeRefs(
          addEdges.map((e) => ({
            targetId: e.targetUrn,
            name: e.name ?? null,
            loc: e.loc ?? null,
            description: e.description ?? null,
            isRunnable: e.isRunnable ?? null,
            type: e.type ?? null,
          })),
          existing.memoryId,
          auth,
        );
        if ('error' in r) return refusalResult(r.error);
        resolvedAdds = r.resolved;
      }
      let removeTargets: Array<{ edgeId: string; ref: string; memoryId: string }> | null = null;
      if (removeEdges !== undefined) {
        removeTargets = [];
        const seen = new Set<string>();
        for (const ref of removeEdges) {
          // The one answer deleteEdge gives for an unknown, foreign or unreadable edge: no existence oracle.
          const notFound = refusalResult('Edge not found');
          let edgeId: string;
          try {
            ({ id: edgeId } = await resolveEdgeRef(db, ref));
          } catch (e) {
            if (e instanceof EdgeNotFoundError) return notFound;
            if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
            throw e;
          }
          const owned = await db.edge.findUnique({ where: { id: edgeId }, select: { sourceId: true, memoryId: true } });
          // Scoped to this node's own outgoing edges: another node's edge, in any memory, is not found here.
          if (!owned || owned.sourceId !== existing.id || owned.memoryId !== existing.memoryId) return notFound;
          if (seen.has(edgeId)) continue;
          seen.add(edgeId);
          removeTargets.push({ edgeId, ref, memoryId: owned.memoryId });
        }
      }
      const edgeWrite = resolvedEdges !== null || resolvedAdds !== null || removeTargets !== null;
      // True only while the removal loop runs, so its refusal mappings never reformat an unrelated refusal on a combined call.
      let removing = false;
      const edgeReceipt = { removed: 0, added: 0, unchanged: 0 };

      // Spec 031 — length-cap + trim-then-check the abstract BEFORE the
      // revision snapshot, so an over-cap abstract aborts cleanly without
      // mutating either the row or the revision history.
      let normalizedAbstract: string | null | undefined;
      try {
        normalizedAbstract = normalizeAbstract(abstract);
      } catch (e) {
        if (e instanceof NodeAbstractTooLongError) return refusalResult(e.message);
        throw e;
      }

      // Spec 041 (PR-2, PR-517 review): the encrypted-memory gate runs
      // BEFORE any side effect — a locked rejection must leave NO trace,
      // including the revision-history row below (Codex P2).
      const updMemEnc = await db.memory.findUnique({
        where: { id: existing.memoryId },
        select: { isEncrypted: true, schema: true },
      });
      // #1186: resulting-state schema validation runs under the row lock.
      const updKey = updMemEnc?.isEncrypted
        ? sessionKeyCache.getByMemoryId(existing.memoryId)
        : null;
      // #340 (v1, Xavier's disposition): no append/prepend on an encrypted memory, locked or not. A wrong join of a
      // decrypted body would corrupt the ciphertext silently; send the whole body as `content` instead. A memory that
      // becomes encrypted while this write waits is refused by assertMemoryEncryptionStateForWrite under the lock.
      if (appending && updMemEnc?.isEncrypted) {
        return refusalResult('[append_unsupported_encrypted] `appendContent` and `prependContent` are not supported on an encrypted memory. Read the node and send the whole new body as `content`.');
      }
      if (updMemEnc?.isEncrypted && !updKey) {
        return textResult(
          'This memory is encrypted and locked — call amalit_unlock_memory first (spec 041).',
        );
      }

      // Spec 041 (PR-517 review, Codex P2): decrypt `existing` in place NOW
      // — everything below (the abstractOriginHash matrix, the embedding
      // enqueue's fallback plaintext) treats existing.content/abstract as
      // PLAINTEXT. Without this, an abstract-only update hashes ciphertext
      // (false-stale forever) and a content-only update embeds ciphertext.
      if (updKey) {
        decryptNodeFieldsWithKey(existing, updKey);
      }

      // Spec 032 — abstractOriginHash partial-update matrix (10 rows from
      // the contract; #1126 added the abstractStillAccurate row). Drives off whether `normalizedAbstract` was
      // supplied (undefined = preserve, null = clear, string = set).
      // Hash always computed on plaintext per FR-009 (existing.* is
      // plaintext here — decrypted above for encrypted memories).
      // #340: the same rule runs again under the lock on the joined body when this call appends or prepends.
      const nextAbstractOriginHash = deriveAbstractOriginHash(
        normalizedAbstract, abstractStillAccurate, existing.abstract,
        content !== undefined ? content : existing.content,
      );

      // The authoritative at-rest snapshot and its #620 diff are built under
      // the address lock below, after this plaintext-derived hash is known.
      // Build partial update — only fields that were provided
      const data: Record<string, unknown> = {};
      if (name !== undefined) data.name = name;
      if (nodeType !== undefined) data.nodeType = nodeType;
      if (objectType !== undefined) data.objectType = objectType.trim() || null;
      if (isRunnable !== undefined) data.isRunnable = isRunnable;
      // #1201 — null CLEARS, omit preserves, matching every other partial field here.
      if (role !== undefined) data.role = role;
      if (description !== undefined) data.description = description;
      if (normalizedAbstract !== undefined) data.abstract = normalizedAbstract;
      if (nextAbstractOriginHash !== undefined) data.abstractOriginHash = nextAbstractOriginHash;
      if (content !== undefined) data.content = content;
      if (seq !== undefined) data.seq = seq;
      if (tags !== undefined) data.tags = tags;
      if (properties !== undefined) data.properties = properties as any;
      if (nodeData !== undefined) data.data = nodeData as any;
      if (llmModel !== undefined) data.llmModel = llmModel;
      if (aiAgent !== undefined) data.aiAgent = aiAgent;
      // Keep the authored plaintext projection for the row-lock comparison.
      // The write payload below may become fresh randomized ciphertext.
      const plaintextUpdates = { ...data };

      // Spec 041 (PR-2): encrypted memory — encrypt the provided encrypted-
      // envelope fields with this session's key (gate + key resolved above,
      // before the revision snapshot).
      if (updKey) {
        const enc = encryptNodeFieldsWithKey(
          {
            content: (data.content as string | null | undefined) ?? null,
            abstract: (data.abstract as string | null | undefined) ?? null,
            data: (data.data as unknown) ?? null,
          },
          updKey,
        );
        if (data.content !== undefined) data.content = enc.content ?? null;
        if (data.abstract !== undefined) data.abstract = enc.abstract ?? null;
        if (data.data !== undefined) data.data = (enc.data ?? null) as never;
      }

      // #277: normalize the persistence value only after preserving plaintextUpdates.
      // Omitted data stays omitted; explicit null clears rather than storing JSON null.
      if (nodeData === null) data.data = Prisma.DbNull;

      let includePinContentSaved = false;
      let includePinPriorContent: string | null = null;
      // #340: the joined body is only known under the lock, so an append always enters the transaction.
      let appendedBody: string | null | undefined;
      let appendWritten = false;
      // #4929 (item 4): a call that supplies nothing to write (an empty addEdges / removeEdges is absent) enters no transaction and announces no write.
      const writes = Object.keys(data).length > 0 || edgeWrite || expectedRevision !== undefined || appending;
      if (writes) {
        // Spec 049 S4: the write holds the address lock and the gate runs
        // under it — the check above is the fast refusal, this the
        // authoritative one (Copilot on PR #1165).
        try {
          await withTaskUsed(recoveryCtx(), authoredWith, null, () => mapDeadlockToMemoryWriteConflictError(memory.id, () => db.$transaction(async (tx) => {
            // #860: removeEdges is deleteEdge's door per item, so it takes deleteEdge's FIRST lock: the install authority
            // (or, for an Agent's own system memory, the Agent-definition authority, which lockInstallAuthorityFirst takes
            // itself, so #2206's 'authority before any memory lock' holds).
            if (removeTargets !== null) {
              await memoryAccessRules().writeAuthorityLocks.allFirst({ tx, ctx: objectCtx(), memoryIds: [existing.memoryId] });
            }
            // #2206 (Xan's parity ruling on #2233): an Agent definition's authority before any memory/node/loc lock.
            await memoryAccessRules().writeAuthorityLocks.definition({ tx, actorUserId: auth.userId ?? null, memoryId: existing.memoryId });
            if (resolvedEdges !== null || resolvedAdds !== null) {
              await lockOutgoingEdgeMemories(tx, existing.memoryId, [...(resolvedEdges ?? []), ...(resolvedAdds ?? [])]);
            }
            // #1777 D1777-fence: the per-memory structure lock (C) comes before the memory row, also when removeEdges
            // holds the row FOR SHARE: a subtree move holds C and then waits for the row FOR NO KEY UPDATE, so the old
            // order (row, then C) was a cycle.
            // removeEdges: the memory row FOR SHARE before any node or loc lock, deleteEdge's order.
            if (removeTargets !== null) {
              await tx.$queryRaw`SELECT id FROM memories WHERE id = ${existing.memoryId} FOR SHARE`;
            }
            await lockLocForWrite(tx, memory.id, loc);
            // #1072/#1185/#1323 — read and snapshot only after the address
            // lock, in the SAME transaction as the visible update. The old
            // no-edge branch snapshotted on the base client and swallowed any
            // failure, leaving phantom/consumed revisions and stale concurrent
            // pre-states.
            // Row lock BEFORE the authoritative read (@codex P1, PR #1339): the
            // address lock above binds only writers that take it, so without
            // this a non-participating writer could commit between this read
            // and the update, and the refreshed fingerprint would then hide it.
            // Same order as the GraphQL update path.
            // #1777 D1777-fence: the memory row (FOR SHARE, then the live write-access recheck) before the node row.
            const { memoryClass } = await assertMemoryEncryptionStateForWrite(tx, memory.id, updMemEnc?.isEncrypted ?? false, auth);
            await tx.$queryRaw`SELECT "id" FROM "nodes" WHERE "id" = ${existing.id} FOR UPDATE`;
            // #1777 D1777-fence (LOCAL F1): the node row can be waited on for a while; access revoked during that wait
            // must still refuse, as before the reorder (the check above ran before the wait).
            await assertLockedMemoryWriteAccess(tx, auth, memory.id);
            // Read the locked row before validation and drift reconciliation.
            let current = await tx.node.findUnique({
              where: { id: existing.id },
            });
            // The address lock above guards (memory, loc), but this write goes
            // by id: a move that committed between the pre-lock probe and the
            // row lock would otherwise have this edit — authorized, encrypted
            // and schema-checked for the OLD address — land wherever the row
            // went (@copilot, PR #1339). Same re-check as the GraphQL path.
            if (!current || current.deletedAt || current.memoryId !== memory.id || current.loc !== loc) {
              throw new NodeMovedDuringWriteError(
                `[write_conflict] ${rawUrn} moved, was deleted or changed memory while this update waited — re-read it and retry.`,
              );
            }
            // #2987 — re-judged on the locked row, before any write.
            assertGenericSeqWriteAllowed(current, nodeType, seq, 'update');
            // #1186 / cor:dmo:020:05 — omitted fields come from the locked
            // row, not the probe, and a refusal leaves no reconciliation.
            await validateNodeSchemaOnWrite(
              tx, memory.id,
              objectType !== undefined ? (objectType.trim() || null) : current.objectType,
              properties !== undefined ? properties : current.properties,
            );
            await ensureCurrentNodeRevisionInTransaction(tx, existing.id, { expectedMemoryId: memory.id });
            current = await tx.node.findUniqueOrThrow({ where: { id: existing.id } });
            // #937 — bind a client-side read/modify/write to the Revision it
            // actually read. The row lock + #1339 reconciliation above make
            // this the same atomic revSeq guard used by writeNodeCore. Do not
            // include the current value in the refusal: write authority is not
            // necessarily read authority, and a conflict must not become a
            // revision oracle.
            if (expectedRevision !== undefined && current.revSeq !== expectedRevision) {
              throw new GraphQLError(
                `Node at loc "${loc}" changed since it was read — re-read and retry.`,
                { extensions: { code: 'NODE_WRITE_CONFLICT', loc, memoryId: memory.id } },
              );
            }
            // #1330 — H1 strict sub-roles on the locked row, as writeNodeCore.
            await assertRoleDeclaredForWrite(tx, memory.id, {
              role: role === undefined ? current.role : role,
              priorRole: current.role,
              runnableAfter: mergedGovernedState(current, { role, isRunnable }).isRunnable,
            });
            // #1331 — the writer level of the role before AND after, on the locked row.
            await assertRoleWritersForWrite(tx, auth, memory.id, {
              priorRole: current.role,
              nextRole: role === undefined ? current.role : role,
              priorRunnable: current.isRunnable,
              nextRunnable: mergedGovernedState(current, { role, isRunnable }).isRunnable,
            });
            // #340: join from the LOCKED row, after the move/delete, expectedRevision and role-writer re-checks, then
            // feed the result to everything below exactly as if the caller had sent `content: <joined>` (diff,
            // revision, includes, embedding). The abstract hash is re-derived from that body by the same rule.
            if (appending) {
              if (updKey) throw new Error('#340: append reached the write on an encrypted memory'); // refused above
              appendedBody = joinAppendedContent(current.content, { prependContent, appendContent, separator });
              data.content = appendedBody;
              plaintextUpdates.content = appendedBody;
              const lockedHash = deriveAbstractOriginHash(normalizedAbstract, abstractStillAccurate, current.abstract, appendedBody);
              delete data.abstractOriginHash;
              delete plaintextUpdates.abstractOriginHash;
              if (lockedHash !== undefined) {
                data.abstractOriginHash = lockedHash;
                plaintextUpdates.abstractOriginHash = lockedHash;
              }
            }
            // A guard-only call is a useful no-op check and must not manufacture
            // a history row or advance the live revision.
            if (Object.keys(data).length === 0 && !edgeWrite) {
              await assertTaskUsed(tx, { changesNothing: true });
              await recordTaskUsed(tx, current.id);
              return;
            }
            // Snapshot the ciphertext row, but compare the caller's plaintext
            // with a decrypted copy. An identical encrypted save is a no-op.
            const currentForDiff = updKey
              ? decryptNodeFieldsWithKey({ ...current }, updKey)
              : current;
            const changedFields = diffNodeChanges(currentForDiff, plaintextUpdates);
            if (changedFields.length === 0 && !edgeWrite) {
              await assertTaskUsed(tx, { changesNothing: true });
              await recordTaskUsed(tx, current.id);
              return;
            }
            // #5019 (cor:dmo:060:19) — parity with writeNodeCore: the resulting node, before the snapshot; edges are not content.
            if (changedFields.length > 0) assertNodeContentSize(resultingNodeContent(plaintextUpdates, currentForDiff));
            // #1328 — parity with writeNodeCore, before the snapshot.
            const authoredChange = authoredContentChanged(changedFields);
            const authoredStamp = await assertAuthoring(tx, memory.id, {
              priorRole: current.role, priorRunnable: current.isRunnable,
              role: role === undefined ? current.role : role,
              runnable: mergedGovernedState(current, { role, isRunnable }).isRunnable,
              mintHuman: true, authoredChange,
            }, attestedAuthoring(recoveryCtx(), authoredWith));
            // #5489 review (Ella F1, Bob P2) — the task-role CHECK, typed, on the locked row, after the role and authoring gates.
            assertTaskRoleRunnable({ ...mergedGovernedState(current, { role, isRunnable }), nodeType: nodeType ?? current.nodeType });
            // #6153 — parity with writeNodeCore: the role this write leaves, in the memory the row is in.
            assertInstructionPlacement({
              prior: { role: current.role, memoryId: current.memoryId },
              next: { role: role === undefined ? current.role : role, memoryId: memory.id, memoryClass },
            });
            // #6228, #6248 — parity with writeNodeCore: no spec, by role or by tag, newly in a memory that takes none.
            await assertSpecPlacement(tx, {
              prior: current,
              next: { role: role === undefined ? current.role : role, tags: tags === undefined ? current.tags : tags, memoryId: memory.id },
            });
            // #3497 / rulings0149+0198: the token was checked above; an
            // edge-only replacement applies below without consuming it.
            // Mixed writes retain exactly one pre-edit snapshot.
            if (changedFields.length > 0) {
              await createNodeRevision(tx, {
                id: generateId(),
                ...buildNodeRevisionSnapshot(current, editorFromAuth(auth), {
                  revLabel: reason,
                  changes: changedFields,
                }),
              });
            }
            if (authoredChange) Object.assign(data, authoredStamp ?? clearNodeAuthorship());
            data.revisionContentHash = revisionStateHashRefreshMarker();
            const updated = Object.keys(data).length > 0
              ? await tx.node.update({ where: { id: existing.id }, data })
              : existing;
            // #6360 — an edit of no authored column (edges only) stores the claim too.
            await recordTaskUsed(tx, existing.id);
            if (resolvedEdges !== null) {
              const edgeError = await replaceOutgoingEdgesInTransaction(tx, {
                sourceNodeId: updated.id,
                sourceLoc: updated.loc,
                sourceMemoryId: updated.memoryId,
                resolved: resolvedEdges,
                createdBy: auth.clientId ?? null,
              }, updatedLinks);
              if (edgeError) throw new InlineEdgeEndpointError(edgeError);
            }
            // #860: removals first, then additions, in this one transaction; a refused item aborts all of it.
            if (removeTargets !== null || resolvedAdds !== null) {
              // #6948: the set as this call found it, before its removals, so a link removed and added back is not new.
              const existedBefore = resolvedAdds !== null ? await liveOutgoingLinks(tx, updated.id) : null;
              if (removeTargets !== null && removeTargets.length > 0) {
                const txCtx = await nodeDoorTxContext(objectCtx(), tx, [updated.memoryId]);
                removing = true;
                for (const target of removeTargets) {
                  await deleteEdgeInDoorTx(tx, txCtx, { edgeId: target.edgeId, edgeRef: target.ref, memoryId: target.memoryId, expectedSourceId: updated.id });
                  edgeReceipt.removed += 1;
                }
                removing = false;
              }
              // #6948: `edges` never combines with addEdges/removeEdges (refused above), so updatedLinks is still empty
              // here; this transaction is not retried, so nothing from an earlier attempt is in it either.
              if (resolvedAdds !== null) {
                const added = await addOutgoingEdgesInTransaction(tx, {
                  sourceNodeId: updated.id,
                  sourceLoc: updated.loc,
                  sourceMemoryId: updated.memoryId,
                  resolved: resolvedAdds,
                  createdBy: auth.clientId ?? null,
                }, { out: updatedLinks, existedBefore: existedBefore! });
                if ('error' in added) throw new InlineEdgeEndpointError(added.error);
                edgeReceipt.added = added.added;
                edgeReceipt.unchanged = added.unchanged;
              }
            }
            if (appending) appendWritten = true;
            const savedBody = content !== undefined ? content : appendedBody;
            if (savedBody !== undefined) {
              await applyIncludesInTransaction(tx, updated, savedBody, auth, (currentForDiff.content as string | null) ?? null);
              includePinContentSaved = true;
              includePinPriorContent = (currentForDiff.content as string | null) ?? null;
            } else if (nodeType !== undefined || nodeData !== undefined) {
              await dropIncludeEdgesIfLiteral(tx, updated); // #9105: a page retyped to a literal, no new text
            }
            existing.embeddingWorkToken = await stampEmbeddingObligation(tx, updated.id, updated.memoryId);
            const embeddedPlaintext = updKey ? decryptNodeFieldsWithKey({ ...updated }, updKey) : updated;
            existing.content = embeddedPlaintext.content;
            existing.abstract = embeddedPlaintext.abstract;
          })));
        } catch (e) {
          if (e instanceof MemoryWriteConflictError) return refusalResult(e.message); // #1777: retryable, typed
          // #2622: same as amalit_create_node — an inline writer needs its own
          // typed branch for the #992 per-chat seq conflict.
          if (isChatSeqUniqueViolation(e)) {
            return refusalResult(`[chat_message_seq_conflict] ${CHAT_SEQ_CONFLICT_MESSAGE}`);
          }
          if (e instanceof NodeSchemaViolation) return refusalResult(`Schema violation: ${e.message}`);
          if (e instanceof LocProtectedError) return refusalResult(`[loc_protected] ${e.message}`);
          if (isSeqProtectedRefusal(e)) return refusalResult(`[seq_protected] ${e.message}`);
          if (isTaskRoleNotRunnableRefusal(e)) return refusalResult(`[task_role_not_runnable] ${TASK_ROLE_NOT_RUNNABLE_MESSAGE}`);
          const placementText = instructionPlacementRefusalText(e);
          if (placementText) return refusalResult(placementText);
          if (e instanceof NodeMovedDuringWriteError) return refusalResult(e.message);
          if (e instanceof MemoryEncryptionChangedDuringWriteError) return refusalResult(e.message);
          if (e instanceof MemoryWriteAccessChangedDuringWriteError) return refusalResult(e.message);
          if (e instanceof InlineEdgeEndpointError) return refusalResult(e.message);
          if (e instanceof EdgeLocConflictError) return refusalResult(e.message);
          // #860: removeEdges' per-item refusals are deleteEdge's own, with its own text.
          if (removing && e instanceof GraphQLError && (e.extensions?.code === 'EDGE_NOT_FOUND' || e.extensions?.code === 'INCLUDE_EDGE_DERIVED')) return refusalResult(e.message);
          if (removing && isCommentGovernedError(e)) return refusalResult((e as Error).message);
          // #860: whatever else deleteEdge's checks refuse (a boot-prompt row, write access revoked since the preflight) reaches the
          // caller as deleteEdge's own text, through the same boundary that tool uses; anything untrusted stays a fault.
          if (removing && e instanceof GraphQLError) return toolErrorResult(e, () => e.message, 'amalit_update_node:removeEdges');
          if (e instanceof RoleNotDeclaredError) return refusalResult(`[role_not_declared] ${e.message}`);
          const includeText = includeRefusalText(e);
          if (includeText) return refusalResult(includeText);
          const writerRefusal = roleWriterRefusalText(e);
          if (writerRefusal) return refusalResult(writerRefusal);

          if (e instanceof GraphQLError && e.extensions?.code === 'NODE_WRITE_CONFLICT') {
            return refusalResult(`[node_write_conflict] ${e.message}`);
          }
          throw e;
        }
      }

      // Record usage event (#796 memoryId + 046 FR-001 attribution, as in
      // amalit_get_node's event — see the shared recorder).
      nodesUsed(db, 'write', { id: existing.id, loc, memoryId: existing.memoryId }, auth);

      // Announce the write (event pivot): the git mirror subscriber re-reads
      // and mirrors (encrypted memories punt there — see amalit_create_node).
      if (writes) {
        void publishNodeWritten({
          nodeId: existing.id,
          memoryId: existing.memoryId,
          ownerRepo: '',
          clientId: auth.clientId,
        });
      }

      // 033 — re-embed when content or abstract changed (existing.* is plaintext
      // on the MCP path, #206). Other-field-only updates don't touch the index.
      // #340: existing.content is the body this write stored (set from the updated row inside the transaction).
      if (content !== undefined || normalizedAbstract !== undefined || appendWritten) {
        void enqueueNodeEmbedding(db, {
          nodeId: existing.id,
          workToken: existing.embeddingWorkToken,
          memoryId: existing.memoryId,
          plaintext: {
            content: content !== undefined ? content : existing.content,
            abstract: normalizedAbstract !== undefined ? normalizedAbstract : existing.abstract,
          },
        });
      }

      const updatedUrn = await nodeUrn(loc, existing.memoryId);
      // #322: surface the stable PK (immutable across move/rename).
      const edgeDeltaText = removeTargets !== null || resolvedAdds !== null
        ? ` — edges: ${edgeReceipt.added} added, ${edgeReceipt.unchanged} unchanged, ${edgeReceipt.removed} removed`
        : '';
      return textResult(`Node updated: ${updatedUrn} (id: ${existing.id})${edgeDeltaText}${includePinContentSaved ? renderIncludePinWarnings(await safePlainPinWarnings(scopeCtx(), { memoryId: existing.memoryId }, content !== undefined ? content : appendedBody, includePinPriorContent)) : ''}${await writeLint(existing.id)}${renderReverseEdgeAdvice(await mcpReverseEdgeWarnings(auth, updatedLinks))}`);
    },
  );

}
