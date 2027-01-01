import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { assetMutations } from './resolvers.mutation.asset.js';
import type { Context } from './resolvers.helpers.js';
import { headObject } from '../../../integrations/objectstore/index.js';
import { reloadOwnerDefaultLimitsForTests } from '../../../../auth/lib/ownerLimits/defaults.js';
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
async function asset(uploadedBy: string | null, over: { memoryId?: string; deletedAt?: Date | null; isEncrypted?: boolean; sizeBytes?: number; scanStatus?: 'CLEAN' | 'BLOCKED' } = {}) {
  const id = generateId();
  await db.asset.create({ data: { id, memoryId: over.memoryId ?? memoryId, filename: 'f.pdf', mimeType: 'application/pdf', sizeBytes: over.sizeBytes ?? 10, storageKey: over.isEncrypted ? `enc:v1:${id}` : `k/${id}.pdf`, scanStatus: over.scanStatus ?? 'CLEAN', uploadedBy, deletedAt: over.deletedAt ?? null } });
  return id;
}
const deletedAtOf = async (id: string) => (await db.asset.findUniqueOrThrow({ where: { id } })).deletedAt;

type Op = 'softDeleteAsset' | 'restoreAsset';
describe.each<Op>(['softDeleteAsset', 'restoreAsset'])('#9946 %s on a memory with no organization', (op) => {
  const restoring = op === 'restoreAsset';
  const seed = (uploadedBy: string | null, over: { memoryId?: string } = {}) => asset(uploadedBy, { ...over, deletedAt: restoring ? new Date() : null });
  const call = (ctx: Context, assetId: string) => assetMutations[op]({}, { assetId }, ctx);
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
  it('tells a caller with no access nothing about the asset\'s state either (a live asset on restore, a deleted one on delete)', async () => {
    const otherState = await asset(uploader.id, { deletedAt: restoring ? null : new Date() });
    const asked = async (assetId: string) => call(ctxOf(stranger.id), assetId).then(() => 'served', (e: { code?: string; message: string }) => `${e.code}: ${e.message}`);
    expect(await asked(otherState)).toBe(await asked(generateId()));
  });
  it('judges the owner by ownerUserId, not userId: the owner of a plain user-owned knowledge memory (userId NULL) acts', async () => {
    const plain = (await db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, class: 'knowledge', urn: 'own9946:plain', name: 'plain', acceptsUploads: true } })).id;
    expect((await db.memory.findUniqueOrThrow({ where: { id: plain } })).userId).toBeNull();
    const id = await seed(uploader.id, { memoryId: plain });
    await call(ctxOf(owner.id), id);
    expect(await done(id)).toBe(true);
  });
  it('lets the owner of a private user-owned memory act (Xabat\'s ruling on #9946: ownerUserId, whatever the class)', async () => {
    const priv = (await db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, userId: owner.id, class: 'private', urn: 'own9946:priv', name: 'priv', acceptsUploads: true } })).id;
    const id = await seed(null, { memoryId: priv });
    await call(ctxOf(owner.id), id);
    expect(await done(id)).toBe(true);
  });
  // #9946 condition 3: `caller.userId` is the person a principal acts for (a run's user, an App key's user). Such a principal gets the
  // owner's act exactly where the shared write gate already admits it as that person, and nothing more.
  describe('principals acting for a person', () => {
    let appId: string;
    beforeEach(async () => { appId = (await db.app.create({ data: { id: generateId(), ownerUserId: owner.id, urn: 'own9946:app', name: 'app' } })).id; });
    const asRun = (userId: string) => ({ db, ...runAuthContext({ id: generateId(), appId, userId, organizationId: null }) }) as Context;
    const asKey = (userId: string) => ctxOf(userId, { appId, appKeyId: generateId() });
    it.each([['a worker run', asRun], ['an App key', asKey]] as const)('%s acting for the owner acts as the owner does (the gate admits it as that person)', async (_n, principal) => {
      const id = await seed(uploader.id);
      await call(principal(owner.id), id);
      expect(await done(id)).toBe(true);
    });
    it.each([['a worker run', asRun], ['an App key', asKey]] as const)('%s acting for a writer who is neither uploader nor owner is refused', async (_n, principal) => {
      const id = await seed(uploader.id);
      await expect(call(principal(writer.id), id)).rejects.toMatchObject({ code: expect.stringMatching(/^(PERMISSION_DENIED|NOT_FOUND)$/) });
      expect(await done(id)).toBe(false);
    });
    it.each([['a worker run', asRun], ['an App key', asKey]] as const)('%s acting for a stranger is refused', async (_n, principal) => {
      const id = await seed(uploader.id);
      await expect(call(principal(stranger.id), id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await done(id)).toBe(false);
    });
    it('an impersonation of the owner gains nothing: the write gate refuses it, so the owner test is never reached', async () => {
      const id = await seed(uploader.id);
      const impersonated = ctxOf(owner.id, { impersonation: { sessionId: generateId(), actorUserId: stranger.id, orgId: generateId(), expiresAt: new Date(Date.now() + 60_000) } as never });
      await expect(call(impersonated, id)).rejects.toMatchObject({ code: expect.stringMatching(/^(PERMISSION_DENIED|NOT_FOUND)$/) });
      expect(await done(id)).toBe(false);
    });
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
    const id = await asset(uploader.id, { deletedAt: new Date(), isEncrypted: true });
    await expect(assetMutations.restoreAsset({}, { assetId: id }, ctxOf(owner.id))).rejects.toMatchObject({ code: 'MEMORY_ENCRYPTED_NO_KEY' });
    await expect(assetMutations.restoreAsset({}, { assetId: id }, ctxOf(writer.id))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await deletedAtOf(id)).toBeInstanceOf(Date);
  });
});

