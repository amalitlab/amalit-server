/**
 * #1880 (S4): where a gate asks the register's `sessionCredentialReach` (`core/needs.ts`). It NARROWS, after the holder's
 * own gates have answered, and only for a caller the rule says it applies to (`appliesTo`, a worker session's
 * credential in `platform`'s answer). `core` never decides that itself (Braxton, #1880 issuecomment-7938161400): for
 * every other caller, the person's own token included, the gate's answer stays as it is.
 */
import type { AccessOperation } from '../../needs.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { memoryAccessRules } from './memoryAccessRules.js';

/** Synchronous: does the rule narrow this caller at all? */
export function credentialIsNarrowed(caller: AuthContext): boolean {
  return memoryAccessRules().sessionCredentialReach.appliesTo(caller);
}

/** The memories of `memoryIds` the caller keeps after the rule's narrowing, in their order. */
export async function narrowToCredentialReach(
  db: PrismaClient,
  caller: AuthContext,
  memoryIds: readonly string[],
  operation: AccessOperation,
): Promise<string[]> {
  if (!credentialIsNarrowed(caller)) return [...memoryIds];
  if (memoryIds.length === 0) return [];
  const allowed = await memoryAccessRules().sessionCredentialReach.allows({ db, caller, memoryIds, operation });
  return memoryIds.filter((id) => allowed.has(id));
}

/** The point form: may the caller keep this one memory? */
export async function credentialReaches(db: PrismaClient, caller: AuthContext, memoryId: string, operation: AccessOperation): Promise<boolean> {
  if (!credentialIsNarrowed(caller)) return true;
  return (await narrowToCredentialReach(db, caller, [memoryId], operation)).length === 1;
}
