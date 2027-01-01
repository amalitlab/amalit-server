/**
 * Integration test (spec 006): beginAssetUploadV2 validates the target
 * memory, the caller's access to it and the limits, and mints a presigned
 * PUT URL. (The agent-addressed v1 begin and its tests were removed,
 * #6153.) The object-store client is mocked so the test runs without a
 * store; the client's calls against a real store (SeaweedFS, #5167) are
 * covered inside the object-store scaffold (realStore.test.ts).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { beginAssetUploadV2 } from './beginAssetUpload.js';

vi.mock('../../integrations/objectstore/index.js', () => ({
  mintPutUrl: vi.fn().mockResolvedValue('https://r2.example/presigned-put'),
  headObject: vi.fn(),
  deleteObject: vi.fn().mockResolvedValue(undefined),
  getObjectStoreBucket: vi.fn().mockReturnValue('test-bucket'),
}));

let org: { id: string; urn: string };
let user: { id: string };
let agent: { id: string; urn: string };
let app: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({
    data: { id: generateId(), name: 'asset-org', urn: 'asset-org' },
  });
  user = await db.user.create({
    data: { githubId: 9401, githubUsername: 'asset-user', roles: ['READER'] },
  });
  const sharedUrn = `${org.urn}:buno`;
  agent = await db.agent.create({
    data: {
      id: generateId(),
      organizationId: org.id,
      urn: sharedUrn,
      name: 'Buno',
      type: 'CHATBOT',
      surfaces: ['api'],
    },
  });
  app = await db.app.create({
    data: {
      id: generateId(),
      organizationId: org.id,
      urn: sharedUrn,
      name: 'Buno App',
      agentTools: ['asset:upload'], // tool enabled by default
      // 008: App→Agent direct FK; required for personal-memory app_id pivot.
      appAgents: { create: { agentId: agent.id } },
    },
  });
});

// ──────────────────────────────────────────────────────────────────────
// v2 (spec 006-asset-upload-redesign): memory-addressed begin.
// ──────────────────────────────────────────────────────────────────────

describe('beginAssetUploadV2', () => {
  // For v2 tests we want a memory the caller has write access to.
  // Personal-class with userId set hits the strict-ownership branch
  // in canWriteToMemory and accepts the JWT-style caller (no appId).
  let v2Memory: { id: string; urn: string };

  beforeEach(async () => {
    v2Memory = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:v2mem:${generateId()}`,
        name: 'v2-personal-memory',
        class: 'personal',
        visibility: null,
        userId: user.id,
        // 008: chk_memory_class_app_id requires app_id for personal-class.
        appId: app.id,
        // 023 FR-004/FR-032: chk_memory_personal_agent_id requires the
        // (App, Agent, User) scope to be complete.
        userMemoryOfAgentId: agent.id,
      },
    });
  });

  it('mints a presigned PUT URL for a valid v2 USER intent upload (input by ID)', async () => {
    const ticket = await beginAssetUploadV2(
      db,
      { workerCredential: null, userId: user.id },
      {
        memoryId: v2Memory.id,
        filename: 'recipe.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        uploadIntent: 'USER',
      },
    );
    expect(ticket.putUrl).toBe('https://r2.example/presigned-put');
    expect(ticket.uploadId).toBeTruthy();
    expect(ticket.storageKey).toMatch(/\.pdf$/);
    expect(ticket.allowedMimeType).toBe('application/pdf');
  });

  // 007-entity-id-or-urn: paired URN-input case asserts the operation
  // accepts the memory's URN identically to its ID. The storage key
  // resolves to the same memory regardless of input shape.
  it('mints a presigned PUT URL for a valid v2 USER intent upload (input by URN)', async () => {
    const ticket = await beginAssetUploadV2(
      db,
      { workerCredential: null, userId: user.id },
      {
        memoryId: v2Memory.urn,
        filename: 'recipe.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        uploadIntent: 'USER',
      },
    );
    expect(ticket.putUrl).toBe('https://r2.example/presigned-put');
    expect(ticket.uploadId).toBeTruthy();
    expect(ticket.storageKey).toMatch(/\.pdf$/);
    expect(ticket.allowedMimeType).toBe('application/pdf');
  });

  it('mints a presigned PUT URL for a valid v2 USER intent upload (input by prefixed URN)', async () => {
    const ticket = await beginAssetUploadV2(
      db,
      { workerCredential: null, userId: user.id },
      {
        memoryId: `urn:memory:${v2Memory.urn}`,
        filename: 'recipe.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 2048,
        uploadIntent: 'USER',
      },
    );
    expect(ticket.putUrl).toBe('https://r2.example/presigned-put');
    expect(ticket.uploadId).toBeTruthy();
  });

  it('rejects unknown memoryId with NOT_FOUND', async () => {
    // 32-char hex — ID-shape, bypasses the spec-022 qualification check
    // and goes to DB lookup, which misses → NOT_FOUND.
    await expect(
      beginAssetUploadV2(
        db,
        { workerCredential: null, userId: user.id },
        {
          memoryId: '0123456789abcdef0123456789abcdef',
          filename: 'x.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          uploadIntent: 'USER',
        },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects MEMORY_NOT_ACCEPTING_UPLOADS when memory has acceptsUploads=false', async () => {
    await db.memory.update({
      where: { id: v2Memory.id },
      data: { acceptsUploads: false },
    });
    await expect(
      beginAssetUploadV2(
        db,
        { workerCredential: null, userId: user.id },
        {
          memoryId: v2Memory.id,
          filename: 'x.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          uploadIntent: 'USER',
        },
      ),
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_ACCEPTING_UPLOADS' });
  });

  // #5849 (cor:api:140:03): a caller who cannot open the memory is answered as for a missing one; the reader who can open
  // it but not write keeps PERMISSION_DENIED (assetMemoryOracle5849.test.ts).
  it('rejects NOT_FOUND when caller is not the personal-memory owner (#5849: unreadable answers as missing)', async () => {
    const otherUser = await db.user.create({
      data: { githubId: 9402, githubUsername: 'asset-other', roles: ['READER'] },
    });
    await expect(
      beginAssetUploadV2(
        db,
        { workerCredential: null, userId: otherUser.id },
        {
          memoryId: v2Memory.id,
          filename: 'x.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          uploadIntent: 'USER',
        },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'memory not found' });
  });

  it('rejects oversized files with SIZE_EXCEEDED', async () => {
    await expect(
      beginAssetUploadV2(
        db,
        { workerCredential: null, userId: user.id },
        {
          memoryId: v2Memory.id,
          filename: 'huge.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 5_000_000_000,
          uploadIntent: 'USER',
        },
      ),
    ).rejects.toMatchObject({ code: 'SIZE_EXCEEDED' });
  });

  it('rejects disallowed MIME types with MIME_NOT_ALLOWED', async () => {
    await expect(
      beginAssetUploadV2(
        db,
        { workerCredential: null, userId: user.id },
        {
          memoryId: v2Memory.id,
          filename: 'malware.exe',
          mimeType: 'application/x-msdownload',
          sizeBytes: 1024,
          uploadIntent: 'USER',
        },
      ),
    ).rejects.toMatchObject({ code: 'MIME_NOT_ALLOWED' });
  });

  it('AGENT_REQUEST without uploadRequestId is INVALID_INPUT', async () => {
    await expect(
      beginAssetUploadV2(
        db,
        { workerCredential: null, userId: user.id },
        {
          memoryId: v2Memory.id,
          filename: 'x.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          uploadIntent: 'AGENT_REQUEST',
        },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
