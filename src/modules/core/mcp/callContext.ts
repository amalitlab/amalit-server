/**
 * The GraphQL Context an MCP tool hands to the resolver it delegates to, built from the connection's caller (#7499; moved
 * from `createMcpServerInstance` with no change). Each reads `auth` when it is called, not when the tool is registered:
 * a connection's caller may select an App or bind a session between two calls.
 *
 * They are separate because they differ on purpose: what a context leaves out decides what the resolver may do with it.
 */
import { db } from '../../../shared/integrations/db/client.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal, mcpRequestSessionContext } from '../../auth/mcp/requestSession.js';
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';
import { mcpReadsTask } from './taskReadGate.js';

/**
 * GraphQL Context for the scope tools — appId + sessionId are load-bearing (#206). `sessionId` is set twice on purpose: by
 * `mcpContextSessionFields` and again by the last spread, `mcpDelegatedPrincipal`, which copies the projected principal (#7770).
 * Either alone delivers it, so dropping one changes no value; `callContext7770.test.ts` pins the values and fails only when both go.
 */
export const mcpScopeCtx = (auth: AuthContext): Context => ({
  db,
  readsAuthorTask: mcpReadsTask(auth), // #1329: every direct writer's reader comes from here, through mcpRecoveryCtx()
  clientId: auth.clientId ?? undefined,
  userId: auth.userId ?? undefined, workerCredential: auth.workerCredential,
  apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
  appId: auth.appId ?? undefined,
  ...mcpContextSessionFields(auth),
  roles: auth.roles as Context['roles'],
  organizationId: auth.organizationId ?? undefined,
  ...mcpDelegatedPrincipal(auth),
});

/**
 * #2175: explicit recovery twins delegate to the same writer-plus-reader resolver gate. The recovery writer refuses an
 * impersonating caller by reading `ctx.impersonation` (`recoveryPrincipal`, resolvers.recovery.ts). The field arrives twice, from the
 * line below and from `mcpScopeCtx`'s last spread (`mcpDelegatedPrincipal`); `platform/mcp/server.recoveryImpersonation7770.test.ts` pins `hadron_restore_node`
 * and the recovery reads under impersonation and fails only when both sources go (#7770).
 */
export const mcpRecoveryCtx = (auth: AuthContext): Context => ({ ...mcpScopeCtx(auth), appKeyId: auth.appKeyId ?? undefined,
  impersonation: auth.impersonation ?? undefined });

/**
 * #3659: Node.validationTasks reads as the recorder does, so it needs what the recorder's context
 * carries and scopeCtx() does not: an impersonator would otherwise read as a writer.
 */
export const mcpValidationReadCtx = (auth: AuthContext): Context => ({ ...mcpScopeCtx(auth), appKeyId: auth.appKeyId ?? undefined,
  ...mcpRequestSessionContext(auth), impersonation: auth.impersonation ?? undefined });

/** The GraphQL context for a delegated door call (the governed doors, `retireSpec`). */
export const mcpDoorCtx = (auth: AuthContext, canReplay?: Context['governedCanReplay']): Context => ({
  db,
  readsAuthorTask: mcpReadsTask(auth), // #1329
  // #1301: a refusal from the delegated door addresses an MCP caller, and
  // names an MCP door only if this call could be replayed through it.
  transport: 'mcp',
  ...(canReplay ? { governedCanReplay: canReplay } : {}),
  clientId: auth.clientId ?? undefined,
  userId: auth.userId ?? undefined, workerCredential: auth.workerCredential,
  // #1868: the presented hdr_user_ key, for any gate on the door's path that
  // re-checks it (consistency with the other delegating contexts).
  apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
  appId: auth.appId ?? undefined,
  ...mcpContextSessionFields(auth),
  roles: auth.roles as Context['roles'],
  organizationId: auth.organizationId ?? undefined,
  ...mcpDelegatedPrincipal(auth),
});

/** The GraphQL context of the object and edge tools. */
export const mcpObjectCtx = (auth: AuthContext): Context => ({
  db,
  readsAuthorTask: mcpReadsTask(auth), // #1329
  clientId: auth.clientId ?? undefined,
  userId: auth.userId ?? undefined, workerCredential: auth.workerCredential,
  apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
  appId: auth.appId ?? undefined,
  ...mcpContextSessionFields(auth),
  roles: auth.roles as Context['roles'],
  organizationId: auth.organizationId ?? undefined,
  ...mcpDelegatedPrincipal(auth),
});
