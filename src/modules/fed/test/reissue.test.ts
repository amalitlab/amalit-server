/** amalit-server#8938 (S14, item 3) — this server's side of the registry's reissue, against the shared fake: this server `eu`, another holder `us` and a third server `ap`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RegistryClient } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { log } from '../../../shared/lib/log/index.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';
import { provisionEmailUser } from '../../auth/auth/userProvision.js';
import { fillFedSlots } from '../fill.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { linkOptions } from '../lib/linkOptions.js';
import { receiptKid, storeReceipt } from '../lib/receiptStore.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { RegistryReceiptRefused } from '../../auth/lib/registry/renameRefusals.js';
import { confirmRootInTx, reserveRoot } from '../lib/rootClaims.js';
import { REISSUE_LOCK, runReissue, runReissueUnderLock, takeIssued } from '../lib/reissue.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let us: RegistryClient;
let ap: RegistryClient;
/** The bodies this server sent to the reissue route, in order. */
let sent: Array<Record<string, unknown>>;
/** Run once, while a call that carries `held` is on its way: what another request does to the row meanwhile. */
let meanwhile: (() => Promise<unknown>) | null;
/** Changes what the registry answers to a reissue call, or fails the call. */
let rewrite: ((body: Record<string, unknown>, answer: Response) => Response | Promise<Response>) | null;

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
  meanwhile = null;
  rewrite = null;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(input).includes('/v1/receipts/reissue')) return fake.fetch(input, init);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    const answer = await fake.fetch(input, init);
    if ('held' in body && meanwhile) {
      const act = meanwhile;
      meanwhile = null;
      await act();
    }
    return rewrite ? rewrite(body, answer) : answer;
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
    // Signed by the new key: not part of this reissue, so not presented.
    await keep('erin', await receiptFrom(await own(), 'erin'));

    expect(await step()).toMatchObject({ step: 'presented', held: 1, gone: 1, orphaned: 1 });
    expect(sent).toEqual([{}, { held: [held] }, { gone: ['dana'] }, { orphaned: ['bruno'] }, { done: true }]);
    expect(JSON.stringify(sent)).not.toContain(theirs);
    expect(JSON.stringify(sent)).not.toContain('carla');
    expect(await db.registryState.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({ reissueOldKid: receiptKid(held) });
  });

  it('a failed list after the held one is taken up again on the next run', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    await db.registryGoneName.create({ data: { name: 'dana' } });
    fake.openReissue();
    rewrite = (body, answer) => {
      if (!('gone' in body)) return answer;
      rewrite = null;
      throw new TypeError('the answer was lost');
    };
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
    sent = [];
    expect(await step()).toMatchObject({ step: 'collected', issued: 1, mismatch: 0 });
    expect(sent).toEqual([{ held: [old] }]);
    const after = await row(alice);
    expect(after).toMatchObject({ holderServer: 'eu', hops: [], reissueStatus: 'issued' });
    expect(receiptKid(after.receipt)).not.toBe(receiptKid(old));
  });

  it.each([
    ['name', { name: 'erin' }, 'eu'],
    ['id', { sub: 'f'.repeat(32) }, 'eu'],
    ['holder', {}, 'ap'],
    ['kind', { kind: 'org' }, 'eu'],
    ['holder key', { holder: { server: 'eu', kid: 'another-key' } }, 'eu'],
    ['issuer', { iss: 'https://elsewhere.test' }, 'eu'],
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
    expect(await takeIssued(db, directory, serverId, await row(alice), issued.receipt)).toBe('mismatch');
    expect((await row(alice)).receipt).toBe(edited);
    // The same receipt against the row as it was, about this server, is taken.
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: old } });
    const asSent = await row(alice);
    // Replaced since it was sent (a link or a rename): the newer receipt stays.
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: 'newer' } });
    expect(await takeIssued(db, directory, 'eu', asSent, issued.receipt)).toBe('replaced');
    expect((await row(alice)).receipt).toBe('newer');
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: old } });
    expect(await takeIssued(db, directory, 'eu', asSent, issued.receipt)).toBe('stored');
  });

  it('an answer signed by the exposed key, or not the registry\'s at all, is counted and logged as a mismatch', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    await judge();
    for (const forged of [old, 'not-a-receipt']) {
      rewrite = async (body, answer) => ('held' in body
        ? new Response(JSON.stringify({ ...(await answer.json() as object), held: [{ status: 'issued', receipt: forged }] }), { status: 200, headers: { 'content-type': 'application/json' } })
        : answer);
      const errors = vi.spyOn(log, 'error').mockImplementation((() => undefined) as never);
      expect(await step()).toMatchObject({ issued: 0, mismatch: 1 });
      expect(errors).toHaveBeenCalledWith({ event: 'fed.reissue.mismatch', principalId: alice });
      expect((await row(alice)).receipt).toBe(old);
      errors.mockRestore();
    }
  });

  it('a receipt the registry finds invalid is marked and not presented again; nothing is deleted', async () => {
    const good = await receiptFrom(await own(), 'alice');
    const broken = `${good.slice(0, -4)}AAAA`;
    const alice = await keep('alice', broken);
    fake.openReissue();
    await step();
    expect(await row(alice)).toMatchObject({ receipt: broken, reissueStatus: 'invalid' });
    await judge();
    sent = [];
    expect(await step()).toMatchObject({ issued: 0, refused: 0 });
    expect(sent).toEqual([]);
  });

  it('waiting for the judgement logs no error and marks nothing', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    await step();
    const errors = vi.spyOn(log, 'error');
    expect((await step()).step).toBe('waiting');
    expect(errors).not.toHaveBeenCalled();
    expect((await row(alice)).reissueStatus).toBe('noted');
    errors.mockRestore();
  });

  it('REISSUE_CLOSED for the whole call loses nothing while the directory does not show the old key revoked', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    await step();
    rewrite = () => new Response(JSON.stringify({ error: { code: 'REISSUE_CLOSED', message: 'closed' } }), { status: 409, headers: { 'content-type': 'application/json' } });
    expect((await step()).step).toBe('waiting');
    expect((await row(alice)).reissueStatus).toBe('noted');
    rewrite = null;
    // Closed at the registry, with the copy here still showing the key as exposed: the answer makes the server look again.
    await judge();
    fake.closeReissue({ acceptIncomplete: true });
    expect(await runReissue(db)).toMatchObject({ step: 'finished', lost: 1 });
  });

  it('does nothing on a directory copy older than an hour', async () => {
    await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    await refreshDirectory(db);
    await db.$executeRaw`UPDATE registry_state SET directory_fetched_at = clock_timestamp() AT TIME ZONE 'UTC' - interval '61 minutes'`;
    expect((await runReissue(db)).step).toBe('skipped');
    expect(reissueCalls()).toEqual([]);
  });

  it('no name or receipt is in a log line of a whole reissue', async () => {
    const lines: unknown[] = [];
    const spies = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(log, level).mockImplementation(((entry: unknown) => { lines.push(entry); }) as never));
    const old = await receiptFrom(await own(), 'zelda');
    await keep('zelda', old);
    await keep('yannick', `${old.slice(0, -4)}AAAA`);
    fake.openReissue();
    await step();
    await judge();
    await step();
    fake.closeReissue({ acceptIncomplete: true });
    await step();
    const said = JSON.stringify(lines);
    expect(said).toContain('fed.reissue.finished');
    for (const secret of ['zelda', 'yannick', old.split('.')[1]!, old.split('.')[2]!]) expect(said).not.toContain(secret);
    for (const spy of spies) spy.mockRestore();
  });

  it('a row replaced while the call is out is counted as replaced, not as issued or a mismatch', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    await step();
    await judge();
    meanwhile = () => db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: 'newer' } });
    expect(await step()).toMatchObject({ issued: 0, mismatch: 0, replaced: 1 });
    expect((await row(alice)).receipt).toBe('newer');
  });

  it('a stored receipt that names another holder takes no new one', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    await judge();
    const issued = (await (await own()).reissue({ held: [old] })).held![0] as { receipt: string };
    const directory = await refreshDirectory(db);
    const [head, payload, signature] = old.split('.') as [string, string, string];
    const said = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { holder: { server: string } };
    said.holder.server = 'us';
    await db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: [head, Buffer.from(JSON.stringify(said)).toString('base64url'), signature].join('.') } });
    expect(await takeIssued(db, directory, 'eu', await row(alice), issued.receipt)).toBe('mismatch');
  });

  it('the registry refuses a rename of an account whose receipt was lost', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    await step();
    await judge();
    fake.closeReissue({ acceptIncomplete: true });
    await step();
    expect((await row(alice)).reissueStatus).toBe('lost');
    await refreshDirectory(db);
    await expect((async () => {
      const reservation = await reserveRoot('alice2', { renameOfPrincipalId: alice });
      await db.$transaction((tx) => confirmRootInTx(tx, reservation, { kind: 'user', principalId: alice, renameOfPrincipalId: alice }));
    })()).rejects.toBeInstanceOf(RegistryReceiptRefused);
  });

  it('an account erased while its new receipt is being stored is not written back', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    fake.openReissue();
    await step();
    await judge();
    const issued = (await (await own()).reissue({ held: [old] })).held![0] as { receipt: string };
    const directory = await refreshDirectory(db);
    const asSent = await row(alice);
    let erased = () => undefined as void;
    let commit = () => undefined as void;
    const deleted = new Promise<void>((resolve) => { erased = resolve; });
    const held = new Promise<void>((resolve) => { commit = resolve; });
    const erasing = db.$transaction(async (tx) => {
      await tx.registryReceipt.delete({ where: { principalId: alice } });
      erased();
      await held;
    });
    await deleted;
    const taking = takeIssued(db, directory, 'eu', asSent, issued.receipt);
    // Until the store waits on the row; the erasure then commits first.
    await vi.waitFor(async () => {
      const [{ n }] = await db.$queryRaw<[{ n: bigint }]>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(Number(n)).toBeGreaterThan(0);
    }, { timeout: 5000, interval: 20 });
    commit();
    await erasing;
    expect(await taking).toBe('replaced');
    expect(await db.registryReceipt.count({ where: { principalId: alice } })).toBe(0);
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
    // A key that has only been rotated away still verifies.
    fake.rotateRegistryKey();
    await refreshDirectory(db);
    expect((await linkOptions(db, user.id)).available).toBe(true);
    fake.setRegistryKeyState(receiptKid((await row(principalId)).receipt)!, 'reissue_only');
    await refreshDirectory(db);
    expect(await linkOptions(db, user.id)).toMatchObject({ available: false, reason: 'RECEIPT_REPLACED' });
  });

  it('a status is not written on a receipt that replaced the one that was sent', async () => {
    const alice = await keep('alice', await receiptFrom(await own(), 'alice'));
    fake.openReissue();
    meanwhile = () => db.registryReceipt.update({ where: { principalId: alice }, data: { receipt: 'newer' } });
    await step();
    expect(await row(alice)).toMatchObject({ receipt: 'newer', reissueStatus: null });
  });

  it('a second exposed key starts over: this server presents again and keeps no status of the first', async () => {
    await keep('alice', await receiptFrom(await own(), 'alice'));
    const other = await keep('bruno', await receiptFrom(us, 'bruno'), 'us');
    await db.registryReceipt.update({ where: { principalId: other }, data: { reissueStatus: 'issued' } });
    await db.$executeRaw`INSERT INTO registry_state (id, reissue_old_kid, reissue_done_at) VALUES (1, 'first-key', now())
      ON CONFLICT (id) DO UPDATE SET reissue_old_kid = 'first-key', reissue_done_at = now()`;
    fake.openReissue();
    expect(await step()).toMatchObject({ step: 'presented', held: 1 });
    expect((await row(other)).reissueStatus).toBeNull();
  });

  it('a new receipt starts without the status of the one it replaces; the same one keeps it', async () => {
    const old = await receiptFrom(await own(), 'alice');
    const alice = await keep('alice', old);
    await db.registryReceipt.update({ where: { principalId: alice }, data: { reissueStatus: 'invalid' } });
    const same = { principalId: alice, hops: [], holderServer: 'eu' };
    await storeReceipt(db, { ...same, receipt: old });
    expect((await row(alice)).reissueStatus).toBe('invalid');
    await storeReceipt(db, { ...same, receipt: 'newer' });
    expect((await row(alice)).reissueStatus).toBeNull();
  });

  it('more than 100 names go in several calls', async () => {
    await db.registryGoneName.createMany({ data: Array.from({ length: 101 }, (_, i) => ({ name: `gone${i}` })) });
    fake.openReissue();
    expect(await step()).toMatchObject({ gone: 101 });
    expect(sent.filter((body) => 'gone' in body).map((body) => (body.gone as string[]).length)).toEqual([100, 1]);
  });
});
