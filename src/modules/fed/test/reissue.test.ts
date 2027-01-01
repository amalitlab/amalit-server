/** amalit-server#8938 (S14, item 3) — this server's side of the registry's reissue, against the shared fake: this server `eu`, another holder `us` and a third server `ap`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegistryClient } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { fillFedSlots } from '../fill.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { linkOptions } from '../lib/linkOptions.js';
import { receiptKid, storeReceipt } from '../lib/receiptStore.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { REISSUE_LOCK, runReissue, runReissueUnderLock, takeIssued } from '../lib/reissue.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let us: RegistryClient;
let ap: RegistryClient;
/** The bodies this server sent to the reissue route, in order. */
let sent: Array<Record<string, unknown>>;

beforeEach(async () => {
  await cleanDb(db);
  await db.registryGoneName.deleteMany();
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  us = (await fake.addServer({ id: 'us' })).client;
  ap = (await fake.addServer({ id: 'ap' })).client;
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  sent = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).includes('/v1/receipts/reissue')) sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return fake.fetch(input, init);
  }) as typeof fetch;
  fillFedSlots();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setRegistryClientForTests(null);
  fillFedSlots();
});

/** The registry signs a receipt for `name`, held by `client`'s server. */
async function receiptFrom(client: RegistryClient, name: string): Promise<string> {
  const { reservation } = await client.reserve(name);
  await client.confirm({ reservation, kind: 'user' });
  return (await client.commit(reservation)).receipt;
}
const own = async () => {
  const { getRegistryClient } = await import('../lib/registryClient.js');
  return getRegistryClient()!;
};

/** A principal here whose stored receipt is `receipt`, held by `holderServer`. */
async function keep(name: string, receipt: string, holderServer = 'eu') {
  const principal = await db.principal.create({ data: { name, kind: 'user' } });
  await storeReceipt(db, { principalId: principal.id, receipt, hops: holderServer === 'eu' ? [] : ['hop'], holderServer });
  return principal.id;
}
const row = (principalId: string) => db.registryReceipt.findUniqueOrThrow({ where: { principalId } });
const step = async () => {
  await refreshDirectory(db);
  return runReissue(db);
};
/** Every other server says `done`, the operator judges. */
async function judge(): Promise<void> {
  await us.reissue({ done: true });
  await ap.reissue({ done: true });
  fake.judgeReissue();
}
const reissueCalls = () => fake.calls().filter((call) => call.serverId === 'eu' && call.path === '/v1/receipts/reissue');

