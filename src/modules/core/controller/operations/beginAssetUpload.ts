/**
 * beginAssetUploadV2 — mint a presigned PUT URL for a direct-to-R2
 * upload into a named memory and stash the upload metadata in the
 * registry so completeAssetUpload can validate the bytes that landed.
 * Also home to the asset operations' shared error and caller types.
 *
 * The agent-addressed v1 `beginAssetUpload` (agentUrn) was removed from
 * the API (#6153, Holger's answer A to QLE): no first-party
 * client called it, and it was the memory layer's last import from the
 * modules above it.
 */

import { assetLimitCaller, checkAssetBytesHeadroom } from '../../lib/asset/ownerBytes.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { buildStorageKey, buildStagingKey } from '../../lib/asset/storageKey.js';
import { getEffectiveLimits } from '../../lib/asset/limits.js';
import { recordUpload } from '../../lib/asset/uploadRegistry.js';
import { logAssetEvent } from '../../lib/asset/audit.js';
import {
  assertMemoryAcceptsUploads,
  MemoryNotAcceptingUploadsError,
  MemoryNotFoundError,
} from '../../lib/asset/gate.js';
import { canReadMemory, canWriteToMemory } from '../../mcp/access-control.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { resolveMemoryRef } from '../../lib/entityRef/memoryRef.js';
import { UrnNotQualifiedError } from '../../../../shared/lib/urn.js';
import { mintPutUrl } from '../../integrations/objectstore/index.js';
// Lives in retention.ts because the orphan reaper derives its
// minimum-age threshold from it — an object younger than a presigned
// PUT's lifetime may still be an upload in flight.
import { PRESIGN_TTL_SECONDS } from '../../lib/asset/retention.js';
import { AssetUploadError } from './assetUploadError.js';

export type UploadIntent = 'USER' | 'AGENT_REQUEST';

/**
 * Caller identity. `appId` is the App that authenticated (if any —
 * portal JWT users have no appId). The user is always present.
 */
export interface AssetCallerContext {
  appId?: string;
  userId: string;
}

export interface AssetUploadTicket {
  uploadId: string;
  putUrl: string;
  putHeaders: Array<{ name: string; value: string }>;
  expiresAt: Date;
  storageKey: string;
  maxSizeBytes: number;
  allowedMimeType: string;
}

// The refusal lives in `assetUploadError.ts`, so the error boundary can name it without this file's graph (#8004).
export { AssetUploadError } from './assetUploadError.js';

// ──────────────────────────────────────────────────────────────────────
// v2 — memory-addressed surface (spec 006).
// ──────────────────────────────────────────────────────────────────────

export interface BeginAssetUploadV2Input {
  memoryId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  description?: string;
  uploadIntent: UploadIntent;
  uploadRequestId?: string;
}

/**
 * v2 caller context — extended with the fields canWriteToMemory needs
 * (roles + organizationId) so the controller can check write access
 * against the memory directly, without traversing an agent's gate.
 */
export interface AssetCallerContextV2 extends AssetCallerContext, Omit<AuthContext, 'userId' | 'appId'> {
  roles?: AuthContext['roles'];
  organizationId?: string;
  sessionId?: AuthContext['sessionId'];
  impersonation?: AuthContext['impersonation'];
}

/**
 * beginAssetUploadV2 — memory-addressed begin per spec 006.
 *
 * Caller specifies the destination memory directly. The controller:
 *   1. Validates the memory exists.
 *   2. Validates the caller has write access to it (zero-trust check
 *      per Constitution Principle V).
 *   3. Validates the memory accepts uploads (`Memory.acceptsUploads = true`).
 *   4. Validates size + MIME against effective limits.
 *   5. Builds the storage key, mints the presigned PUT, records the
 *      upload registry, returns the ticket.
 *
 * No agent traversal — v2's whole point is decoupling from agents.
 * `agentId` on the registry entry is null on this path.
 */
