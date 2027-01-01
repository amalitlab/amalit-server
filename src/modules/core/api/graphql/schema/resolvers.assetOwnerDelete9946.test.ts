import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { runAuthContext } from '../../../../auth/lib/auth/runPrincipal.js';

vi.mock('../../../integrations/objectstore/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../integrations/objectstore/index.js')>()),
  headObject: vi.fn().mockResolvedValue({ exists: true }),
}));

// #9946: on a memory with NO organization, softDeleteAsset and restoreAsset admit (a) the uploader who still has write access, or
// (b) the memory's owner (`memory.ownerUserId`, read on the row the write gate locked). Everyone else is refused as for an
// organization memory. Every row goes through the GraphQL resolver, as the portal calls it.
let owner: { id: string }, uploader: { id: string }, writer: { id: string }, stranger: { id: string };
let memoryId: string, orgMemoryId: string, orgWriter: { id: string }, orgUploader: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  owner = await db.user.create({ data: { handle: 'own9946' } });
  uploader = await db.user.create({ data: { handle: 'upl9946' } });
  writer = await db.user.create({ data: { handle: 'wri9946' } });
  stranger = await db.user.create({ data: { handle: 'str9946' } });
  const memory = await db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, userId: owner.id, class: 'personal', urn: 'own9946:notes', name: 'notes', acceptsUploads: true } });
  memoryId = memory.id;
  // A `writer` share is how a person other than the owner holds write access to a user-owned personal memory.
  for (const grantee of [uploader, writer]) {
    await db.memoryShare.create({ data: { memoryId, granteeId: grantee.id, grantorId: owner.id, role: 'writer' } });
  }
  const org = await db.organization.create({ data: { id: generateId(), name: 'org 9946', urn: 'org9946' } });
  orgUploader = await db.user.create({ data: { handle: 'ou9946' } });
  orgWriter = await db.user.create({ data: { handle: 'ow9946' } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: orgUploader.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: orgWriter.id, role: 'CONTRIBUTOR' },
  ] });
  orgMemoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'org9946:docs', name: 'docs', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
});

const ctxOf = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], apiKeyId: generateId(), workerCredential: null, ...extra });
async function asset(uploadedBy: string | null, over: { memoryId?: string; deletedAt?: Date | null; isEncrypted?: boolean } = {}) {
  const id = generateId();
  await db.asset.create({ data: { id, memoryId: over.memoryId ?? memoryId, filename: 'f.pdf', mimeType: 'application/pdf', sizeBytes: 10, storageKey: `k/${id}.pdf`, scanStatus: 'CLEAN', uploadedBy, deletedAt: over.deletedAt ?? null } });
  return id;
}
const deletedAtOf = async (id: string) => (await db.asset.findUniqueOrThrow({ where: { id } })).deletedAt;

