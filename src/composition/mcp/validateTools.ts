/**
 * #46 seam B: the validation and sync tools: hadron_validate, hadron_check_node_schema (#5736) and hadron_sync_graph,
 * moved out of `server.ts` with no change of behavior. The checks themselves live in the shared memory-validation and
 * schema libraries the GraphQL queries use, so the two surfaces cannot drift.
 *
 * `scopeCtx` stays defined in `createMcpServerInstance`: other tools share it, so it arrives through `deps`.
 */
import type { HadronMcpServer as McpServer } from '../../shared/mcp/hadronMcpServer.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import type { Context } from '../api/graphql/schema/resolvers.js';
import { SYNC_NOT_ATTEMPTED, syncNotAttemptedMessage } from '../../tools/gh/integrations/github/syncNotAttempted.js';
import { recordNodeUsage } from '../../modules/analytics/lib/usageRecorder.js';
import { assertFullyQualifiedUrn, UrnNotQualifiedError } from '../../shared/lib/urn.js';
import { db } from '../../shared/integrations/db/client.js';
import { ownerLimitResult, refusalResult } from './toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_VALIDATE, SHAPE_HADRON_CHECK_NODE_SCHEMA, SHAPE_HADRON_SYNC_GRAPH } from '../../modules/core/mcp/coreToolShapes.js';
import { canWriteToMemory, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import { requireMemoryManageAccess } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { isAuthorizationDenial } from '../../modules/auth/lib/auth/isAuthorizationDenial.js';
import { validateMemoryNodes, formatFindingLine, formatValidationProse } from '../../modules/core/lib/memoryValidation.js';
import { NodeNotFoundError } from '../../shared/lib/entityRef/errors.js';
import { checkNodeSchemaForCaller } from '../../modules/core/api/graphql/schema/resolvers.query.memory.js';
import { ownerLimitCaller } from '../../modules/auth/lib/ownerLimits/nodes.js';
import { refusalText } from '../../shared/lib/refEcho.js';
import { memoizedMemoryUrnLookup, nodeUrn, resolveVisibleMemoryByUrn } from '../../modules/core/mcp/urnResolution.js';

export function registerValidateTools(server: McpServer, deps: { auth: AuthContext; scopeCtx: () => Context }): void {
  const { auth, scopeCtx } = deps;

  // ── hadron_validate ───────────────────────────────────────────────────────────

  server.tool(
    'hadron_validate',
    'Check a memory for broken edge references, sparse nodes (non-object nodes with no description, content or abstract; object nodes are exempt, #2516), stale-abstract warnings (spec 032 FR-011 — abstract no longer reflects current content), embedding-failure flags (spec 033 — nodes with `embedding_failed_at` set; covers BOTH in-flight transient failures awaiting retry AND terminal failures, including the #206 encrypted-no-plaintext perma-fail class), and property-schema conformance (#725 — a node whose objectType/properties violate the memory\'s declared schema; catches records written before the schema was defined/tightened, a non-destructive audit). The memory URN MUST be fully qualified. On encrypted memories the stale-abstract check is skipped in v1 (hadron_validate does not decrypt; tracked by #206).',
    SHAPE_HADRON_VALIDATE,
    async ({ memoryUrn }) => {
      // Spec 022: qualification at the API boundary.
      try {
        assertFullyQualifiedUrn(memoryUrn, 'memory');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
        throw e;
      }

      // #1316: an unreadable memory takes the missing branch.
      const memory = await resolveVisibleMemoryByUrn(auth, memoryUrn, 'read');
      if (!memory) {
        return refusalResult('Memory not found.');
      }

      // #819 — the checks themselves now live in src/lib/memoryValidation.ts,
      // shared with the GraphQL `validateMemory` query so the two surfaces
      // cannot drift on what "healthy" means. This handler keeps the prose
      // rendering (and its historical wording); the query returns the same
      // findings typed.
      const report = await validateMemoryNodes(db, memory.id);
      const issues: string[] = [];
      const informational: string[] = [];
      const memoryUrnOf = memoizedMemoryUrnLookup();
      for (const f of report.findings) {
        const lines = f.kind === 'INDEX_TRUNCATED' ? informational : issues;
        lines.push(formatFindingLine(f, await nodeUrn(f.nodeLoc, memory.id, memoryUrnOf)));
      }
      return textResult(formatValidationProse(report, issues, informational));
    },
  );

  // ── hadron_check_node_schema (#5736) ──────────────────────────────────────────

  server.tool(
    'hadron_check_node_schema',
    'Check ONE node against its memory\'s declared property schema, without scanning the memory (hadron_validate caps its findings, so a node\'s own violation can be cut off there). Answers one of: `Schema check: conforms. <urn>`; `[schema] <urn> — <violation>` (the same sentence hadron_validate reports for the node); or `Schema check did not apply: <this memory has no schema | this node has no object type>. This is not a conformance result.` A check that did not apply is NOT conformance. The node URN MUST be fully qualified. A missing, deleted or unreadable node answers `Node not found.`',
    SHAPE_HADRON_CHECK_NODE_SCHEMA,
    async ({ nodeUrn }) => {
      try {
        assertFullyQualifiedUrn(nodeUrn, 'node');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
        throw e;
      }
      // One function with the GraphQL `checkNodeSchema` (the node-content gate, one NODE_NOT_FOUND), so the surfaces cannot drift.
      let result: Awaited<ReturnType<typeof checkNodeSchemaForCaller>>;
      try {
        result = await checkNodeSchemaForCaller(
          { ...scopeCtx(), appKeyId: auth.appKeyId ?? undefined, impersonation: auth.impersonation ?? undefined },
          nodeUrn,
        );
      } catch (e) {
        if (e instanceof NodeNotFoundError) return refusalResult('Node not found.');
        throw e;
      }
      const urn = result.nodeUrn ?? nodeUrn;
      if (result.status === 'CONFORMS') return textResult(`Schema check: conforms. ${urn}`);
      if (result.status === 'VIOLATES') return textResult(`[schema] ${urn} — ${result.violation}`);
      const why = result.notApplicableReason === 'NO_MEMORY_SCHEMA' ? 'this memory has no schema' : 'this node has no object type';
      return textResult(`Schema check did not apply: ${why}. This is not a conformance result.`);
    },
  );

  // ── hadron_sync_graph ─────────────────────────────────────────────────────────

  server.tool(
    'hadron_sync_graph',
    'Trigger an on-demand sync for a memory from its GitHub source. The memory URN MUST be fully qualified.',
    SHAPE_HADRON_SYNC_GRAPH,
    async ({ memoryUrn }) => {
      // Spec 022: qualification at the API boundary.
      try {
        assertFullyQualifiedUrn(memoryUrn, 'memory');
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(refusalText(e));
        throw e;
      }

      // #1316: hidden from this caller ⇒ the missing branch; a reader keeps the denial.
      const memoryRef = await resolveVisibleMemoryByUrn(auth, memoryUrn, 'write');
      if (!memoryRef) return refusalResult('Memory not found.');
      if (!(await canWriteToMemory(db, auth, memoryRef.id, EXPLICIT_REF))) {
        return refusalResult('Access denied.');
      }

      const memory = await db.memory.findUnique({
        where: { id: memoryRef.id },
        include: { organization: true },
      });
      if (!memory) return refusalResult('Memory not found.');
      // hadron-internal#140: also the gate `syncMemory` asks, on the same context shape.
      try {
        await requireMemoryManageAccess(
          { ...scopeCtx(), appKeyId: auth.appKeyId ?? undefined, impersonation: auth.impersonation ?? undefined },
          memory,
          'CONTRIBUTOR',
        );
      } catch (e) {
        if (!isAuthorizationDenial(e)) throw e;
        return refusalResult('Access denied.');
      }
      // Import and call syncGraphFromGithub
      const { syncGraphFromGithub, describeSyncOutcome } = await import('../../tools/gh/integrations/github/syncGraphFromGithub.js');
      const result = await syncGraphFromGithub(memory as Parameters<typeof syncGraphFromGithub>[0], { ownerLimitCaller: ownerLimitCaller(auth) });
      if (result.notAttemptedReason) return refusalResult(`[${SYNC_NOT_ATTEMPTED}] ${syncNotAttemptedMessage(result.notAttemptedReason)}`);

      if (result.fault) throw new Error(result.error ?? 'sync fault');
      // #5015 — the owner-limit refusal in this caller's own form, as the trusted refusal its GraphQL twin throws.
      if (result.ownerLimitError) return ownerLimitResult(result.ownerLimitError);
      if (result.error) return refusalResult(`Sync failed${result.errorCode ? ` [${result.errorCode}]` : ''}: ${result.error}`);
      // #1061 — one write per node the sync actually wrote. This tool is the
      // ONE entry point to a git sync that has a principal to attribute to; the
      // webhook and startup batch-loop callers deliberately drop `writtenNodes`
      // on the floor, because an unattended sync is nobody's usage.
      recordNodeUsage(db, 'write', result.writtenNodes ?? [], auth);
      // #1330 / #1411 review — refused, deferred and held files are skipped,
      // not failed; say so, or the caller reads a clean sync.
      return textResult(describeSyncOutcome(result));
    },
  );}
