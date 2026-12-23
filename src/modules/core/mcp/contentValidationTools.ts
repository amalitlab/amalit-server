/**
 * `core`'s content-validation reports over MCP: `amalit_record_content_validation` (#7499, PR 3 of 4: moved from the
 * composition's MCP server).
 *
 * The check of a session the call names belongs to the connection, so the host answers it (`sessionBinding`).
 */
import { db } from '../../../shared/integrations/db/client.js';
import { refusalText } from '../../../shared/lib/refEcho.js';
import { UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { mcpRequestSessionContext } from '../../auth/mcp/requestSession.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { contentValidationReportMutations } from '../api/graphql/schema/resolvers.contentValidationReport.js';
import { type Context } from '../api/graphql/schema/resolvers.helpers.js';
import { SHAPE_HADRON_RECORD_CONTENT_VALIDATION } from './coreToolShapes.js';
import { codedRefusalText, refusalResult, toolErrorResult } from './toolError.js';

export function registerContentValidationTools(
  server: AmalitMcpServer,
  { auth, sessionBinding }: {
    auth: AuthContext;
    /** The binding of a session the call names, as the request layer's shared gate judges it; null when it does not hold. */
    sessionBinding: (sessionId: string) => Promise<object | null>;
  },
): void {

  // #1332 (cor:dmo:160:01): one write path for content-validation reports, delegated to the
  // GraphQL resolver, so the gates, the ordered refusals and the server-derived reporter are
  // computed once. The reporter is never an argument: a bound worker session reports as that
  // worker, otherwise the caller's own user or App key does.
  server.tool(
    'amalit_record_content_validation',
    'Record the result of running a node\'s validation task on one revision of the node (cor:dmo:160:01). Advisory: it never edits the node or blocks a write. '
      + 'validationTaskRef is a task the node\'s rules name now (the "Validation tasks" line of amalit_get_node lists them), and validationTaskRevision the task revision that ran. Any writer of the memory may report except the author of that node revision; '
      + 'if you started a worker session with amalit_start_session, the report is recorded as that worker. runId makes a retry idempotent (same runId, same reporter, same revisions returns the first report); '
      + 'any other reuse is refused [content_validation_run_id_conflict]. A [conflict] means the node changed during the call: nothing was written, re-read it and decide whether to report again.',
    SHAPE_HADRON_RECORD_CONTENT_VALIDATION,
    async ({ nodeRef, nodeRevision, validationTaskRef, validationTaskRevision, outcome, runId, session }) => {
      // The #1701 gate already published the named session's actor, or cleared it when the
      // session did not validate. A refused argument is carried to the resolver, which refuses
      // SESSION_NOT_BOUND only after the not-found and writer gates; it never falls back to
      // recording the report as the caller's own principal.
      const requestSession = mcpRequestSessionContext(auth);
      const argumentRefused = typeof session === 'string' && session.length > 0
        && !(await sessionBinding(session));
      const ctx: Context = {
        db, userId: auth.userId,
        workerCredential: auth.workerCredential,
        clientId: auth.clientId,
        appId: auth.appId, appKeyId: auth.appKeyId,
        ...requestSession,
        sessionBindingRefused: requestSession.sessionBindingRefused || argumentRefused,
        apiKeyId: auth.apiKeyId, signInId: auth.signInId,
        roles: auth.roles, organizationId: auth.organizationId,
        impersonation: auth.impersonation,
      };
      try {
        const receipt = await contentValidationReportMutations.recordNodeContentValidationReport(
          {}, { nodeRef, nodeRevision, validationTaskRef, validationTaskRevision, outcome, runId }, ctx,
        );
        const r = receipt.report;
        return textResult(
          `${receipt.replayed ? 'Replayed (nothing written)' : 'Recorded'}: ${r.outcome} for revision ${r.nodeRevision} of node ${receipt.nodeId}`
            + ` (task ${r.validationTaskRef ?? 'unreadable'}${r.validationTaskRevision ? ` revision ${r.validationTaskRevision}` : ''}; author check ${r.authorCheck}).`
            + ` Current revision state: ${receipt.state}.`,
        );
      } catch (e) {
        if (e instanceof UrnNotQualifiedError) return refusalResult(`[bad_user_input] ${refusalText(e)}`);
        return toolErrorResult(e, () => codedRefusalText(e), 'amalit_record_content_validation:resolver');
      }
    },
  );
}