type Op = 'softDeleteAsset' | 'restoreAsset';
describe.each<Op>(['softDeleteAsset', 'restoreAsset'])('#9946 %s on a memory with no organization', (op) => {
  const restoring = op === 'restoreAsset';
  const seed = (uploadedBy: string | null, over: { memoryId?: string } = {}) => asset(uploadedBy, { ...over, deletedAt: restoring ? new Date() : null });
  const call = (ctx: Context, assetId: string) => resolvers.Mutation[op]({}, { assetId }, ctx);
  const done = async (id: string) => (restoring ? (await deletedAtOf(id)) === null : (await deletedAtOf(id)) instanceof Date);

  it('lets the memory owner act on an asset someone else uploaded', async () => {
    const id = await seed(uploader.id);
    await call(ctxOf(owner.id), id);
    expect(await done(id)).toBe(true);
  });
  it('lets the memory owner act on a server-authored asset (no uploader)', async () => {
    const id = await seed(null);
    await call(ctxOf(owner.id), id);
    expect(await done(id)).toBe(true);
  });
  it('lets the uploader, who is not the owner and still holds write access, act', async () => {
    const id = await seed(uploader.id);
    await call(ctxOf(uploader.id), id);
    expect(await done(id)).toBe(true);
  });
  it('refuses a person with write access who is neither the uploader nor the owner', async () => {
    const id = await seed(uploader.id);
    await expect(call(ctxOf(writer.id), id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await done(id)).toBe(false);
  });
  it('refuses the uploader once the write access is gone (the write gate still runs first)', async () => {
    const id = await seed(uploader.id);
    await db.memoryShare.deleteMany({ where: { memoryId, granteeId: uploader.id } });
    await expect(call(ctxOf(uploader.id), id)).rejects.toMatchObject({ code: expect.stringMatching(/NOT_FOUND|PERMISSION_DENIED/) });
    expect(await done(id)).toBe(false);
  });
  it('answers a caller with no access the same for an existing asset and a missing one (no existence oracle)', async () => {
    const id = await seed(uploader.id);
    const asked = async (assetId: string) => call(ctxOf(stranger.id), assetId).then(() => 'served', (e: { code?: string; message: string }) => `${e.code}: ${e.message}`);
    const existing = await asked(id);
    expect(existing).toBe(await asked(generateId()));
    expect(existing).toMatch(/^NOT_FOUND/);
    expect(await done(id)).toBe(false);
  });
  it('does not widen what a worker run or an App key acting for the owner may do: it takes the owner\'s act only where the write gate admits it', async () => {
    const app = await db.app.create({ data: { id: generateId(), ownerUserId: owner.id, urn: 'own9946:app', name: 'app' } });
    const id = await seed(uploader.id);
    const asRun = { db, ...runAuthContext({ id: generateId(), appId: app.id, userId: owner.id, organizationId: null }) } as Context;
    const asKey = ctxOf(owner.id, { appId: app.id, appKeyId: generateId() });
    for (const ctx of [asRun, asKey]) {
      const { canWriteToMemory } = await import('../../../mcp/access-control.js');
      const { projectAuthContext } = await import('../../../../auth/lib/auth/principalProjection.js');
      const mayWrite = await canWriteToMemory(db, projectAuthContext(ctx), memoryId, { explicitRef: true } as never);
      const outcome = await call(ctx, id).then(() => 'served', (e: { code?: string }) => e.code);
      // Served exactly when the shared write gate admits the principal (as its person is the owner); never more.
      expect(outcome === 'served').toBe(mayWrite);
      if (!mayWrite) expect(await done(id)).toBe(false);
    }
  });
  it('a second act on the same asset is refused as before', async () => {
    const id = await seed(uploader.id);
    await call(ctxOf(owner.id), id);
    await expect(call(ctxOf(owner.id), id)).rejects.toMatchObject({ code: restoring ? 'ASSET_NOT_DELETED' : 'NOT_FOUND' });
  });
  it('leaves an organization memory as it is: a member who is neither the uploader nor an admin is refused', async () => {
    const id = await seed(orgUploader.id, { memoryId: orgMemoryId });
    await expect(call(ctxOf(orgWriter.id), id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await done(id)).toBe(false);
  });
  it('leaves an organization memory as it is: its uploader still acts', async () => {
    const id = await seed(orgUploader.id, { memoryId: orgMemoryId });
    await call(ctxOf(orgUploader.id), id);
    expect(await done(id)).toBe(true);
  });
});

describe('#9946 restoreAsset on an encrypted user-owned memory', () => {
  it('keeps its encryption answer for the owner (no session key), after the authorization', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true } });
    const id = await asset(uploader.id, { deletedAt: new Date() });
    await expect(resolvers.Mutation.restoreAsset({}, { assetId: id }, ctxOf(owner.id))).rejects.toMatchObject({ code: 'MEMORY_ENCRYPTED_NO_KEY' });
    await expect(resolvers.Mutation.restoreAsset({}, { assetId: id }, ctxOf(writer.id))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await deletedAtOf(id)).toBeInstanceOf(Date);
  });
});
