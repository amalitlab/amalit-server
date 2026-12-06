/** Core's in-transaction tombstone safety needs (#6161); specs registers its implementation in composition. */
import type { Prisma } from '../../../generated/prisma/index.js';
import { memoryHoldsQuestions, questionContainedError } from './questionContainment.js';

type Safety = {
  assertNoMintedCorpusCascade: (tx: Prisma.TransactionClient, ids: readonly string[], action: string, advice?: string) => Promise<void>;
};
let safety: Safety | undefined;
export function registerOwnerRootSafety(handler: Safety): void { safety = handler; }
/** Test-only: model a composition without specs. */
export function clearOwnerRootSafety(): void { safety = undefined; }
export async function assertOwnerRootReclaimSafe(tx: Prisma.TransactionClient, ids: string[], action: string, advice: string): Promise<void> {
  for (const id of [...new Set(ids)].sort()) {
    await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
    if (await memoryHoldsQuestions(tx, id)) throw questionContainedError(`Removing this memory (${action})`);
  }
  // In a full composition retain the specs guard, including its test-enabled legacy policy.
  if (safety) await safety.assertNoMintedCorpusCascade(tx, ids, action, advice);
}
export async function reclaimOwnerRootMemory(tx: Prisma.TransactionClient, id: string, allowedUserIds: string[]): Promise<void> {
  const [row] = await tx.$queryRaw<Array<{ deleted_at: Date | null; user_id: string | null }>>`
    SELECT deleted_at, user_id FROM memories WHERE id = ${id} FOR UPDATE`;
  if (!row || row.deleted_at === null || (row.user_id !== null && !allowedUserIds.includes(row.user_id))) return;
  await assertOwnerRootReclaimSafe(tx, [id], 'reclaim the address of the deleted corpus holding', '');
  await tx.memory.delete({ where: { id } });
}
