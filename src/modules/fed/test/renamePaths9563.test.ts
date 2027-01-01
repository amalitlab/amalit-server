/**
 * amalit-server#9563 (PR 1, follow-up of #9451 / S4): the rename paths S4's seats found untested. Tests only; no behaviour changes.
 *
 * Every pin names the branch it holds. A pin is only worth having if it fails when its branch is gone, so each `it` says which line
 * of `confirmRootInTx`, `withClaimedRoot`, the two rename doors or `rootHolderServer` it stands on, and the PR lists the mutant run
 * against it. Lives in `fed` beside `orgAndRenameClaims.test.ts` (the highest module the tests need).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRegistry } from '@amalit/registry-client/fake';
import type { RegistryClient } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { authNeeds } from '../../auth/needs.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { RegistryReceiptRefused, RenameNotOnHolder, RenameRaced } from '../../auth/lib/registry/renameRefusals.js';
import { ReservationExpired } from '../../auth/lib/registry/reservationExpired.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { saveDirectory } from '../lib/registryState.js';
import { storeReceipt } from '../lib/receiptStore.js';
import { fillFedSlots } from '../fill.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let us: RegistryClient;
let user: { id: string };

const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const ctxOf = (userId: string, over: Record<string, unknown> = {}): Context => ({ workerCredential: null, db, userId, roles: ['READER'], ...over }) as Context;
const rejection = async (p: Promise<unknown>): Promise<any> => p.then(() => { throw new Error('expected a rejection'); }, (e: unknown) => e);
const count = (path: string) => fake.calls().filter((c) => c.path === `/v1/names/${path}`).length;

/** A db whose `nth` (default first) `$transaction` runs `inject` first: a second writer that gets in between a rename's read and its lock. */
function dbWithWriterBeforeLock(inject: () => Promise<unknown>, nth = 1): typeof db {
  let calls = 0;
  let injected = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === '$transaction') {
        return async (...args: unknown[]) => {
          if (++calls === nth && !injected) { injected = true; await inject(); }
          return (target.$transaction as (...a: unknown[]) => unknown)(...args);
        };
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
/** A db that fails on any use: a door that answers without reading is the only one that passes. */
const noDb = () => new Proxy({}, { get: () => { throw new Error('db used'); } }) as never;

async function provisionUser(tag: string) {
  const { provisionEmailUser } = await import('../../auth/auth/userProvision.js');
  const u = await provisionEmailUser(db, `${tag}@example.test`);
  return { id: u.id, row: await db.user.findUniqueOrThrow({ where: { id: u.id } }) };
}
async function createOrg(slug: string) {
  return M.createOrganization({}, { name: 'Display Name', urn: slug }, ctxOf(user.id));
}
/** The `kid` of the key that signed a receipt (the first segment of the JWT). */
const kidOf = (receipt: string): string => (JSON.parse(Buffer.from(receipt.split('.')[0]!, 'base64url').toString('utf8')) as { kid: string }).kid;

async function enterRegistryMode(): Promise<void> {
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  us = (await fake.addServer({ id: 'us', url: 'https://us.example.test' })).client;
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
  expect(authNeeds.use('registryMode')()).toBe('registry');
}
function enterIsland(): void {
  for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, undefined);
  setRegistryClientForTests(null);
  fillFedSlots();
  expect(authNeeds.use('registryMode')()).toBe('island');
}

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({ data: { id: generateId(), githubId: 95630, githubUsername: 'gus9563' } });
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setRegistryClientForTests(null);
  fillFedSlots();
});

