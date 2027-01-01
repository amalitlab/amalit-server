/**
 * softDeleteAsset — set the asset's `deleted_at` column. The R2
 * object is retained for 24h (the retention window); the janitor
 * sweeps after.
 *
 * Spec: spec-kits/specs/004-asset-upload/contracts/controller-api.md
 *
 * Per FR-017/FR-022. Caller needs current Memory write access and must
 * be the uploader or an admin of the Memory's current organization. #9946: on a
 * memory with no organization, the uploader or the memory's owner (see
 * `userOwnedAssetAuthority.ts`).
 */

import type { Asset, PrismaClient } from '../../../../generated/prisma/index.js';
import { logAssetEvent } from '../../lib/asset/audit.js';
import { AssetUploadError } from './beginAssetUpload.js';
import type { AssetCallerContextV2 } from './beginAssetUpload.js';
import { requireCurrentAssetMemoryWrite } from './assetMemoryWriteGate.js';
import { requireUserOwnedAssetAuthority, requireUserOwnedAssetWriteGate } from './userOwnedAssetAuthority.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

export interface SoftDeleteAssetInput {
  assetId: string;
}

export type IsAdminFor = (
  db: DbClient,
  userId: string,
  organizationId: string,
) => Promise<boolean>;

export async function softDeleteAsset(
  db: PrismaClient,
  caller: AssetCallerContextV2,
  input: SoftDeleteAssetInput,
  isAdminFor: IsAdminFor,
): Promise<Asset> {
  const asset = await db.asset.findUnique({
    where: { id: input.assetId },
    include: {
      memory: { select: { organizationId: true } },
    },
  });
  if (!asset || asset.deletedAt) {
    throw new AssetUploadError('NOT_FOUND', 'asset not found');
  }
  // 006-asset-upload-redesign: Asset.memory is nullable to support
  // staging. softDelete only applies to attached assets — staged
  // assets are managed via the staging-TTL janitor sweep, not soft
  // delete. Reject explicitly to give a clear error.
  if (!asset.memory) {
    throw new AssetUploadError('INVALID_INPUT', 'cannot soft-delete a staged (unattached) asset');
  }
  // #9946: the memory's organization is read again on the locked row below, where the rule is chosen.
  const userOwned = !asset.memory.organizationId;

  const updated = await db.$transaction(async (tx) => {
    const memory = userOwned
      ? await requireUserOwnedAssetWriteGate(tx, caller, asset.memoryId!)
      : await requireCurrentAssetMemoryWrite(tx, caller, asset.memoryId!);
    const current = await tx.asset.findUnique({
      where: { id: asset.id }, select: { id: true, memoryId: true, deletedAt: true, uploadedBy: true },
    });
    if (!current || current.deletedAt || current.memoryId !== memory.id) {
      throw new AssetUploadError('NOT_FOUND', 'asset not found');
    }
    if (!memory.organizationId) {
      requireUserOwnedAssetAuthority(memory, current.uploadedBy, caller, 'asset soft-delete is not supported for a memory with no owner');
      return tx.asset.update({ where: { id: current.id }, data: { deletedAt: new Date() } });
    }
    const isUploader = current.uploadedBy === caller.userId;
    const isAdmin = isUploader ? false : await isAdminFor(tx, caller.userId, memory.organizationId);
    if (!isUploader && !isAdmin) {
      throw new AssetUploadError('PERMISSION_DENIED', 'caller is not the uploader or an org admin');
    }
    return tx.asset.update({
      where: { id: current.id }, data: { deletedAt: new Date() },
    });
  });

  logAssetEvent({
    operation: 'soft-deleted',
    assetId: asset.id,
    memoryId: asset.memoryId,
    userId: caller.userId,
    appId: caller.appId ?? null,
  });

  return updated;
}
