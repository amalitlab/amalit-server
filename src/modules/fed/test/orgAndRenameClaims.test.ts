/**
 * amalit-server#8926 (S4) — an organization is claimed by its URN slug, and an organization rename and a handle rename are claims of
 * the new name with the old name's receipt. Lives in `fed` (the highest module the tests need): the resolvers of `auth` run with the
 * registry's fake.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { reportClaim } from '../../auth/lib/registry/claimedRoot.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { saveDirectory } from '../lib/registryState.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let user: { id: string };

const ctxOf = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;
const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const nameCalls = () => fake.calls().filter((c) => c.path.startsWith('/v1/names/')).map((c) => c.path.replace('/v1/names/', ''));

// #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
afterAll(async () => { await cleanDb(db); });
beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  await fake.addServer({ id: 'us', url: 'https://us.example.test' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
  user = await db.user.create({ data: { id: generateId(), githubId: 89260, githubUsername: 'gus8926' } });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

async function createOrg(slug: string, name = 'Display Name') {
  return M.createOrganization({}, { name, urn: slug }, ctxOf(user.id));
}

describe('createOrganization', () => {
  it('claims the URN slug, never the display name; the receipt is stored and no user identity is touched', async () => {
    const org = await createOrg('acme8926', 'Totally Different Name');
    expect(fake.nameState('acme8926')).toBe('active');
    expect(fake.nameState('totally different name')).toBe('free');
    expect(nameCalls()).toEqual(['reserve', 'confirm', 'commit']);
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(await db.registryReceipt.count({ where: { principalId: row.principalId! } })).toBe(1);
    expect(await db.registryClaim.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identityId).toBeNull();
  });

  it('a slug the registry holds is refused as taken and no organization row exists', async () => {
    fake.reserveWord('taken8926');
    await expect(createOrg('taken8926')).rejects.toThrow();
    expect(await db.organization.count()).toBe(0);
    expect(await db.principal.count({ where: { name: 'taken8926' } })).toBe(0);
  });

  it('with the registry down the organization is not created', async () => {
    fake.setDown(true);
    await expect(createOrg('down8926')).rejects.toBeInstanceOf(RegistryUnavailable);
    expect(await db.organization.count()).toBe(0);
  });
});

describe('updateOrganization', () => {
  it('a display-name change makes no registry call', async () => {
    const org = await createOrg('keep8926');
    const before = fake.calls().length;
    await M.updateOrganization({}, { ref: org.id, name: 'New Display' }, ctxOf(user.id));
    expect(fake.calls().length).toBe(before);
  });

  it('a slug rename claims the new slug with the old receipt: old retired, new receipt stored, old receipt gone, principal released as a rename', async () => {
    const org = await createOrg('old8926');
    const oldRow = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    const oldReceipt = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: oldRow.principalId! } });
    await M.updateOrganization({}, { ref: org.id, urn: 'new8926' }, ctxOf(user.id));
    expect(fake.nameState('old8926')).toBe('retired');
    expect(fake.nameState('new8926')).toBe('active');
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect(row.urn).toBe('new8926');
    const fresh = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: row.principalId! } });
    expect(fresh.receipt).not.toBe(oldReceipt.receipt);
    expect(await db.registryReceipt.count({ where: { principalId: oldRow.principalId! } })).toBe(0);
    const old = await db.principal.findUniqueOrThrow({ where: { id: oldRow.principalId! } });
    expect(old.status).toBe('released');
    expect(old.releaseReason).toBe('rename');
    expect(await db.registryClaim.count()).toBe(0);
    // the alias of the old slug is recorded as before
    expect(await db.urnAlias.count({ where: { entityType: 'ORGANIZATION', entityId: org.id } })).toBeGreaterThan(0);
  });

  it('with the registry down the rename fails and nothing changed', async () => {
    const org = await createOrg('stay8926');
    fake.setDown(true);
    await expect(M.updateOrganization({}, { ref: org.id, urn: 'gone8926' }, ctxOf(user.id))).rejects.toBeInstanceOf(RegistryUnavailable);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('stay8926');
    expect(await db.principal.count({ where: { name: 'gone8926' } })).toBe(0);
  });

  it('a taken new slug is refused and nothing changed', async () => {
    const org = await createOrg('mine8926');
    fake.reserveWord('theirs8926');
    await expect(M.updateOrganization({}, { ref: org.id, urn: 'theirs8926' }, ctxOf(user.id))).rejects.toThrow();
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('mine8926');
    expect(fake.nameState('mine8926')).toBe('active');
  });

  it('a local failure (the alias hook fails the row update before the confirm) releases the reservation and leaves the old name active', async () => {
    const org = await createOrg('fail8926');
    // The alias hook runs inside the transaction before the confirm; a second organization holding the new slug fails the row update.
    await db.organization.create({ data: { name: 'x', urn: 'blocked8926' } });
    await expect(M.updateOrganization({}, { ref: org.id, urn: 'blocked8926' }, ctxOf(user.id))).rejects.toThrow();
    expect(fake.nameState('fail8926')).toBe('active');
    expect(fake.nameState('blocked8926')).not.toBe('active');
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('fail8926');
  });

  it('a commit answer that was lost leaves the claim row; reporting again stores the same receipt and removes it', async () => {
    const org = await createOrg('lost8926');
    fake.failNext('/v1/names/commit', 'drop-answer');
    await M.updateOrganization({}, { ref: org.id, urn: 'lost8926b' }, ctxOf(user.id));
    const [open] = await db.registryClaim.findMany();
    expect(open).toBeTruthy();
    expect(open!.previousPrincipalId).toBeTruthy();
    // the old receipt and the old principal stay until the new receipt is stored
    expect(await db.registryReceipt.count({ where: { principalId: open!.previousPrincipalId! } })).toBe(1);
    await reportClaim(db, { name: 'lost8926b', reservation: { name: 'lost8926b', token: open!.reservation } });
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.registryReceipt.count({ where: { principalId: open!.principalId! } })).toBe(1);
    expect(await db.registryReceipt.count({ where: { principalId: open!.previousPrincipalId! } })).toBe(0);
  });

  it('a failed report keeps the old receipt and previousPrincipalId', async () => {
    const org = await createOrg('rep8926');
    fake.failNext('/v1/names/commit', 'network');
    await M.updateOrganization({}, { ref: org.id, urn: 'rep8926b' }, ctxOf(user.id));
    const [open] = await db.registryClaim.findMany();
    expect(open!.previousPrincipalId).toBeTruthy();
    expect(await db.registryReceipt.count({ where: { principalId: open!.previousPrincipalId! } })).toBe(1);
  });

  it('two concurrent renames of one organization: one wins, the other fails and the loser reservation is released', async () => {
    const org = await createOrg('race8926');
    const results = await Promise.allSettled([
      M.updateOrganization({}, { ref: org.id, urn: 'racea8926' }, ctxOf(user.id)),
      M.updateOrganization({}, { ref: org.id, urn: 'raceb8926' }, ctxOf(user.id)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const urn = (await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn;
    expect(['racea8926', 'raceb8926']).toContain(urn);
    const other = urn === 'racea8926' ? 'raceb8926' : 'racea8926';
    expect(fake.nameState(urn)).toBe('active');
    expect(fake.nameState(other)).not.toBe('active');
  });
});

describe('updateMyProfile: a handle rename', () => {

  it('keeps the identity id, stores a new receipt, retires the old handle and releases the old principal as a rename', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'ren8926@example.test');
    const before = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await M.updateMyProfile({}, { handle: 'renamed8926' }, ctxOf(u.id));
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe('renamed8926');
    expect(after.identityId).toBe(before.identityId);
    expect(fake.nameState(before.handle!)).toBe('retired');
    expect(fake.nameState('renamed8926')).toBe('active');
    expect(await db.registryReceipt.count({ where: { principalId: after.principalId! } })).toBe(1);
    expect(await db.registryReceipt.count({ where: { principalId: before.principalId! } })).toBe(0);
    const old = await db.principal.findUniqueOrThrow({ where: { id: before.principalId! } });
    expect(old.status).toBe('released');
    expect(old.releaseReason).toBe('rename');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('with the registry down it fails and nothing changed', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'dn8926@example.test');
    const before = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    fake.setDown(true);
    await expect(M.updateMyProfile({}, { handle: 'dnnew8926' }, ctxOf(u.id))).rejects.toBeInstanceOf(RegistryUnavailable);
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(before.handle);
    expect(after.principalId).toBe(before.principalId);
  });

  it('on a server that is not the holder it is refused before any registry call, naming the holder with its address and state', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'nh8926@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await db.registryReceipt.update({ where: { principalId: row.principalId! }, data: { holderServer: 'us' } });
    await saveDirectory(db, JSON.parse(JSON.stringify(fake.directory())), null);
    const before = fake.calls().length;
    const err = await M.updateMyProfile({}, { handle: 'nhnew8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions).toMatchObject({ code: 'RENAME_ON_HOME_SERVER', homeServer: 'us', homeServerUrl: 'https://us.example.test', homeServerState: 'joined' });
    expect(fake.calls().length).toBe(before);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe(row.handle);
    // User.renameServer shows the holder to the person themselves and to nobody else
    const User = (resolvers as any).User;
    expect(await User.renameServer({ id: u.id, principalId: row.principalId }, {}, ctxOf(u.id))).toEqual({ id: 'us', url: 'https://us.example.test', state: 'joined' });
    expect(await User.renameServer({ id: u.id, principalId: row.principalId }, {}, ctxOf(user.id))).toBeNull();
    // nor while an admin acts as the person: ctx.userId is then the person's id
    expect(await User.renameServer({ id: u.id, principalId: row.principalId }, {}, { ...ctxOf(u.id), impersonation: { orgId: 'o', adminUserId: 'a' } } as never)).toBeNull();
  });

  it('a name whose claim is open is refused REGISTRY_CLAIM_OPEN before any registry call', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'op8926@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await db.registryClaim.create({ data: { reservation: 'rsv_open8926', name: row.handle!, kind: 'user', principalId: row.principalId! } });
    const before = fake.calls().length;
    const err = await M.updateMyProfile({}, { handle: 'opnew8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions.code).toBe('REGISTRY_CLAIM_OPEN');
    expect(fake.calls().length).toBe(before);
  });

  it('a failure AFTER the confirm (the registry answers another identity than the one stored) undoes the rename: reservation released, old name active, nothing changed', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'im8926@example.test');
    const before = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await db.user.update({ where: { id: u.id }, data: { identityId: 'a'.repeat(32) } });
    const err = await M.updateMyProfile({}, { handle: 'imnew8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions.code).toBe('REGISTRY_IDENTITY_MISMATCH');
    expect(nameCalls()).toContain('confirm'); // the registry call happened: this is a failure after it
    expect(fake.nameState(before.handle!)).toBe('active');
    expect(fake.nameState('imnew8926')).not.toBe('active');
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(before.handle);
    expect(after.principalId).toBe(before.principalId);
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('an account with no stored receipt cannot be renamed: REGISTRY_CLAIM_OPEN, no registry call', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'nr8926@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await db.registryReceipt.delete({ where: { principalId: row.principalId! } });
    const before = fake.calls().length;
    const err = await M.updateMyProfile({}, { handle: 'nrnew8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions.code).toBe('REGISTRY_CLAIM_OPEN');
    expect(fake.calls().length).toBe(before);
  });

  it('a revoked holder is shown as revoked, with its own refusal text', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'rv8926@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await db.registryReceipt.update({ where: { principalId: row.principalId! }, data: { holderServer: 'us' } });
    fake.setServerState('us', 'revoked');
    await saveDirectory(db, JSON.parse(JSON.stringify(fake.directory())), null);
    const err = await M.updateMyProfile({}, { handle: 'rvnew8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions).toMatchObject({ code: 'RENAME_ON_HOME_SERVER', homeServer: 'us', homeServerState: 'revoked' });
    expect(err.message).toMatch(/no longer in the registry/);
  });

  it('a local failure before the confirm (the cascade fails) releases the reservation and leaves the old name active', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'lf8926@example.test');
    const before = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    // The URN cascade fails the transaction after the principal is minted and before the confirm.
    const hooks = await import('../../auth/lib/hooks/ownerRoot.js');
    const spy = vi.spyOn(hooks, 'runOwnerRootRenamed').mockRejectedValueOnce(new Error('cascade failed'));
    await expect(M.updateMyProfile({}, { handle: 'lfnew8926' }, ctxOf(u.id))).rejects.toThrow();
    spy.mockRestore();
    expect(fake.nameState(before.handle!)).toBe('active');
    expect(fake.nameState('lfnew8926')).not.toBe('active');
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe(before.handle);
  });
});

describe('the registry refusing the previous receipt of a rename', () => {
  it('a stale receipt (the old name is no longer active) is REGISTRY_RECEIPT_REFUSED and nothing changed', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'st8926@example.test');
    const first = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    const oldReceipt = await db.registryReceipt.findUniqueOrThrow({ where: { principalId: first.principalId! } });
    await M.updateMyProfile({}, { handle: 'stnew8926' }, ctxOf(u.id));
    const now = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    // Put the first receipt back under the current principal: the registry retired its name in the first rename.
    await db.registryReceipt.update({ where: { principalId: now.principalId! }, data: { receipt: oldReceipt.receipt } });
    const err = await M.updateMyProfile({}, { handle: 'stnext8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions.code).toBe('REGISTRY_RECEIPT_REFUSED');
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('stnew8926');
    expect(fake.nameState('stnext8926')).not.toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('a receipt that is not one is REGISTRY_RECEIPT_REFUSED too', async () => {
    const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
    const u = await provisionEmailUser(db, 'iv8926@example.test');
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    await db.registryReceipt.update({ where: { principalId: row.principalId! }, data: { receipt: 'not-a-receipt' } });
    const err = await M.updateMyProfile({}, { handle: 'ivnew8926' }, ctxOf(u.id)).catch((e: unknown) => e) as any;
    expect(err.extensions.code).toBe('REGISTRY_RECEIPT_REFUSED');
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe(row.handle);
  });
});

describe('Organization.renameServer', () => {
  it('is null on the holder and for a stranger; the holder with its address and state for an admin when another server holds the receipt', async () => {
    const org = await createOrg('rs8926');
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    const O = (resolvers as any).Organization;
    const own = { id: org.id, principalId: row.principalId };
    expect(await O.renameServer(own, {}, ctxOf(user.id))).toBeNull(); // this server is the holder
    await db.registryReceipt.update({ where: { principalId: row.principalId! }, data: { holderServer: 'us' } });
    await saveDirectory(db, JSON.parse(JSON.stringify(fake.directory())), null);
    expect(await O.renameServer(own, {}, ctxOf(user.id))).toEqual({ id: 'us', url: 'https://us.example.test', state: 'joined' });
    const stranger = await db.user.create({ data: { id: generateId(), githubId: 89261, githubUsername: 'stranger8926' } });
    // Only the gate's refusal is "not for you": a database error is not swallowed (widening the catch back would hide it).
    const broken = { ...ctxOf(stranger.id), db: new Proxy({}, { get: () => { throw new Error('db down'); } }) } as never;
    await expect(O.renameServer(own, {}, broken)).rejects.toThrow('db down');
    expect(await O.renameServer(own, {}, ctxOf(stranger.id))).toBeNull();
    const err = await M.updateOrganization({}, { ref: org.id, urn: 'rsnew8926' }, ctxOf(user.id)).catch((e: unknown) => e) as any;
    expect(err.extensions).toMatchObject({ code: 'RENAME_ON_HOME_SERVER', homeServer: 'us' });
  });
});
