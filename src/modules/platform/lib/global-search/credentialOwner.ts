/**
 * hadron-internal#207 (cor:dmo:050:12): the owner bound a search surface hands the engine for a worker session's
 * credential (`SearchPrincipal.credentialOwner`). GraphQL `globalSearch` and MCP `amalit_search` both ask it, so the two
 * cannot drift. Read from the credential's own row, never from the request's App selection.
 */
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { credentialIsNarrowed } from '../../../core/lib/auth/credentialReach.js';
import { sessionCredentialAppWhere, type CredentialAppOwnerWhere } from '../auth/sessionCredentialReach.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';

/**
 * `undefined` for a caller the register's `sessionCredentialReach` does not narrow (nothing changes); for one it does, the
 * owner of the credential's own App, or `null` when there is none to read (the search then finds nothing).
 */
export async function searchCredentialOwner(
  db: Pick<PrismaClient, 'workerSessionCredential' | 'app'>,
  caller: AuthContext,
): Promise<CredentialAppOwnerWhere | null | undefined> {
  if (!credentialIsNarrowed(caller)) return undefined;
  return caller.workerCredential?.id ? sessionCredentialAppWhere(db, caller.workerCredential.id) : null;
}
