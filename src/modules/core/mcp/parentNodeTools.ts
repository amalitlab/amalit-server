/**
 * `core`'s section nodes over MCP: `amalit_create_parent_node` (#7499, PR 3 of 4: moved from the composition's MCP server).
 *
 * What it asked of the modules above now goes through what `core` declares: the boot-prompt family's claim through
 * `ownedNodeFamilies` (`assertGenericNodeWriteAllowed`), the container parents through `containerParents`, the Agent
 * definition's authority lock through `memoryAccessRules().writeAuthorityLocks.definition`, the write's usage record through
 * `nodesUsed`. Each reaches the function the tool called before.
 */
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { UrnNotQualifiedError, assertFullyQualifiedUrn, splitNodeUrn } from '../../../shared/lib/urn.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { ownerLimitCaller, requireNodeHeadroom } from '../../auth/lib/ownerLimits/nodes.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import { assertAuthoring, attestedAuthoring } from '../lib/authoringAttestation.js';
import { assertNotCommentWrite, isCommentGovernedError } from '../lib/comments/index.js';
import { createContainerParents, missingContainerParents } from '../lib/containerParents.js';
import { RoleGovernedError, assertGovernedWrite, mergedGovernedState } from '../lib/governedRole.js';
import { renderIncludePinWarnings, safePlainPinWarnings } from '../lib/includes/plainPinWarnings.js';
import { includeRefusalText } from '../lib/includes/writeIncludes.js';
import { authoredContentChanged, clearNodeAuthorship, type NodeAuthorshipStamp } from '../lib/nodeAuthorship.js';
import { assertNodeContentSize, resultingNodeContent } from '../lib/nodeContentLimit.js';
import { decryptNodeFieldsWithKey, encryptNodeFieldsWithKey } from '../lib/nodeCrypto.js';
import {
  buildNodeRevisionSnapshot, createNodeRevision, diffNodeChanges, editorFromAuth, ensureCurrentNodeRevisionInTransaction, revisionStateHashRefreshMarker,
} from '../lib/nodeRevisionSnapshot.js';
import { assertRoleWritersForWrite, roleWriterRefusalText } from '../lib/nodeRoleWriters.js';
import { MemoryWriteConflictError, mapDeadlockToMemoryWriteConflictError } from '../lib/memoryLockConflict.js';
import { acquireLockSet, ancestorLocs, lockAncestorsForCreate } from '../lib/nodeSubtreeLock.js';
import { nodesUsed } from '../lib/nodeUse.js';
import { assertGenericNodeWriteAllowed } from '../lib/ownedNodeFamilies.js';
import { LocProtectedError } from '../lib/protectedLoc.js';
import { sessionKeyCache } from '../lib/sessionKeyCache.js';
import { assertSpecPlacement } from '../lib/specPlacement.js';
import { nodeFragmentRefusal } from '../lib/splitNodeUrnTolerant.js';
import { assertTaskUsed, recordTaskUsed, withTaskUsed } from '../lib/taskUsed.js';
import { validateLocOrThrow } from '../lib/validateLocOrThrow.js';
import { EXPLICIT_REF, canWriteToMemory, explainWriteRefusal } from './access-control.js';
import { mcpRecoveryCtx, mcpScopeCtx } from './callContext.js';
import { SHAPE_HADRON_CREATE_PARENT_NODE } from './coreToolShapes.js';
import {
  MemoryEncryptionChangedDuringWriteError, MemoryWriteAccessChangedDuringWriteError, NodeMovedDuringWriteError, applyIncludesInTransaction, assertMemoryEncryptionStateForWrite,
} from './edgeWriters.js';
import { emptyNodeLocRefusal, refusalResult, toolErrorResult, unstorableTextRefusal } from './toolError.js';
import { nodeUrn, resolveVisibleMemoryByUrn } from './urnResolution.js';
import { GraphQLError } from 'graphql';

