import { callerSessionAppId } from '../../../../shared/lib/callSessionApp.js';
import type { AuthContext } from '../../middleware/auth.js';

// Review allowlist for the fields considered by the explicit projection below.
// This type-checked fence makes an added AuthContext field a deliberate choice;
// the list itself does not copy fields or permit an object-spread passthrough.
const AUTH_CONTEXT_KEYS = [
  'limiterIdentity', 'login', 'clientId', 'userId', 'appId', 'appKeyId',
  'sessionId', 'sessionBindingRefused', 'requestSession', 'roles', 'organizationId',
  'signInId', 'apiKeyId', 'signInCredential', 'signInAccessEpoch', 'portalHumanUserId', 'oauthScopes',
  'oauthClientId', 'impersonation', 'workerCredential', 'sessionAppId', 'readOnlyKey',
] as const satisfies readonly (keyof AuthContext)[];
type MissingAuthContextKey = Exclude<keyof AuthContext, (typeof AUTH_CONTEXT_KEYS)[number]>;
const allAuthContextKeysAreConsidered: MissingAuthContextKey extends never ? true : never = true;
void allAuthContextKeysAreConsidered;

/** Copy only server-owned principal data, never a request, cache or DB client. */
export function projectAuthContext(auth: AuthContext): AuthContext {
  const projected = {
    limiterIdentity: auth.limiterIdentity, login: auth.login, clientId: auth.clientId,
    userId: auth.userId, appId: auth.appId, appKeyId: auth.appKeyId,
    sessionId: auth.sessionId, sessionBindingRefused: auth.sessionBindingRefused,
    requestSession: auth.requestSession, roles: auth.roles, organizationId: auth.organizationId,
    signInId: auth.signInId, apiKeyId: auth.apiKeyId, signInCredential: auth.signInCredential,
    signInAccessEpoch: auth.signInAccessEpoch,
    portalHumanUserId: auth.portalHumanUserId, oauthScopes: auth.oauthScopes,
    oauthClientId: auth.oauthClientId, impersonation: auth.impersonation,
    workerCredential: auth.workerCredential, sessionAppId: callerSessionAppId(auth),
    // #9906: a projected copy of a read-only key's context stays read-only.
    readOnlyKey: auth.readOnlyKey,
  } satisfies AuthContext & Record<keyof AuthContext, unknown>;
  return projected;
}
