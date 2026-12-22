/**
 * `hadron_sync_graph`: an on-demand Git sync of one memory. #7499: it stood in `validateTools.ts` beside core's validation
 * tools, which moved into core; this one stays here because it calls the Git integration (`src/tools/gh`).
 *
 * `scopeCtx` arrives through `deps`, as for the other tool families of `server.ts`.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import type { Context } from '../api/graphql/schema/resolvers.js';
import { SYNC_NOT_ATTEMPTED, syncNotAttemptedMessage } from '../../tools/gh/integrations/github/syncNotAttempted.js';
import { recordNodeUsage } from '../../modules/analytics/lib/usageRecorder.js';
import { assertFullyQualifiedUrn, UrnNotQualifiedError } from '../../shared/lib/urn.js';
import { db } from '../../shared/integrations/db/client.js';
import { ownerLimitResult, refusalResult } from '../../modules/core/mcp/toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_SYNC_GRAPH } from '../../modules/core/mcp/coreToolShapes.js';
import { canWriteToMemory, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import { requireMemoryManageAccess } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { isAuthorizationDenial } from '../../modules/auth/lib/auth/isAuthorizationDenial.js';
import { ownerLimitCaller } from '../../modules/auth/lib/ownerLimits/nodes.js';
import { refusalText } from '../../shared/lib/refEcho.js';
import { resolveVisibleMemoryByUrn } from '../../modules/core/mcp/urnResolution.js';

export function registerSyncGraphTool(server: McpServer, deps: { auth: AuthContext; scopeCtx: () => Context }): void {
  const { auth, scopeCtx } = deps;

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
        await requireMemoryManageAccess(scopeCtx(), memory, 'CONTRIBUTOR');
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
  );
}