export function registerParentNodeTools(
  server: AmalitMcpServer,
  { auth }: { auth: AuthContext },
): void {
  const scopeCtx = (): Context => mcpScopeCtx(auth);

  const recoveryCtx = (): Context => mcpRecoveryCtx(auth);

  // ── amalit_create_parent_node ───────────────────────────────────────────────────

  server.tool(
    'amalit_create_parent_node',
    'Create a parent (section/category) node in the memory graph. Lightweight container for organizing nodes. The URN MUST be fully qualified (hrn:node:<root>:<memory>:<loc>). A concurrent write can make this call lose a database deadlock; it then refuses with the retryable [memory_write_conflict] (re-run the same call).',
    SHAPE_HADRON_CREATE_PARENT_NODE,
    async ({ urn: rawUrn, name: rawName, description, tags, authoredWith }) => {
      // Spec 022: qualification at the API boundary.
      try {
        assertFullyQualifiedUrn(rawUrn, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return emptyNodeLocRefusal(rawUrn, 'loc') ?? refusalResult(refusalText(e));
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
      const memoryId = memory.id;
      // Default name to the last loc atom (e.g. `services:db-helpers` → `db-helpers`).
      const name = rawName ?? loc.split(':').pop()!;
      const content = description ?? `Section: ${name}`;

      try {
        validateLocOrThrow(loc, 'loc');
      } catch (e) {
        return e instanceof GraphQLError && e.extensions.code === 'BAD_USER_INPUT' ? refusalResult(e.message) : toolErrorResult(e, () => (e as Error).message, 'amalit_create_parent_node:validateLoc');
      }

      if (!(await canWriteToMemory(db, auth, memoryId, EXPLICIT_REF))) {
        return refusalResult(`Write access denied for this memory.${await explainWriteRefusal(db, auth, memoryId)}`);
      }
      // #4096: caller text a NUL or unpaired surrogate would fail the write (Postgres 22021 / encoding) is refused typed, before any write and after authorization.
      const unstorableParent = unstorableTextRefusal({ name: rawName, description, tags });
      if (unstorableParent) return unstorableParent;

      const parentMemoryState = await db.memory.findUniqueOrThrow({
        where: { id: memoryId }, select: { isEncrypted: true },
      });
      const parentKey = parentMemoryState.isEncrypted
        ? sessionKeyCache.getByMemoryId(memoryId) : null;
      if (parentMemoryState.isEncrypted && !parentKey) {
        return textResult('This memory is encrypted and locked — call amalit_unlock_memory first (spec 041).');
      }
      const storedParentContent = parentKey
        ? encryptNodeFieldsWithKey({ content }, parentKey).content : content;

      // #1201 (@copilot, PR #1203 round 2). This helper writes through a RAW
      // upsert whose update branch preserves omitted fields, so pointed at an
      // existing review or runnable task it rewrites the node while keeping its
      // governed signals — a generic MCP surface editing a governed node, which
      // is the thing the gate exists to stop.
      //
      // It never SETS a governed signal (its create branch has neither), so the
      // only reachable case is the one above: an existing governed node. The
      // merge is still written as a merge rather than a bare read, because the
      // rule is "what does this write PRODUCE" and a shortcut here would be the
      // next thing to drift.
      const parentGovernedProbe = await db.node.findUnique({
        where: { loc_memoryId: { loc, memoryId } },
        select: { role: true, isRunnable: true, nodeType: true },
      });
      try {
        // #1606 (cor:dmo:110:04) — a comment is never rewritten as a section.
        assertNotCommentWrite(parentGovernedProbe?.nodeType, undefined, 'update');
        // #2043 — the same compiled-node guard the shared writer applies.
        assertGenericNodeWriteAllowed(parentGovernedProbe, {}, 'update');
        assertGovernedWrite(
          parentGovernedProbe,
          mergedGovernedState(parentGovernedProbe, {}),
          'update',
          // No route: a parent (section) write is not an edit the kind's
          // door performs.
        );
      } catch (e) {
        if (e instanceof RoleGovernedError || isCommentGovernedError(e)) return refusalResult(`[role_governed] ${(e as Error).message}`);
        throw e;
      }

      const upsertArgs = {
        where: { loc_memoryId: { loc, memoryId } },
        create: {
          id: generateId(),
          memoryId,
          loc,
          name,
          nodeType: 'info',
          description: description ?? null,
          content: storedParentContent,
          tags: tags ?? [],
          createdBy: auth.clientId ?? null,
        },
        update: {
          name,
          nodeType: 'info',
          description: description ?? null,
          content: storedParentContent,
          tags: tags ?? [],
        },
      };
      // #664 (Model A — see nodeSubtreeLock.ts): a section node is a hierarchy
      // parent, so creating it under a concurrently-deleted grandparent is
      // exactly the orphan race. Serialize against an ancestor-delete by holding
      // advisory locks on the ancestor path across the upsert, matching the
      // amalit_create_node / createNode paths. A root-level loc takes no
      // ancestor lock, but still goes through the helper: it is also the
      // spec 049 S4 protected-loc gate, and a root-level Channel address
      // was otherwise overwritable here (Codex P1 on PR #1165).
      let sectionId: string;
      let sectionContentSaved = false;
      let sectionPinStoredContent: string | null = null;
      try {
        sectionId = await withTaskUsed(recoveryCtx(), authoredWith, null, () => mapDeadlockToMemoryWriteConflictError(memoryId, () => db.$transaction(async (tx) => {
          // #2206 (Xan's parity ruling on #2233): an Agent definition's authority before any memory/node/loc lock.
          await memoryAccessRules().writeAuthorityLocks.definition({ tx, actorUserId: auth.userId ?? null, memoryId });
          // #1777 D1777-fence: declare the complete address set (the ancestors and the section's own loc) first, as
          // hadron_create_node does, then take the memory row FOR SHARE before any node row (A -> P -> M -> N).
          await acquireLockSet(tx, [...ancestorLocs(loc), loc].map(l => ({ memoryId, loc: l })));
          await lockAncestorsForCreate(tx, memoryId, loc); // subset; no-op at a root-level loc
          await assertMemoryEncryptionStateForWrite(tx, memoryId, parentMemoryState.isEncrypted, auth);
          // #1323 (@copilot, PR #1339): re-saving an EXISTING live section is
          // an authoring write of name/description/content/tags, so it takes
          // the same revision protocol as amalit_update_node — row lock,
          // drift reconciled as its own revision, the real predecessor
          // snapshotted — instead of a bare upsert whose change the next read
          // would misattribute to a raw writer. A new row is baselined by the
          // insert trigger; a tombstone is left as the upsert leaves it.
          const prior = await tx.node.findUnique({
            where: { loc_memoryId: { loc, memoryId } },
            select: { id: true, deletedAt: true, role: true, isRunnable: true },
          });
          let sectionChanged = false;
          let sectionStamp: NodeAuthorshipStamp | null = null;
          // #1331 — an existing section keeps its role through this write, so the
          // role's writer level applies to the edit (and to reviving a tombstone).
          if (prior) {
            // Lock the section row first (live or tombstone: node before rulebook), then judge its locked state. The
            // probe above is only a fast refusal; the generic owning-operation refusal is re-applied on the locked row.
            await tx.$queryRaw`SELECT "id" FROM "nodes" WHERE "id" = ${prior.id} FOR UPDATE`;
            const lockedSection = await tx.node.findUniqueOrThrow({
              where: { id: prior.id },
              select: { loc: true, memoryId: true, role: true, isRunnable: true, nodeType: true },
            });
            if (lockedSection.loc !== loc || lockedSection.memoryId !== memoryId) {
              throw new NodeMovedDuringWriteError(
                `[write_conflict] the section at "${loc}" moved while this write waited — re-read and retry.`,
              );
            }
            assertNotCommentWrite(lockedSection.nodeType, undefined, 'update');
            assertGovernedWrite(lockedSection, mergedGovernedState(lockedSection, {}), 'update');
            await assertRoleWritersForWrite(tx, auth, memoryId, {
              priorRole: lockedSection.role, nextRole: lockedSection.role,
              priorRunnable: lockedSection.isRunnable, nextRunnable: lockedSection.isRunnable,
            });
          }
          let storedForIncludes: string | null = null;
          if (prior && !prior.deletedAt) {
            await tx.$queryRaw`SELECT "id" FROM "nodes" WHERE "id" = ${prior.id} FOR UPDATE`;
            await assertMemoryEncryptionStateForWrite(tx, memoryId, parentMemoryState.isEncrypted, auth);
            // Reconcile only while the row is still in this memory.
            await ensureCurrentNodeRevisionInTransaction(tx, prior.id, { expectedMemoryId: memoryId });
            const current = await tx.node.findUniqueOrThrow({ where: { id: prior.id } });
            // Found by (loc, memory), locked by id: a row that moved or was
            // deleted in between refuses (@copilot, PR #1339).
            if (current.loc !== loc || current.memoryId !== memoryId || current.deletedAt) {
              throw new NodeMovedDuringWriteError(
                `[write_conflict] the section at "${loc}" moved while this write waited — re-read and retry.`,
              );
            }
            // Compare logical plaintext. Fresh AES-GCM ciphertext differs on
            // every save even when the section body is unchanged.
            const currentForDiff = parentKey
              ? decryptNodeFieldsWithKey({ ...current }, parentKey)
              : current;
            storedForIncludes = (currentForDiff.content as string | null) ?? null;
            const changes = diffNodeChanges(currentForDiff, {
              ...upsertArgs.update, content,
            });
            if (changes.length === 0) {
              await assertTaskUsed(tx, { changesNothing: true });
              await recordTaskUsed(tx, current.id);
              return current.id;
            }
            sectionChanged = authoredContentChanged(changes);
            // #1328 — a re-save is an update whatever the tool is called
            // (`findings:parent-node-upsert-is-authoring`).
            sectionStamp = await assertAuthoring(tx, memoryId, {
              priorRole: current.role, priorRunnable: current.isRunnable,
              role: current.role, runnable: current.isRunnable, mintHuman: true, authoredChange: sectionChanged,
            }, attestedAuthoring(recoveryCtx(), authoredWith));
            // #6228, #6248 — this tool writes tags: it may not mark a section as a spec in a memory that takes none.
            await assertSpecPlacement(tx, { prior: current, next: { role: current.role, tags: tags ?? [], memoryId } });
            // #5019 (cor:dmo:060:19) — the section stores its description as its body too, so both count. #5223: after
            // the authoring gate — a size refusal counts stored fields, so a writer that gate refuses must not learn
            // the over/under bit.
            assertNodeContentSize(() => resultingNodeContent({ content, description: description ?? null }, currentForDiff));
            await createNodeRevision(tx, {
              id: generateId(),
              ...buildNodeRevisionSnapshot(current, editorFromAuth(auth), { changes }),
            });
          }
          if (!prior || prior.deletedAt) {
            await assertMemoryEncryptionStateForWrite(tx, memoryId, parentMemoryState.isEncrypted, auth);
            const kept = prior ? await tx.node.findUnique({ where: { id: prior.id } }) : null;
            await assertSpecPlacement(tx, { prior: kept, next: { role: kept?.role, tags: tags ?? [], memoryId } }); // #6228
            assertNodeContentSize(() => resultingNodeContent(
              { content, description: description ?? null }, kept && parentKey ? decryptNodeFieldsWithKey({ ...kept }, parentKey) : kept,
            ));
          }
          // #5015 (cor:acl:150:04) — only a fresh insert adds a live node here: the upsert leaves a tombstone deleted and
          // a live section is an update. The memory row is held FOR SHARE just above, so the owner read is the one at
          // commit; the owner-limit key is this write's last lock (gate ruling 5).
          // #5390 — a fresh conversation-family section (`prompts:<name>`) also gets its missing container parents, counted with it.
          // #6360 — a new section reaches no authoring check, so its claim is judged here, before the first write.
          await assertTaskUsed(tx);
          const containers = prior ? [] : await missingContainerParents(tx, memoryId, [loc]);
          if (!prior) await requireNodeHeadroom(tx, { memoryId, amount: 1n + BigInt(containers.length), caller: ownerLimitCaller(auth) });
          await createContainerParents(tx, memoryId, containers, auth.clientId ?? null);
          const row = await tx.node.upsert({
            ...upsertArgs,
            update: { ...upsertArgs.update, ...(sectionChanged ? (sectionStamp ?? clearNodeAuthorship()) : {}), revisionContentHash: revisionStateHashRefreshMarker() },
          });
          await applyIncludesInTransaction(tx, row, content, auth, storedForIncludes);
          sectionContentSaved = true;
          sectionPinStoredContent = storedForIncludes;
          return row.id;
        })));
      } catch (e) {
        if (e instanceof MemoryWriteConflictError) return refusalResult(e.message);
        if (e instanceof LocProtectedError) return refusalResult(`[loc_protected] ${e.message}`);
        if (e instanceof NodeMovedDuringWriteError) return refusalResult(e.message);
        if (e instanceof MemoryEncryptionChangedDuringWriteError) return refusalResult(e.message);
        if (e instanceof MemoryWriteAccessChangedDuringWriteError) return refusalResult(e.message);
        if (e instanceof RoleGovernedError || isCommentGovernedError(e)) return refusalResult(`[role_governed] ${(e as Error).message}`);
        const includeText = includeRefusalText(e);
        if (includeText) return refusalResult(includeText);
        const writerRefusal = roleWriterRefusalText(e);
        if (writerRefusal) return refusalResult(writerRefusal);

        throw e;
      }

      // #1061 — a section node is a node; creating or re-saving one is a write,
      // recorded exactly as amalit_create_node's is.
      nodesUsed(db, 'write', { id: sectionId, loc, memoryId }, auth);

      const urn = await nodeUrn(loc, memoryId);
      return textResult(`Node saved: ${urn}${sectionContentSaved ? renderIncludePinWarnings(await safePlainPinWarnings(scopeCtx(), { memoryId }, content, sectionPinStoredContent)) : ''}`);
    },
  );
}
