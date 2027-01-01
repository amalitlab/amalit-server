import type { Prisma } from '../../../../generated/prisma/index.js';
import { AssetUploadError, type AssetCallerContextV2 } from './beginAssetUpload.js';
import { requireCurrentAssetMemoryWrite } from './assetMemoryWriteGate.js';

type LockedMemory = Awaited<ReturnType<typeof requireCurrentAssetMemoryWrite>>;

/**
 * #9946: the write gate for an Asset delete or restore on a memory that has NO organization (a user-owned memory). It runs
 * {@link requireCurrentAssetMemoryWrite} (the shared gate, under the memory row lock), and for the caller who fails it answers
 * exactly as for a missing asset, so an id cannot be probed: the answer for a stranger is the one this surface gave before the
 * change. A caller who holds write access goes on to {@link requireUserOwnedAssetAuthority}.
 */
export async function requireUserOwnedAssetWriteGate(
  tx: Prisma.TransactionClient, caller: AssetCallerContextV2, memoryId: string,
): Promise<LockedMemory> {
  try {
    return await requireCurrentAssetMemoryWrite(tx, caller, memoryId);
  } catch (error) {
    if (error instanceof AssetUploadError && error.code === 'PERMISSION_DENIED') throw new AssetUploadError('NOT_FOUND', 'asset not found');
    throw error;
  }
}

/**
 * #9946: who may delete or restore an Asset of a memory with no organization: (a) its uploader, who has just passed the write
 * gate, or (b) the memory's owner, `ownerUserId` on the row that gate locked (the person whose memory it is; `userId` is only the
 * personal/private strict owner and is NULL on a plain user-owned memory). Anyone else with write access is refused as on an
 * organization memory. A memory with neither an organization nor an owner (an invariant break, `chk_memory_owner_xor`) refuses:
 * fail closed, with the text this surface gave before. The caller's id is the person a principal acts for; a worker run or an
 * App key gains nothing here that the write gate did not already give it, because this only narrows what that gate admitted.
 */
export function requireUserOwnedAssetAuthority(
  memory: Pick<LockedMemory, 'organizationId' | 'ownerUserId'>, uploadedBy: string | null,
  caller: Pick<AssetCallerContextV2, 'userId'>, failClosedMessage: string,
): void {
  if (memory.organizationId !== null || memory.ownerUserId === null) throw new AssetUploadError('NOT_FOUND', failClosedMessage);
  if (uploadedBy !== null && uploadedBy === caller.userId) return;
  if (memory.ownerUserId === caller.userId) return;
  throw new AssetUploadError('PERMISSION_DENIED', 'caller is not the uploader or the memory owner');
}
