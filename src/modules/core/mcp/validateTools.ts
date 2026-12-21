/**
 * #46 seam B: the validation tools: hadron_validate and hadron_check_node_schema (#5736),
 * moved out of `server.ts` with no change of behavior. The checks themselves live in the shared memory-validation and
 * schema libraries the GraphQL queries use, so the two surfaces cannot drift.
 *
 * `scopeCtx` (`callContext.ts`) arrives through `deps`: other tools share it.
 */
import type { AmalitMcpServer as McpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { assertFullyQualifiedUrn, UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { db } from '../../../shared/integrations/db/client.js';
import { refusalResult } from './toolError.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { SHAPE_HADRON_VALIDATE, SHAPE_HADRON_CHECK_NODE_SCHEMA } from './coreToolShapes.js';
import { validateMemoryNodes, formatFindingLine, formatValidationProse } from '../lib/memoryValidation.js';
import { NodeNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { checkNodeSchemaForCaller } from '../api/graphql/schema/resolvers.query.memory.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { memoizedMemoryUrnLookup, nodeUrn, resolveVisibleMemoryByUrn } from './urnResolution.js';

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
}
