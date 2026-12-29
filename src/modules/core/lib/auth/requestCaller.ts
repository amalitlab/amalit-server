/**
 * #6909 (cor:sec:040:02, cor:sec:040:04): the one place a request or a tool call publishes who it is for, so no door can
 * publish its user and forget the caller a held personal key may be served to (`sessionKeyCache.getByMemoryId`).
 *
 * - the user, as before (#2176, `publishUser`): attribution of writes and revisions;
 * - the key owner: the same user, but only when the caller acts as themselves (`actsAsThemselves`: an unbound user
 *   credential; no App key, run, impersonation or worker session bound at init or per request, and no refused
 *   binding). Every other caller is served no held key of a `personal` memory.
 *
 * `encryptedPersonal6909.test.ts` (composition) scans the source: `publishUser(` is called here and in `requestActor.ts` only.
 */
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { publishKeyOwner, publishUser } from '../../../../shared/lib/requestActor.js';
import { actsAsThemselves } from './granteeShareAccess.js';

export function publishRequestCaller(auth: AuthContext): void {
  publishUser(auth.userId ?? null);
  publishKeyOwner(actsAsThemselves(auth) ? auth.userId : null);
}