describe('#9946 restoreAsset: the owner is judged again in the final transaction', () => {
  it('refuses a caller who was the owner at the start when the memory\'s owner changes during the byte check', async () => {
    const id = await asset(uploader.id, { deletedAt: new Date() });
    vi.mocked(headObject).mockImplementationOnce(async () => {
      // The owner changes while the R2 HEAD runs; the caller keeps write access through `userId`, so only the owner test can refuse.
      await db.memory.update({ where: { id: memoryId }, data: { ownerUserId: stranger.id } });
      return { exists: true } as never;
    });
    await expect(assetMutations.restoreAsset({}, { assetId: id }, ctxOf(owner.id))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await deletedAtOf(id)).toBeInstanceOf(Date);
  });
});

// Diego's BLIND P2 on #9967: restore's file-bytes cap (#5017, judged against the counts-for owner, #5506) is newly reachable for a
// user-owned memory. The cap is pinned here at the door the portal calls, for the owner and for the uploader.
describe('#9946 restoreAsset on a user-owned memory: the owner\'s assetBytes cap', () => {
  const KB = 1024;
  const CAP = 1_048_576;
  afterEach(() => { reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: '' }); });
  const restore = (userId: string, id: string) => assetMutations.restoreAsset({}, { assetId: id }, ctxOf(userId));

  it('refuses a restore that takes the memory owner over the cap, changes nothing, and admits it with headroom', async () => {
    reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: JSON.stringify({ user: { assetBytes: CAP } }) });
    vi.mocked(headObject).mockResolvedValue({ exists: true, contentLength: 600 * KB, contentType: 'application/pdf' } as never);
    const live = await asset(owner.id, { sizeBytes: 600 * KB });
    const gone = await asset(uploader.id, { sizeBytes: 600 * KB, deletedAt: new Date() });
    await expect(restore(owner.id, gone)).rejects.toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes' } });
    await expect(restore(uploader.id, gone)).rejects.toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes' } });
    expect(await deletedAtOf(gone)).toBeInstanceOf(Date);
    await db.asset.update({ where: { id: live }, data: { deletedAt: new Date() } });
    await restore(uploader.id, gone);
    expect(await deletedAtOf(gone)).toBeNull();
  });

  it('does not count a BLOCKED file: its restore is admitted at the cap', async () => {
    reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: JSON.stringify({ user: { assetBytes: CAP } }) });
    vi.mocked(headObject).mockResolvedValue({ exists: true, contentLength: 900 * KB, contentType: 'application/pdf' } as never);
    await asset(owner.id, { sizeBytes: 600 * KB });
    const blocked = await asset(uploader.id, { sizeBytes: 900 * KB, scanStatus: 'BLOCKED', deletedAt: new Date() });
    await restore(owner.id, blocked);
    expect(await deletedAtOf(blocked)).toBeNull();
  });
});
