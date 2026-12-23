/**
 * #6405 (grants slice 1; hrn:node:hadronmemory.com:specs:cor:acl:140:03 "the use-recording door", Proposed): `amalit_record_grant_use`, a
 * worker's call to record that it is about to use a grant for an act the server cannot see (the action's level is HARNESS_INSTRUCTION,
 * such as `prod.read`). A thin call into the SAME `recordGrantUse` GraphQL door (resolvers.grantUse.ts), so the caller gate, the judging
 * and the refusal codes are one; this file only carries the connection's principal and its session.
 *
 * WHO ACTS. The worker whose session the call names. The caller-session gate (#1701) takes the optional `session` on every writer and
 * publishes the worker as the actor when it validates; a call with no worker session, a key, a run or an impersonated session gets the
 * door's one GRANT_NOT_FOUND. Present only where signing is switched on, as `createGrant` is: without signing no grant can be signed.
 */
import { z } from 'zod';
import { GraphQLError } from 'graphql';
import type { AmalitMcpServer as McpServer } from '../../../shared/mcp/amalitMcpServer.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { grantUseMutations } from '../api/graphql/schema/resolvers.grantUse.js';
import { GRANT_USE_CODES } from '../lib/grants/recordUse.js';
import { signingSurfacePolicy } from '../../auth/lib/signing/surface.js';
import { mcpRequestSessionContext } from '../../auth/mcp/requestSession.js';
import { validateSessionBinding } from '../lib/requestSessionBinding.js';
import { jsonObjectInput } from '../../../shared/lib/jsonObjectInput.js';

export const SHAPE_RECORD_GRANT_USE = {
  grant: z.string().min(1).describe('The grant\'s id or URN (hrn:grant:…), as amalit grants / the grant query show it.'),
  values: jsonObjectInput().describe('EVERY parameter of the grant\'s action, each as one string, exactly as you are about to act (for prod.read: {"target":"logs","query-shape":"counts"}). For act.described: {"act": the signed words, exactly as the grant shows them}; what you are about to do goes in detail. Judged against the signed terms.'),
  detail: z.string().min(1).max(2000).describe('Your own words about the act you are about to do, 1 to 500 characters (the door counts them), no control, invisible or direction-changing character, except tab, line breaks, the zero-width joiner and non-joiner, and the text and emoji variation selectors. Never a secret.'),
  // Declared here, not added by the caller-session gate, so the handler receives it: the USE event records the session the call came from.
  session: z.string().optional().describe('Your open worker session id (amalit_whoami lists it). Only a worker session may record a grant use; with none, or one that is not yours, the answer is [grant_not_found] and nothing is written.'),
};

const text = (t: string, isError = false) => ({ ...(isError ? { isError: true as const } : {}), content: [{ type: 'text' as const, text: t }] });

/** Register the tool on one MCP server instance. `auth` is the connection's principal. */
export function registerGrantUseTools(server: McpServer, { db, auth }: { db: PrismaClient; auth: AuthContext }): void {
  if (!signingSurfacePolicy().signing) return;
  const ctxOf = (): Context => ({
    db, transport: 'mcp', clientId: auth.clientId ?? undefined, userId: auth.userId ?? undefined,
    workerCredential: auth.workerCredential,
    apiKeyId: auth.apiKeyId ?? undefined,
    signInId: auth.signInId, appId: auth.appId ?? undefined, appKeyId: auth.appKeyId ?? undefined, roles: auth.roles as Context['roles'],
    organizationId: auth.organizationId ?? undefined, impersonation: auth.impersonation,
    ...mcpRequestSessionContext(auth),
  });
  /** The caller's context with the session the call NAMES when it is one of the caller's own open sessions (the USE event records it). */
  const ctxFor = async (session: string | undefined): Promise<Context | null> => {
    const ctx = ctxOf();
    if (typeof session === 'string' && session.length > 0) {
      // A session the call names that is not one of the caller's own open sessions is refused, never ignored: the use would otherwise be
      // spent and recorded under the connection's bound session while the caller believes it named another (#6471 blind F1).
      if (!(await validateSessionBinding(db, auth, session))) return null;
      ctx.sessionId = session;
    }
    return ctx;
  };
  server.tool(
    'amalit_record_grant_use',
    'Record that you are about to use a grant, BEFORE you act, for an act the server cannot see (a grant whose action is enforced by the harness, such as prod.read: the read-only production look). Pass the grant, the exact values of the act (every parameter of the grant\'s action, each one string) and your own words about it. For act.described, pass the signed words exactly as the grant shows them as the value act, and say in detail what you are about to do and to what: the server compares only the words, so you judge whether they clearly cover the act, and where they do not, do not act and ask for a new grant. In one step the server checks that the signed terms cover those values and spends one use; a one-use grant then reads spent, and two racing calls record once. The record is your own account made before you act, not proof the act happened. Refusals write nothing: grant_not_found (unknown, not yours, or not a worker session: one answer), grant_not_recordable, grant_pending, grant_spent, grant_expired, grant_revoked, grant_withdrawn, grant_holder_gone, grant_not_started, grant_not_covering, bad_user_input. If it refuses, do not act.',
    SHAPE_RECORD_GRANT_USE,
    async ({ grant, values, detail, session }: { grant: string; values: unknown; detail: string; session?: string }) => {
      try {
        const ctx = await ctxFor(session);
        if (!ctx) return text('[grant_not_found] Grant not found.', true);
        const r = await grantUseMutations.recordGrantUse(null, { grantRef: grant, values, detail }, ctx);
        return text(JSON.stringify(r));
      } catch (e) {
        // Only the door's own refusals are answered; anything else is a fault and propagates.
        if (e instanceof GraphQLError && (GRANT_USE_CODES as readonly unknown[]).includes(e.extensions?.code)) {
          return text(`[${String(e.extensions.code).toLowerCase()}] ${e.message}`, true);
        }
        throw e;
      }
    },
  );
}
