import type { AuthContext } from '../middleware/auth.js';

/**
 * amalit-server#7097 — what kind of credential a request authenticated with, for its request line. A kind, never an
 * identifier: the line carries no user, organization or key id, hashed or not.
 *
 * - `impersonation`: an admin's impersonation JWT (checked first: its `userId` is the target's).
 * - `app_key`: an `hdr_app_` key.
 * - `oauth_key`: an `hdr_user_` key the OAuth token exchange issued to a client application.
 * - `user_key`: any other `hdr_user_` key.
 * - `sign_in`: a person's sign-in JWT (the portal's credential).
 * - `anonymous`: no credential, or one that did not authenticate.
 *
 * A host key is not told apart from another App key: that needs a database read (`appIdFold.ts`), and this is pure.
 */
export type CallerKind = 'impersonation' | 'app_key' | 'oauth_key' | 'user_key' | 'sign_in' | 'anonymous';

export function callerKind(auth: Pick<AuthContext, 'impersonation' | 'appKeyId' | 'apiKeyId' | 'oauthClientId' | 'signInCredential' | 'userId'>): CallerKind {
  if (auth.impersonation) return 'impersonation';
  if (auth.appKeyId) return 'app_key';
  if (auth.apiKeyId) return auth.oauthClientId ? 'oauth_key' : 'user_key';
  if (auth.signInCredential && auth.userId) return 'sign_in';
  return 'anonymous';
}
