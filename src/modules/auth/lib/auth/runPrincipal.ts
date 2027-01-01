import { internalRateIdentity } from '../rateLimit/identity.js';
/**
 * The client-id prefix of a headless AppRun principal (`runContext`,
 * cor:agt:010:01): the App plus an optional on-behalf-of user, never a session.
 */
export const RUN_CLIENT_PREFIX = 'run:';

/**
 * Is this principal an AppRun acting for its App (and possibly on a user's
 * behalf), rather than the user acting directly? A run carries `userId` and
 * `appId` but no `sessionId`, so a user-id check alone cannot tell it from a
 * direct user credential. Gates that grant a user something beyond their
 * App's scope must exclude runs (#1503).
 */
export function isRunPrincipal(auth: { clientId?: string | null }): boolean {
  return auth.clientId?.startsWith(RUN_CLIENT_PREFIX) === true;
}

/**
 * A headless AppRun acting for its App alone: the run client id, an App, and NO user, session or impersonation. A user-backed run
 * carries its user's authority and gains nothing from a `memory.write` grant (#5404). #9109: moved down from
 * `platform/lib/grants/writeGrant.ts` (which re-exports it), so `core`'s node write door can hold such a run to its grant's edges.
 */
export function isUserlessRunPrincipal(auth: { clientId?: string | null; userId?: string | null; appId?: string | null; sessionId?: string | null; impersonation?: unknown }): boolean {
  return isRunPrincipal(auth) && !auth.userId && !!auth.appId && !auth.sessionId && !auth.impersonation;
}

/**
 * hadron-internal#287 (cor:acl:020:03, cor:agt:010:01): the one App this credential's participation is scoped to, or
 * undefined for a caller acting as a person. An App key and a run are scoped to their App, with or without a person behind
 * them. An active-App selection and a session binding are not: they focus a request and do not narrow what it reads.
 * Tell these apart here, by credential; `appId` and `userId` are set on all of them.
 */
export function credentialAppId(auth: { appId?: string | null; appKeyId?: string | null; clientId?: string | null }): string | undefined {
  return auth.appId && (auth.appKeyId || isRunPrincipal(auth)) ? auth.appId : undefined;
}

/** One definition of the authority carried by a headless activation or setup. */
/**
 * #5077: a run of an App a person owns has no organization; its principal then carries none, as that App's key does
 * (`organizationId` undefined, never null). No memory gate filters by the principal's own organization.
 */
export function runAuthContext(run: { id: string; appId: string; userId: string | null; organizationId: string | null }): import('../../middleware/auth.js').AuthContext {
  return { workerCredential: null, limiterIdentity: internalRateIdentity(run.appId), appId: run.appId, userId: run.userId ?? undefined, organizationId: run.organizationId ?? undefined,
    clientId: `${RUN_CLIENT_PREFIX}${run.id}`, roles: [] };
}
