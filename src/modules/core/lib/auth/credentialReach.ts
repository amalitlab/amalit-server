/**
 * #1880 (S4): where a gate asks the register's `sessionCredentialReach` (`core/needs.ts`). It NARROWS and is asked only
 * for a caller with a worker session's credential, after the holder's own gates have answered: every other caller,
 * the person's own token included, gets the gate's answer unchanged, and no rule is read.
 */
import type { AccessOperation } from '../../needs.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { memoryAccessRules } from './memoryAccessRules.js';

type CredentialCaller = { workerCredential?: Readonly<{ id: string }> | null };

/** The memories of `memoryIds` the caller keeps after the credential's narrowing, in their order. */
export async function keepCredentialReach(
  db: PrismaClient,
  caller: CredentialCaller,
  memoryIds: readonly string[],
  operation: AccessOperation,
): Promise<string[]> {
  const credentialId = caller.workerCredential?.id;
  if (!credentialId) return [...memoryIds];
  if (memoryIds.length === 0) return [];
  const allowed = await memoryAccessRules().sessionCredentialReach.allows({ db, credentialId, memoryIds, operation });
  return memoryIds.filter((id) => allowed.has(id));
}

/** The point form: may the caller keep this one memory? Always true for a caller with no credential. */
export async function credentialKeeps(
  db: PrismaClient,
  caller: CredentialCaller,
  memoryId: string,
  operation: AccessOperation,
): Promise<boolean> {
  if (!caller.workerCredential?.id) return true;
  return (await keepCredentialReach(db, caller, [memoryId], operation)).length === 1;
}
