/** amalit-server#8938 (S14, item 3) — this server's side of the registry's reissue, against the shared fake: this server `eu`, another holder `us` and a third server `ap`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegistryClient } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { fillFedSlots } from '../fill.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { linkOptions } from '../lib/linkOptions.js';
import { receiptKid, storeReceipt } from '../lib/receiptStore.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { runReissue } from '../lib/reissue.js';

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

  it('a new receipt under another name is not stored', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    await judge();
    // The stored row is made to say another name than the one the registry issues for it.
    const other = await receiptFrom(await own(), 'erin');
    const swapped = old.split('.').map((part, i) => (i === 1 ? other.split('.')[1]! : part)).join('.');
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: swapped } });
    const report = await step();
    expect(report.issued).toBe(0);
    expect((await row(alice)).receipt).toBe(swapped);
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
