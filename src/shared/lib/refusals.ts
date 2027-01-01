/**
 * Typed forms of the refusals most resolvers raise (#1789; not-found added by #4537). A plain `new Error('Forbidden')` is indistinguishable from
 * an internal fault, so the generic-error boundary (cor:api:260:01) would genericize an authorization refusal; these carry
 * their code, which also reaches the wire as FORBIDDEN / UNAUTHENTICATED instead of INTERNAL_SERVER_ERROR. The message is
 * unchanged, so callers that read it keep working.
 */
import { GraphQLError } from 'graphql';

export function forbiddenError(message = 'Forbidden'): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'FORBIDDEN' } });
}

export function unauthenticatedError(): GraphQLError {
  return new GraphQLError('Unauthenticated', { extensions: { code: 'UNAUTHENTICATED' } });
}

/**
 * #8903: the one refusal for "an impersonated session may not do this" (code IMPERSONATION_READ_ONLY, HTTP 403 extension). The
 * mutation plugin and the API-key inventory read build it here, so the code and the status cannot drift between them; each
 * keeps its own message, and `extra` carries what only one of them says (the plugin's `blockedFields`).
 */
export function impersonationReadOnlyError(message: string, extra: Record<string, unknown> = {}): GraphQLError {
  return new GraphQLError(message, { extensions: { code: 'IMPERSONATION_READ_ONLY', ...extra, http: { status: 403 } } });
}

/**
 * amalit-server#9906: the one refusal for "the App key that reads private memory does not write" (code READ_ONLY_KEY, HTTP 403
 * extension). The GraphQL plugin, the MCP tool gate and the session-outcome route build it here, so the code and the message
 * cannot drift between the doors.
 */
export const READ_ONLY_KEY_MESSAGE = 'This key reads and never writes.';
export function readOnlyKeyError(extra: Record<string, unknown> = {}): GraphQLError {
  return new GraphQLError(READ_ONLY_KEY_MESSAGE, { extensions: { code: 'READ_ONLY_KEY', ...extra, http: { status: 403 } } });
}

/**
 * A typed not-found refusal named for its entity (#4537; hrn:node:hadronmemory.com:specs:cor:api:140:01 fixes the
 * entity-named code, e.g. SESSION_NOT_FOUND). The code is the caller's, so no surface is hard-wired to a bare NOT_FOUND;
 * clients map any `*_NOT_FOUND` to not-found. Use one call, with one message, for every reason a reference does not
 * resolve for the caller (missing, deleted, another tenant's), so the answer is no existence oracle
 * (hrn:node:hadronmemory.com:specs:cor:api:260:01).
 */
export function notFoundError(code: `${string}_NOT_FOUND`, message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code } });
}

/**
 * #6607: the App has no such end user and may not create one now (hrn:node:hadronmemory.com:specs:cor:api:260:01). One code
 * and one message per policy for every kind of miss (never used, deleted, another App's, an Amalit account's), and the supplied
 * external id is never quoted (hrn:node:hadronmemory.com:specs:cor:api:140:01): it may be an email address. The advice differs
 * because under DENY `createAppUser` refuses too (hrn:node:hadronmemory.com:specs:cor:dmo:050:02).
 */
export function appUserNotFoundError(policy: 'EXPLICIT' | 'DENY'): GraphQLError {
  return notFoundError(
    'USER_NOT_FOUND',
    policy === 'DENY'
      ? 'This App has no such end user, and this App does not create users.'
      : 'This App has no such end user. Create the user with createAppUser first, or have an App manager allow implicit user creation.',
  );
}
