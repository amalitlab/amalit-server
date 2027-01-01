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

afterEach(() => { vi.restoreAllMocks(); vi.mocked(headObject).mockReset().mockResolvedValue({ exists: true } as never); });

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

// The asset audit events a spy on console.log saw (`logAssetEvent` prints one JSON line each).
const events = (spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> => spy.mock.calls
  .map(([line]) => { try { return JSON.parse(String(line)) as Record<string, unknown>; } catch { return null; } })
  .filter((e): e is Record<string, unknown> => e?.eventType === 'asset');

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
    await expect(call(ctxOf(uploader.id), id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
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
  it('lets the owner of a private user-owned memory act (#9946: ownerUserId, whatever the class)', async () => {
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
      await expect(call(principal(writer.id), id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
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
      await expect(call(impersonated, id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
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

// #9967 review: restore's file-bytes cap (#5017, judged against the counts-for owner, #5506) is newly reachable for a
// user-owned memory. The cap is pinned here at the door the portal calls, for the owner and for the uploader.
describe('#9946 restoreAsset on a user-owned memory: the owner\'s assetBytes cap', () => {
  const KB = 1024;
  const CAP = 1_048_576;
  afterEach(() => { reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: '' }); });
  const restore = (userId: string, id: string) => assetMutations.restoreAsset({}, { assetId: id }, ctxOf(userId));

  const overCap = async () => {
    reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: JSON.stringify({ user: { assetBytes: CAP } }) });
    vi.mocked(headObject).mockResolvedValue({ exists: true, contentLength: 600 * KB, contentType: 'application/pdf' } as never);
    const live = await asset(owner.id, { sizeBytes: 600 * KB });
    const gone = await asset(uploader.id, { sizeBytes: 600 * KB, deletedAt: new Date() });
    return { live, gone };
  };
  const limitReached = { extensions: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes' } };

  it('refuses the memory owner a restore that takes them over the cap, and changes nothing', async () => {
    const { live, gone } = await overCap();
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(restore(owner.id, gone)).rejects.toMatchObject(limitReached);
    expect(await deletedAtOf(gone)).toBeInstanceOf(Date);
    expect(await deletedAtOf(live)).toBeNull();
    expect(events(logged).filter((e) => e.operation === 'restored')).toEqual([]);
  });
  it('refuses the uploader the same restore over the cap', async () => {
    const { gone } = await overCap();
    await expect(restore(uploader.id, gone)).rejects.toMatchObject(limitReached);
    expect(await deletedAtOf(gone)).toBeInstanceOf(Date);
  });
  it('admits the restore once the live file is gone and the bytes fit, and logs the restored event (the control for the refusal above)', async () => {
    const { live, gone } = await overCap();
    await db.asset.update({ where: { id: live }, data: { deletedAt: new Date() } });
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await restore(uploader.id, gone);
    expect(await deletedAtOf(gone)).toBeNull();
    expect(events(logged).filter((e) => e.operation === 'restored')).toMatchObject([{ assetId: gone, memoryId, userId: uploader.id }]);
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

// #10056: the audit event and the side effects of a soft-delete on a user-owned memory. The organization path goes on to the same
// `logAssetEvent`; the user-owned branch returns its own update, so the event and the untouched rows are pinned here.
describe('#9946 softDeleteAsset on a user-owned memory: the audit event and nothing else changes', () => {
  it('logs one soft-deleted event naming the asset, the memory and the caller, and changes only deleted_at', async () => {
    const id = await asset(uploader.id);
    const other = await asset(uploader.id);
    const [before, otherBefore, memoryBefore] = await Promise.all([db.asset.findUniqueOrThrow({ where: { id } }), db.asset.findUniqueOrThrow({ where: { id: other } }), db.memory.findUniqueOrThrow({ where: { id: memoryId } })]);
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await assetMutations.softDeleteAsset({}, { assetId: id }, ctxOf(owner.id));
    const seen = events(logged);
    expect(seen).toMatchObject([{ operation: 'soft-deleted', assetId: id, memoryId, userId: owner.id, appId: null }]);
    const after = await db.asset.findUniqueOrThrow({ where: { id } });
    expect(after.deletedAt).toBeInstanceOf(Date);
    expect({ ...after, deletedAt: null, updatedAt: null }).toEqual({ ...before, deletedAt: null, updatedAt: null });
    expect(await db.asset.findUniqueOrThrow({ where: { id: other } })).toEqual(otherBefore);
    expect(await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).toEqual(memoryBefore);
  });
  it('logs nothing for a refused caller', async () => {
    const id = await asset(uploader.id);
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(assetMutations.softDeleteAsset({}, { assetId: id }, ctxOf(writer.id))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const seen = events(logged);
    expect(seen).toEqual([]);
  });
});

// #10056: the memory changes between the pre-read and the locked read. The pre-read is the first `asset.findUnique` of the call.
describe('#9946 the memory changes under a soft-delete or restore', () => {
  const afterPreRead = (change: () => Promise<unknown>) => {
    const real = db.asset.findUnique.bind(db.asset);
    const state = { changed: false };
    vi.spyOn(db.asset, 'findUnique').mockImplementationOnce((async (args: never) => { const row = await real(args); await change(); state.changed = true; return row; }) as never);
    return state;
  };

  it('refuses a soft-delete by the owner the memory had at the pre-read once its owner changes', async () => {
    const id = await asset(uploader.id);
    const race = afterPreRead(() => db.memory.update({ where: { id: memoryId }, data: { ownerUserId: stranger.id } }));
    await expect(assetMutations.softDeleteAsset({}, { assetId: id }, ctxOf(owner.id))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(race.changed).toBe(true);
    expect(await deletedAtOf(id)).toBeNull();
  });
  it.each(['softDeleteAsset', 'restoreAsset'] as const)('%s: a memory that gains an organization after the pre-read is judged by the organization rule, not the owner\'s', async (op) => {
    const plain = (await db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, class: 'knowledge', urn: 'own9946:flip', name: 'flip', acceptsUploads: true } })).id;
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'org9946' } });
    const id = await asset(uploader.id, { memoryId: plain, deletedAt: op === 'restoreAsset' ? new Date() : null });
    const race = afterPreRead(() => db.memory.update({ where: { id: plain }, data: { organizationId: org.id, ownerUserId: null, visibility: 'ORGANIZATION' } }));
    // The former owner is no organization member: the shared gate refuses, and a stranger gets the missing-asset answer.
    await expect(assetMutations[op]({}, { assetId: id }, ctxOf(owner.id))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(race.changed).toBe(true);
    if (op === 'softDeleteAsset') expect(await deletedAtOf(id)).toBeNull();
    else expect(await deletedAtOf(id)).toBeInstanceOf(Date);
  });
});