export async function beginAssetUploadV2(
  db: PrismaClient,
  caller: AssetCallerContextV2,
  input: BeginAssetUploadV2Input,
): Promise<AssetUploadTicket> {
  if (input.uploadIntent === 'AGENT_REQUEST' && !input.uploadRequestId) {
    throw new AssetUploadError(
      'INVALID_INPUT',
      'uploadRequestId required when uploadIntent=AGENT_REQUEST',
    );
  }

  // 007-entity-id-or-urn: input.memoryId may be a raw ID, a bare URN,
  // or a prefixed URN. Resolve to a definite ID before any subsequent
  // checks so all branches operate on a consistent shape.
  //
  // Spec 022: `resolveMemoryRef` throws `UrnNotQualifiedError` for non-ID
  // inputs that lack the `<org>:<memory>` shape — let it propagate so the
  // GraphQL formatError can surface it as `URN_NOT_QUALIFIED`. Genuine
  // not-found errors (and other shape failures) still become NOT_FOUND.
  let memoryId: string;
  try {
    ({ id: memoryId } = await resolveMemoryRef(db, input.memoryId));
  } catch (e) {
    if (e instanceof UrnNotQualifiedError) throw e;
    throw new AssetUploadError('NOT_FOUND', 'memory not found');
  }

  // 1. Memory existence (already verified by resolveMemoryRef) +
  //    2. write access + 3. acceptsUploads.
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    select: {
      id: true,
      urn: true,
      organizationId: true,
      acceptsUploads: true,
      deletedAt: true,
      organization: { select: { urn: true } },
    },
  });
  if (!memory || memory.deletedAt) {
    throw new AssetUploadError('NOT_FOUND', 'memory not found');
  }

  const writeOk = await canWriteToMemory(db, caller, memoryId);
  if (!writeOk) {
    // #5849 (cor:api:140:03): a memory the caller cannot open answers exactly as a missing one, since memory URNs are
    // guessable and any difference is a cross-tenant existence oracle. Judged only after a write refusal, so a writer
    // is never refused for failing a read check; a caller who can open it keeps the ordinary denial.
    if (!(await canReadMemory(db, caller, memoryId))) {
      throw new AssetUploadError('NOT_FOUND', 'memory not found');
    }
    throw new AssetUploadError(
      'PERMISSION_DENIED',
      'caller does not have write access to target memory',
    );
  }

  if (!memory.acceptsUploads) {
    throw new AssetUploadError(
      'MEMORY_NOT_ACCEPTING_UPLOADS',
      `memory ${memoryId} does not accept uploads`,
    );
  }

  // 4. Size + MIME limits — same as v1.
  if (input.sizeBytes < 0) {
    throw new AssetUploadError('INVALID_INPUT', `sizeBytes ${input.sizeBytes} must not be negative`);
  }
  const limits = getEffectiveLimits();
  if (input.sizeBytes > limits.maxBytes) {
    throw new AssetUploadError(
      'SIZE_EXCEEDED',
      `sizeBytes ${input.sizeBytes} exceeds cap ${limits.maxBytes}`,
    );
  }
  if (!limits.allowedMimeTypes.includes(input.mimeType)) {
    throw new AssetUploadError(
      'MIME_NOT_ALLOWED',
      `mimeType "${input.mimeType}" not in the platform allowlist`,
    );
  }

  // #5017: the owner's file-bytes cap, answered before any bytes are uploaded (an early answer, not a reservation).
  await checkAssetBytesHeadroom(db, memoryId, input.sizeBytes, assetLimitCaller(caller));

  // 5. Build storage key + presign + record.
  const assetId = generateId();
  const storageKey = buildStorageKey({
    memoryUrn: memory.urn,
    assetId,
    filename: input.filename,
  });

  // Presign the STAGING key, never the final one — see buildStagingKey.
  const uploadId = generateId();
  const stagingKey = buildStagingKey({
    memoryUrn: memory.urn,
    uploadId,
    filename: input.filename,
  });
  const putUrl = await mintPutUrl({
    key: stagingKey,
    contentType: input.mimeType,
    contentLength: input.sizeBytes,
    ttlSeconds: PRESIGN_TTL_SECONDS,
  });

  const expiresAt = new Date(Date.now() + PRESIGN_TTL_SECONDS * 1000);

  recordUpload({
    uploadId,
    assetId,
    storageKey,
    stagingKey,
    filename: input.filename,
    mimeType: input.mimeType,
    expectedSizeBytes: input.sizeBytes,
    description: input.description,
    agentId: null,                   // v2 path has no agent
    memoryId: memoryId,
    appId: caller.appId ?? null,
    userId: caller.userId,
    uploadIntent: input.uploadIntent,
    uploadRequestId: input.uploadRequestId,
    expiresAt: expiresAt.getTime(),
  });

  logAssetEvent({
    operation: 'upload-requested',
    assetId,
    agentId: null,
    memoryId: memoryId,
    userId: caller.userId,
    appId: caller.appId ?? null,
    bytes: input.sizeBytes,
  });

  return {
    uploadId,
    putUrl,
    putHeaders: [
      { name: 'Content-Type', value: input.mimeType },
      { name: 'Content-Length', value: String(input.sizeBytes) },
    ],
    expiresAt,
    storageKey,
    maxSizeBytes: limits.maxBytes,
    allowedMimeType: input.mimeType,
  };
}