describe('#9563 the registry refuses the confirm of a rename (confirmRootInTx maps the code)', () => {
  beforeEach(enterRegistryMode);

  it('NOT_HOLDER at the confirm is RenameNotOnHolder (RENAME_ON_HOME_SERVER): the stored receipt says this server, the registry says another', async () => {
    const u = await provisionUser('nh9563');
    // A receipt the registry signed for server `us`, stored as this server's: the pre-check passes, the registry's confirm does not.
    const { reservation } = await us.reserve('theirs9563');
    await us.confirm({ reservation, kind: 'user' });
    const { receipt } = await us.commit(reservation);
    await db.registryReceipt.update({ where: { principalId: u.row.principalId! }, data: { receipt } });
    const confirms = count('confirm');
    const err = await rejection(M.updateMyProfile({}, { handle: 'nhnew9563' }, ctxOf(u.id)));
    expect(err).toBeInstanceOf(RenameNotOnHolder);
    expect(err.extensions.code).toBe('RENAME_ON_HOME_SERVER');
    expect(count('confirm')).toBe(confirms + 1); // the refusal came from the registry's confirm, not from the pre-check
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(u.row.handle);
    expect(after.principalId).toBe(u.row.principalId);
    expect(fake.nameState('nhnew9563')).not.toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('REISSUE_OPEN at the confirm is RegistryUnavailable: the key that signed the receipt is waiting for its reissue', async () => {
    const u = await provisionUser('ro9563');
    const receipt = (await db.registryReceipt.findUniqueOrThrow({ where: { principalId: u.row.principalId! } })).receipt;
    fake.setRegistryKeyState(kidOf(receipt), 'reissue_only');
    const confirms = count('confirm');
    const err = await rejection(M.updateMyProfile({}, { handle: 'ronew9563' }, ctxOf(u.id)));
    expect(err).toBeInstanceOf(RegistryUnavailable);
    expect(count('confirm')).toBe(confirms + 1);
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(u.row.handle);
    expect(after.principalId).toBe(u.row.principalId);
    expect(fake.nameState('ronew9563')).not.toBe('active');
    expect(fake.nameState(u.row.handle!)).toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('REISSUE_OPEN refuses an organization rename the same way', async () => {
    const org = await createOrg('orgro9563');
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    const receipt = (await db.registryReceipt.findUniqueOrThrow({ where: { principalId: row.principalId! } })).receipt;
    fake.setRegistryKeyState(kidOf(receipt), 'reissue_only');
    expect(await rejection(M.updateOrganization({}, { ref: org.id, urn: 'orgro9563b' }, ctxOf(user.id)))).toBeInstanceOf(RegistryUnavailable);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('orgro9563');
    expect(fake.nameState('orgro9563b')).not.toBe('active');
  });

  it('NOT_HOLDER refuses an organization rename the same way', async () => {
    const org = await createOrg('orgnh9563');
    const row = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    const { reservation } = await us.reserve('orgtheirs9563');
    await us.confirm({ reservation, kind: 'org' });
    await db.registryReceipt.update({ where: { principalId: row.principalId! }, data: { receipt: (await us.commit(reservation)).receipt } });
    expect(await rejection(M.updateOrganization({}, { ref: org.id, urn: 'orgnh9563b' }, ctxOf(user.id)))).toBeInstanceOf(RenameNotOnHolder);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('orgnh9563');
    expect(fake.nameState('orgnh9563b')).not.toBe('active');
  });

  it('a receipt the registry calls stale stays RegistryReceiptRefused (the mapping next to the two above is not shared with them)', async () => {
    const u = await provisionUser('rr9563');
    await db.registryReceipt.update({ where: { principalId: u.row.principalId! }, data: { receipt: 'not-a-receipt' } });
    expect(await rejection(M.updateMyProfile({}, { handle: 'rrnew9563' }, ctxOf(u.id)))).toBeInstanceOf(RegistryReceiptRefused);
  });
});

describe('#9563 a rename whose reservation ran out before the confirm (withClaimedRoot reserves again once)', () => {
  beforeEach(enterRegistryMode);

  /** Runs `during` inside the rename's transaction, before the confirm: where the person took longer than the reservation lasts. */
  async function slowRename(during: () => Promise<void>) {
    const hooks = await import('../../auth/lib/hooks/ownerRoot.js');
    const real = hooks.runOwnerRootRenamed;
    let first = true;
    return vi.spyOn(hooks, 'runOwnerRootRenamed').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (first) { first = false; await during(); }
      return real(...args);
    });
  }

  it('the rename is reserved again with the old receipt and goes through: one commit, the old name retired, the new one active', async () => {
    const u = await provisionUser('ex9563');
    const [reserves, commits] = [count('reserve'), count('commit')];
    await slowRename(async () => { fake.advance(3601); });
    await M.updateMyProfile({}, { handle: 'exnew9563' }, ctxOf(u.id));
    expect(count('reserve')).toBe(reserves + 2);
    expect(count('commit')).toBe(commits + 1);
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe('exnew9563');
    expect(after.identityId).toBe(u.row.identityId);
    expect(fake.nameState('exnew9563')).toBe('active');
    expect(fake.nameState(u.row.handle!)).toBe('retired');
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.registryReceipt.count({ where: { principalId: u.row.principalId! } })).toBe(0);
  });

  it('only once: a second expiry reaches the person, with nothing written', async () => {
    const u = await provisionUser('ex29563');
    const hooks = await import('../../auth/lib/hooks/ownerRoot.js');
    vi.spyOn(hooks, 'runOwnerRootRenamed').mockImplementation(async () => { fake.advance(3601); });
    const reserves = count('reserve');
    const err = await rejection(M.updateMyProfile({}, { handle: 'ex2new9563' }, ctxOf(u.id)));
    expect(err).toBeInstanceOf(ReservationExpired);
    expect(count('reserve')).toBe(reserves + 2);
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(u.row.handle);
    expect(after.principalId).toBe(u.row.principalId);
    expect(fake.nameState(u.row.handle!)).toBe('active');
    expect(fake.nameState('ex2new9563')).not.toBe('active');
  });

  it('a name the person typed has no replacement: when another server took it meanwhile, the retry says taken', async () => {
    const u = await provisionUser('ex39563');
    await slowRename(async () => {
      fake.advance(3601);
      await us.reserve('ex3new9563'); // the registry gave the freed name to someone else
    });
    const err = await rejection(M.updateMyProfile({}, { handle: 'ex3new9563' }, ctxOf(u.id)));
    expect(err.message).toMatch(/already taken/); // the door's answer for RootNameTakenError
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(u.row.handle);
    expect(fake.nameState(u.row.handle!)).toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('an organization rename gets the same retry', async () => {
    const org = await createOrg('exorg9563');
    const reserves = count('reserve');
    await slowRename(async () => { fake.advance(3601); });
    await M.updateOrganization({}, { ref: org.id, urn: 'exorg9563b' }, ctxOf(user.id));
    expect(count('reserve')).toBe(reserves + 2);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('exorg9563b');
    expect(fake.nameState('exorg9563b')).toBe('active');
    expect(fake.nameState('exorg9563')).toBe('retired');
  });
});

describe('#9563 RenameRaced: the name moved between the read that reserved it and the lock', () => {
  beforeEach(enterRegistryMode);

  const handleOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).handle;
  const racedCode = (err: any) => { expect(err).toBeInstanceOf(RenameRaced); expect(err.extensions.code).toBe('CONFLICT'); };

  it('updateMyProfile, reserved: the handle changed meanwhile', async () => {
    const u = await provisionUser('rh9563');
    const ctx = ctxOf(u.id, { db: dbWithWriterBeforeLock(() => db.user.update({ where: { id: u.id }, data: { handle: 'moved-rh9563' } })) });
    racedCode(await rejection(M.updateMyProfile({}, { handle: 'rhnew9563' }, ctx)));
    expect(await handleOf(u.id)).toBe('moved-rh9563'); // the other writer's name stands; ours was not written
    expect(fake.nameState('rhnew9563')).not.toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('updateMyProfile, reserved: the principal changed meanwhile (the handle did not)', async () => {
    const u = await provisionUser('rp9563');
    const ctx = ctxOf(u.id, { db: dbWithWriterBeforeLock(() => db.user.update({ where: { id: u.id }, data: { principalId: null } })) });
    racedCode(await rejection(M.updateMyProfile({}, { handle: 'rpnew9563' }, ctx)));
    expect(await handleOf(u.id)).toBe(u.row.handle);
    expect(fake.nameState('rpnew9563')).not.toBe('active');
    expect(fake.nameState(u.row.handle!)).toBe('active');
  });

  it('updateMyProfile, not reserved: the handle read was already the wanted one and moved before the lock', async () => {
    const u = await provisionUser('rn9563');
    const ctx = ctxOf(u.id, { db: dbWithWriterBeforeLock(() => db.user.update({ where: { id: u.id }, data: { handle: 'other-rn9563' } })) });
    const before = fake.calls().length;
    racedCode(await rejection(M.updateMyProfile({}, { handle: u.row.handle! }, ctx)));
    expect(fake.calls().length).toBe(before); // no reservation was made, and none is claimed
    expect(await handleOf(u.id)).toBe('other-rn9563');
  });

  it('updateOrganization, reserved: the slug changed meanwhile', async () => {
    const org = await createOrg('roh9563');
    const ctx = ctxOf(user.id, { db: dbWithWriterBeforeLock(() => db.organization.update({ where: { id: org.id }, data: { urn: 'moved-roh9563' } })) });
    racedCode(await rejection(M.updateOrganization({}, { ref: org.id, urn: 'ronew9563' }, ctx)));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('moved-roh9563');
    expect(fake.nameState('ronew9563')).not.toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('updateOrganization, reserved: the principal changed meanwhile (the slug did not)', async () => {
    const org = await createOrg('rop9563');
    const ctx = ctxOf(user.id, { db: dbWithWriterBeforeLock(() => db.organization.update({ where: { id: org.id }, data: { principalId: null } })) });
    racedCode(await rejection(M.updateOrganization({}, { ref: org.id, urn: 'ropnew9563' }, ctx)));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('rop9563');
    expect(fake.nameState('ropnew9563')).not.toBe('active');
    expect(fake.nameState('rop9563')).toBe('active');
  });

  it('updateOrganization, not reserved: the slug read was already the wanted one and moved before the lock', async () => {
    const org = await createOrg('ron9563');
    const ctx = ctxOf(user.id, { db: dbWithWriterBeforeLock(() => db.organization.update({ where: { id: org.id }, data: { urn: 'other-ron9563' } })) });
    const before = fake.calls().length;
    racedCode(await rejection(M.updateOrganization({}, { ref: org.id, urn: 'ron9563' }, ctx)));
    expect(fake.calls().length).toBe(before);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('other-ron9563');
  });

  // F7 (BLIND, #9451): the check reads `claim.reservation`; `withClaimedRoot` replaces the claim after a `ReservationExpired`. The check
  // must still judge the retried attempt: the replaced claim is reserved, so a move between the two attempts is a race, not a rename.
  it('updateMyProfile after a retry: the handle moved between the first attempt and the second is still a race', async () => {
    const u = await provisionUser('rr9563');
    const hooks = await import('../../auth/lib/hooks/ownerRoot.js');
    const real = hooks.runOwnerRootRenamed;
    let first = true;
    vi.spyOn(hooks, 'runOwnerRootRenamed').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (first) { first = false; fake.advance(3601); }
      return real(...args);
    });
    const reserves = count('reserve');
    const ctx = ctxOf(u.id, { db: dbWithWriterBeforeLock(() => db.user.update({ where: { id: u.id }, data: { handle: 'moved-rr9563' } }), 2) });
    racedCode(await rejection(M.updateMyProfile({}, { handle: 'rrnew9563' }, ctx)));
    expect(count('reserve')).toBe(reserves + 2); // the retry happened: the race was judged on the replaced claim
    expect(await handleOf(u.id)).toBe('moved-rr9563');
    expect(fake.nameState('rrnew9563')).not.toBe('active');
    expect(await db.registryClaim.count()).toBe(0);
  });

  it('updateOrganization after a retry: the slug moved between the first attempt and the second is still a race', async () => {
    const org = await createOrg('rrorg9563');
    const hooks = await import('../../auth/lib/hooks/ownerRoot.js');
    const real = hooks.runOwnerRootRenamed;
    let first = true;
    vi.spyOn(hooks, 'runOwnerRootRenamed').mockImplementation(async (...args: Parameters<typeof real>) => {
      if (first) { first = false; fake.advance(3601); }
      return real(...args);
    });
    const reserves = count('reserve');
    const ctx = ctxOf(user.id, { db: dbWithWriterBeforeLock(() => db.organization.update({ where: { id: org.id }, data: { urn: 'moved-rrorg9563' } }), 2) });
    racedCode(await rejection(M.updateOrganization({}, { ref: org.id, urn: 'rrorgnew9563' }, ctx)));
    expect(count('reserve')).toBe(reserves + 2);
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe('moved-rrorg9563');
    expect(fake.nameState('rrorgnew9563')).not.toBe('active');
  });

  it('on an island none of this applies: the same move is not a refusal', async () => {
    enterIsland();
    const u = await provisionUser('ri9563');
    const ctx = ctxOf(u.id, { db: dbWithWriterBeforeLock(() => db.user.update({ where: { id: u.id }, data: { handle: 'moved-ri9563' } })) });
    await expect(M.updateMyProfile({}, { handle: 'rinew9563' }, ctx)).resolves.toBeTruthy();
    expect(await handleOf(u.id)).toBe('rinew9563');
  });
});

describe('#9563 RenameServer.state is the SDL enum (F10)', () => {
  it('answers the enum names for every state the directory can hold', () => {
    const state = (resolvers as unknown as Record<string, { state: (h: { state: string }) => string }>).RenameServer!.state;
    expect(['joined', 'suspended', 'revoked', 'unknown'].map((s) => state({ state: s }))).toEqual(['JOINED', 'SUSPENDED', 'REVOKED', 'UNKNOWN']);
  });
});

describe('#9563 renameServer and rootHolderServer', () => {
  it('a null principalId answers null at both doors without reading anything (registry mode)', async () => {
    await enterRegistryMode();
    const u = await provisionUser('np9563');
    const User = (resolvers as any).User;
    const Organization = (resolvers as any).Organization;
    expect(await User.renameServer({ id: u.id, principalId: null }, {}, ctxOf(u.id, { db: noDb() }))).toBeNull();
    expect(await Organization.renameServer({ id: 'o', principalId: null }, {}, ctxOf(user.id, { db: noDb() }))).toBeNull();
  });

  it('the slot itself answers null for a principal with no receipt, and for one this server holds', async () => {
    await enterRegistryMode();
    const u = await provisionUser('ns9563');
    const rootHolderServer = authNeeds.use('rootHolderServer');
    expect(await rootHolderServer(db, u.row.principalId!)).toBeNull(); // this server holds it
    await db.registryReceipt.delete({ where: { principalId: u.row.principalId! } });
    expect(await rootHolderServer(db, u.row.principalId!)).toBeNull(); // no receipt
    await db.registryReceipt.create({ data: { principalId: u.row.principalId!, receipt: 'r', hops: [], holderServer: 'us' } });
    await saveDirectory(db, JSON.parse(JSON.stringify(fake.directory())), null);
    expect(await rootHolderServer(db, u.row.principalId!)).toEqual({ id: 'us', url: 'https://us.example.test', state: 'joined' }); // control: another holds it
  });

  it('on an island, renameServer is null at both doors even with a stray receipt row naming another server', async () => {
    enterIsland();
    const u = await provisionUser('is9563');
    const org = await createOrg('is9563');
    const orgRow = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    await storeReceipt(db, { principalId: u.row.principalId!, receipt: 'r', hops: [], holderServer: 'us' });
    await storeReceipt(db, { principalId: orgRow.principalId!, receipt: 'r', hops: [], holderServer: 'us' });
    const User = (resolvers as any).User;
    const Organization = (resolvers as any).Organization;
    expect(await User.renameServer({ id: u.id, principalId: u.row.principalId }, {}, ctxOf(u.id))).toBeNull();
    expect(await Organization.renameServer({ id: org.id, principalId: orgRow.principalId }, {}, ctxOf(user.id))).toBeNull();
    expect(await authNeeds.use('rootHolderServer')(db, u.row.principalId!)).toBeNull();
  });
});

describe.each([
  { mode: 'registry', enter: enterRegistryMode, words: ['hadron', 'ama'] },
  { mode: 'island', enter: async () => enterIsland(), words: ['hadron', 'ama'] },
])('#9563 a reserved word at the doors that claim a name: $mode', ({ mode, enter, words }) => {
  beforeEach(enter);
  // `hadron` is on the server's own list (island) or the registry's (registry mode): the claim answers taken, and the door words it "already taken".
  // `ama` is one of the five fixed roots, which the URN slug rule refuses at the door itself, before any claim, in both modes.
  const refused = (word: string, err: any) => expect(String(err?.message), word).toMatch(word === 'ama' ? /reserved word/ : /already taken/);

  it.each(words)('createOrganization refuses %s and writes no organization, principal or claim', async (word) => {
    const calls = mode === 'registry' ? fake.calls().length : 0;
    refused(word, await rejection(createOrg(word)));
    if (mode === 'registry' && word === 'ama') expect(fake.calls().length).toBe(calls);
    expect(await db.organization.count()).toBe(0);
    expect(await db.principal.count({ where: { name: word } })).toBe(0);
    expect(await db.registryClaim.count()).toBe(0);
    if (mode === 'registry') expect(fake.nameState(word)).not.toBe('active');
  });

  it.each(words)('updateOrganization refuses %s as a new slug and leaves the organization as it was', async (word) => {
    const org = await createOrg(`word-${mode}-9563`);
    refused(word, await rejection(M.updateOrganization({}, { ref: org.id, urn: word }, ctxOf(user.id))));
    expect((await db.organization.findUniqueOrThrow({ where: { id: org.id } })).urn).toBe(`word-${mode}-9563`);
    expect(await db.principal.count({ where: { name: word } })).toBe(0);
    if (mode === 'registry') {
      expect(fake.nameState(`word-${mode}-9563`)).toBe('active');
      expect(fake.nameState(word)).not.toBe('active');
    }
  });

  it.each(words)('updateMyProfile refuses %s as a new handle and leaves the account as it was', async (word) => {
    const u = await provisionUser(`word-${mode}-9563`);
    refused(word, await rejection(M.updateMyProfile({}, { handle: word }, ctxOf(u.id))));
    const after = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.handle).toBe(u.row.handle);
    expect(after.principalId).toBe(u.row.principalId);
    expect(await db.principal.count({ where: { name: word } })).toBe(0);
    if (mode === 'registry') expect(fake.nameState(word)).not.toBe('active');
  });
});