describe('#8938 S14 reissue', () => {
  it('nothing is sent while no key is reissue_only', async () => {
    await keep('alice', await receiptFrom(await own(), 'alice'));
    expect((await step()).step).toBe('idle');
    expect(reissueCalls()).toEqual([]);
  });

  it('present sends held, gone and orphaned names, then done, and nothing else', async () => {
    const held = await receiptFrom(await own(), 'alice');
    const theirs = await receiptFrom(us, 'bruno');
    const joined = await receiptFrom(ap, 'carla');
    await keep('alice', held);
    await keep('bruno', theirs, 'us');
    await keep('carla', joined, 'ap');
    await db.registryGoneName.create({ data: { name: 'dana' } });
    fake.setServerState('us', 'revoked');
    fake.openReissue();

    expect(await step()).toMatchObject({ step: 'presented', held: 1, gone: 1, orphaned: 1 });
    expect(sent).toEqual([{}, { held: [held] }, { gone: ['dana'] }, { orphaned: ['bruno'] }, { done: true }]);
    expect(JSON.stringify(sent)).not.toContain(theirs);
    expect(JSON.stringify(sent)).not.toContain('carla');
    expect(await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ reissueOldKid: receiptKid(held) });
  });

  it('a failed call is taken up again on the next run', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    fake.failNext('/v1/receipts/reissue', 'network');
    await expect(step()).rejects.toThrow();
    expect((await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).reissueDoneAt).toBeNull();
    expect((await step()).step).toBe('presented');
    expect(fake.reissueNotes().filter((note) => note.name === 'alice')).toHaveLength(1);
    expect((await row(alice)).reissueStatus).toBe('noted');
  });

  it('a lost answer to done does not leave the run stuck', async () => {
    await keep('alice', await receiptFrom(await own(), 'alice'));
    await db.registryGoneName.create({ data: { name: 'dana' } });
    fake.openReissue();
    await (await own()).reissue({ done: true });
    sent = [];
    expect((await step()).step).toBe('presented');
    expect(sent).toEqual([{}]);
    expect((await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).reissueDoneAt).not.toBeNull();
  });

  it('waits for the judgement, then stores the new receipt in place of the old one', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    expect(await step()).toMatchObject({ step: 'waiting', issued: 0 });
    expect((await row(alice)).receipt).toBe(old);

    await judge();
    expect(await step()).toMatchObject({ step: 'collected', issued: 1, mismatch: 0 });
    const after = await row(alice);
    expect(after).toMatchObject({ holderServer: 'eu', hops: [], reissueStatus: 'issued' });
    expect(receiptKid(after.receipt)).not.toBe(receiptKid(old));
  });

  it.each([
    ['name', { name: 'erin' }, 'eu'],
    ['id', { sub: 'f'.repeat(32) }, 'eu'],
    ['holder', {}, 'ap'],
  ])('a new receipt with another %s than the old one is not stored', async (_what, claims, serverId) => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    await judge();
    // The registry's own new receipt for the old one: it verifies, so only the comparison can refuse it.
    const issued = (await (await own()).reissue({ held: [old] })).held![0] as { status: string; receipt: string };
    expect(issued.status).toBe('issued');
    const [head, payload, signature] = old.split('.') as [string, string, string];
    const said = { ...(JSON.parse(Buffer.from(payload, 'base64url').toString()) as object), ...claims };
    const edited = [head, Buffer.from(JSON.stringify(said)).toString('base64url'), signature].join('.');
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: edited } });
    const directory = await refreshDirectory(db);
    expect(await takeIssued(db, directory, serverId, await row(alice), issued.receipt)).toBe(false);
    expect((await row(alice)).receipt).toBe(edited);
    // The same receipt against the row as it was, about this server, is taken.
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: old } });
    expect(await takeIssued(db, directory, 'eu', await row(alice), issued.receipt)).toBe(true);
  });

  it('the close counts a name still under review as review and as lost', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    await db.registryGoneName.create({ data: { name: 'alice' } });
    fake.openReissue();
    await step();
    await judge();
    await step();
    fake.closeReissue({ acceptIncomplete: true });
    expect(await step()).toMatchObject({ step: 'finished', review: 1, lost: 1 });
    expect((await row(alice)).reissueStatus).toBe('lost');
  });

  it('sign-in with a lost receipt still works', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    const user = await db.user.create({ data: { handle: 'alice', email: 'alice@example.test', principalId: alice } });
    fake.openReissue();
    await step();
    await judge();
    fake.closeReissue({ acceptIncomplete: true });
    await step();
    expect((await row(alice)).reissueStatus).toBe('lost');
    expect((await provisionEmailUser(db, 'alice@example.test')).id).toBe(user.id);
  });

  it('two hosts run one step: while one holds the lock the other sends nothing', async () => {
    await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    await refreshDirectory(db);
    const held = await withSweepLock(REISSUE_LOCK, () => runReissueUnderLock(db));
    expect(held).toMatchObject({ ran: true, value: { ran: false } });
    expect(reissueCalls()).toEqual([]);
    expect(await runReissueUnderLock(db)).toMatchObject({ ran: true, value: { step: 'presented' } });
  });

  it('a name under review stays and is asked again; after the operator settles it, it is issued', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    await db.registryGoneName.create({ data: { name: 'alice' } });
    fake.openReissue();
    await step();
    await judge();
    expect(await step()).toMatchObject({ issued: 0, review: 1 });
    expect((await row(alice)).reissueStatus).toBe('review');
    fake.settleReissue({ name: 'alice', server: 'eu', decision: 'issue' });
    expect(await step()).toMatchObject({ issued: 1 });
  });

  it('after the close, receipts still under the old key are lost and the state is cleared', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    await judge();
    fake.closeReissue({ acceptIncomplete: true });
    expect(await step()).toMatchObject({ step: 'finished', lost: 1 });
    expect(await row(alice)).toMatchObject({ receipt: old, reissueStatus: 'lost' });
    expect(await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ reissueOldKid: null, reissueDoneAt: null });
    expect((await step()).step).toBe('idle');
  });

  it('a chain that ends in the old receipt is not offered for a link, on a server that is not the holder', async () => {
    const principalId = await keep('bruno', await receiptFrom(us, 'bruno'), 'us');
    const user = await db.user.create({ data: { handle: 'bruno', principalId, identityId: '1'.repeat(32) } });
    await refreshDirectory(db);
    expect((await linkOptions(db, user.id)).available).toBe(true);
    fake.openReissue();
    await refreshDirectory(db);
    expect(await linkOptions(db, user.id)).toMatchObject({ available: false, reason: 'RECEIPT_REPLACED' });
  });

  it('more than 100 names go in several calls', async () => {
    await db.registryGoneName.createMany({ data: Array.from({ length: 101 }, (_, i) => ({ name: `gone${i}` })) });
    fake.openReissue();
    expect(await step()).toMatchObject({ gone: 101 });
    expect(sent.filter((body) => 'gone' in body).map((body) => (body.gone as string[]).length)).toEqual([100, 1]);
  });
});
