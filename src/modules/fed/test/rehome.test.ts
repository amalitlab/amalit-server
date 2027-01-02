/** amalit-server#8938 (S14, item 5) — a rehome, against the shared fake: this server `eu` and the home server `us`, which is revoked. */
import { createPrivateKey, type JsonWebKey } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeJwt } from 'jose';
import { buildHop, type RegistryClient } from '@amalit/registry-client';
import { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { log } from '../../../shared/lib/log/index.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { fillFedSlots } from '../fill.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { resetLinkRateForTests, takeLinkSlot } from '../lib/linkRate.js';
import { storeReceipt } from '../lib/receiptStore.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { pollRehomes, rehomeState, requestRehome, takeIssued } from '../lib/rehome.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
let us: { client: RegistryClient; kid: string; privateJwk: JsonWebKey };

beforeEach(async () => {
  await cleanDb(db);
  resetLinkRateForTests();
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
  us = await fake.addServer({ id: 'us' });
  vi.stubEnv('REGISTRY_URL', fake.url);
  vi.stubEnv('REGISTRY_SERVER_ID', 'eu');
  vi.stubEnv('REGISTRY_SERVER_KEYRING', JSON.stringify([{ ...privateJwk, kid }]));
  setRegistryClientForTests(null);
  globalThis.fetch = fake.fetch;
  fillFedSlots();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setRegistryClientForTests(null);
  fillFedSlots();
});

/** A user here that came over from `us`: the receipt `us` holds and the one hop to this server. */
async function cameFromUs(name: string) {
  const { reservation } = await us.client.reserve(name);
  await us.client.confirm({ reservation, kind: 'user' });
  const { receipt } = await us.client.commit(reservation);
  const sub = decodeJwt(receipt).sub!;
  const hop = await buildHop({ issuer: 'us', kid: us.kid, privateKey: createPrivateKey({ key: us.privateJwk, format: 'jwk' }), audience: 'eu', sub, receipt });
  const principal = await db.principal.create({ data: { name, kind: 'user' } });
  const user = await db.user.create({ data: { handle: name, principalId: principal.id, identityId: sub } });
  await storeReceipt(db, { principalId: principal.id, receipt, hops: [hop], holderServer: 'us' });
  return { userId: user.id, principalId: principal.id, receipt, sub };
}
const row = (principalId: string) => db.registryReceipt.findUniqueOrThrow({ where: { principalId } });
const calls = () => fake.calls().filter((call) => call.path === '/v1/receipts/rehome').length;
const revokeAndOpen = () => {
  fake.setServerState('us', 'revoked');
  fake.openRehome('us');
};
const refusedWith = (code: string) => ({ extensions: { code } });

describe('#8938 S14 rehome', () => {
  it('a person whose home server is revoked asks, and the registry notes the name', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    expect(await requestRehome(db, alice.userId)).toEqual({ status: 'requested' });
    expect(await row(alice.principalId)).toMatchObject({ rehomeStatus: 'requested', receipt: alice.receipt, holderServer: 'us' });
    expect(await rehomeState(db, alice.userId)).toEqual({ holderServer: 'us', holderIsThisServer: false, holderRevoked: true, status: 'requested' });
    expect(fake.rehomeNotes()).toEqual([{ name: 'alice', server: 'eu', verdict: 'noted' }]);
  });

  it('after the operator approves, the next poll stores the new receipt with this server as holder and no hops', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    expect(await pollRehomes(db)).toEqual({ asked: 1, done: 1 });
    const after = await row(alice.principalId);
    expect(after).toMatchObject({ holderServer: 'eu', hops: [], rehomeStatus: null, rehomeRequestedAt: null });
    expect(decodeJwt(after.receipt)).toMatchObject({ name: 'alice', sub: alice.sub, holder: { server: 'eu' } });
    expect((await db.user.findUniqueOrThrow({ where: { id: alice.userId } })).identityId).toBe(alice.sub);
    expect(await pollRehomes(db)).toEqual({ asked: 0, done: 0 });
  });

  it('refuses where there is nothing to replace, with no call: a joined holder, a holder here, no chain', async () => {
    const alice = await cameFromUs('alice');
    await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('REHOME_NOT_NEEDED'));
    revokeAndOpen();
    // A copy that shows the revocation, so that only the guard named can refuse.
    await refreshDirectory(db);
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { hops: [] } });
    await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('REHOME_NOT_NEEDED'));
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { hops: ['x'], holderServer: 'eu' } });
    await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('REHOME_NOT_NEEDED'));
    const [head, payload, signature] = alice.receipt.split('.') as [string, string, string];
    const org = Buffer.from(JSON.stringify({ ...(JSON.parse(Buffer.from(payload, 'base64url').toString()) as object), kind: 'org' })).toString('base64url');
    for (const receipt of [[head, org, signature].join('.'), 'broken']) {
      await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt, hops: ['x'], holderServer: 'us' } });
      await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('REHOME_NOT_NEEDED'));
    }
    expect(calls()).toBe(0);
  });

  it('outside a run the person is told it is not open', async () => {
    const alice = await cameFromUs('alice');
    fake.setServerState('us', 'revoked');
    await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('REHOME_NOT_OPEN'));
    expect((await row(alice.principalId)).rehomeStatus).toBeNull();
  });

  it('a chain the registry does not accept is recorded as refused', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { hops: ['not.a.hop'] } });
    await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('REHOME_REFUSED'));
    expect((await row(alice.principalId)).rehomeStatus).toBe('refused');
  });

  it('the run closing ends a waiting request', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.closeRehome();
    await pollRehomes(db);
    expect((await row(alice.principalId)).rehomeStatus).toBe('closed');
  });

  it.each(['refused', 'closed', null])('the poll does not ask again for a request that is %s', async (rehomeStatus) => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { rehomeStatus } });
    expect(await pollRehomes(db)).toEqual({ asked: 0, done: 0 });
    expect(calls()).toBe(1);
  });

  it('nothing is sent for an account that did not ask', async () => {
    const alice = await cameFromUs('alice');
    await cameFromUs('bruno');
    await cameFromUs('carla');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    await pollRehomes(db);
    expect(fake.rehomeNotes().map((note) => note.name)).toEqual(['alice']);
    expect(calls()).toBe(2);
  });

  it('one account that fails does not stop the others, and the pass fails with it', async () => {
    const asked = [await cameFromUs('alice'), await cameFromUs('bruno')];
    revokeAndOpen();
    for (const person of asked) await requestRehome(db, person.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    fake.settleRehome('bruno', 'eu', 'approve');
    let failures = 1;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/v1/receipts/rehome') && failures-- > 0) {
        return new Response(JSON.stringify({ error: { code: 'BAD_REQUEST' } }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return fake.fetch(input, init);
    }) as typeof fetch;
    await expect(pollRehomes(db)).rejects.toThrow();
    const holders = await Promise.all(asked.map(async (person) => (await row(person.principalId)).holderServer));
    expect(holders.sort()).toEqual(['eu', 'us']);
  });

  it('an account deleted after asking is not presented again', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    await db.user.update({ where: { id: alice.userId }, data: { deletedAt: new Date() } });
    expect(await pollRehomes(db)).toEqual({ asked: 0, done: 0 });
    expect(calls()).toBe(1);
  });

  it('the time the person asked is kept by the polls and by asking again', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    const first = (await row(alice.principalId)).rehomeRequestedAt;
    expect(first).toBeInstanceOf(Date);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await pollRehomes(db);
    await requestRehome(db, alice.userId);
    expect((await row(alice.principalId)).rehomeRequestedAt).toEqual(first);
  });

  it('a receipt replaced while the call is out is not answered as done', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const answer = await fake.fetch(input, init);
      if (String(input).includes('/v1/receipts/rehome')) await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: 'newer' } });
      return answer;
    }) as typeof fetch;
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: alice.receipt } });
    expect(await pollRehomes(db)).toEqual({ asked: 1, done: 0 });
    expect((await row(alice.principalId)).receipt).toBe('newer');
  });

  const issuedAnswer = (edit: (answer: Response) => Promise<Response> | Response) => {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const answer = await fake.fetch(input, init);
      return String(input).includes('/v1/receipts/rehome') ? edit(answer) : answer;
    }) as typeof fetch;
  };
  const forged = (receipt: string, claims: Record<string, unknown>) => {
    const [head, payload, signature] = receipt.split('.') as [string, string, string];
    const said = { ...(JSON.parse(Buffer.from(payload, 'base64url').toString()) as object), ...claims };
    return [head, Buffer.from(JSON.stringify(said)).toString('base64url'), signature].join('.');
  };

  it.each([
    ['issuer', { iss: 'https://elsewhere.test' }],
    ['kind', { kind: 'org' }],
    ['id', { sub: 'f'.repeat(32) }],
    ['name', { name: 'erin' }],
  ])('an issued receipt with another %s than the stored one is not stored', async (_what, claims) => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    // The registry's own new receipt, held back from the poll: it verifies, so only the comparison can refuse it.
    let issued = '';
    issuedAnswer(async (answer) => {
      issued = ((await answer.json()) as { receipt: string }).receipt;
      return new Response(JSON.stringify({ status: 'noted' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await pollRehomes(db);
    const directory = await refreshDirectory(db);
    // The stored side is only decoded, so it can be edited.
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: forged(alice.receipt, claims) } });
    expect(await takeIssued(db, directory, 'eu', await row(alice.principalId), issued)).toBe('mismatch');
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: alice.receipt } });
    expect(await takeIssued(db, directory, 'eu', await row(alice.principalId), issued)).toBe('stored');
  });

  it('an issued receipt held by another server is not stored, and is asked for again', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    // `us`'s own receipt: it verifies and says the same name and id, with another holder.
    issuedAnswer(() => new Response(JSON.stringify({ status: 'issued', receipt: alice.receipt }), { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(await requestRehome(db, alice.userId)).toEqual({ status: 'requested' });
    expect(await row(alice.principalId)).toMatchObject({ rehomeStatus: 'requested', holderServer: 'us' });
  });

  it('another host that stored it first makes this one answer done', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    issuedAnswer(async (answer) => {
      await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: 'theirs', holderServer: 'eu', hops: [] } });
      return answer;
    });
    expect(await requestRehome(db, alice.userId)).toEqual({ status: 'done' });
    expect((await row(alice.principalId)).receipt).toBe('theirs');
  });

  it('a status is not written on a receipt that replaced the one that was sent', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    issuedAnswer(async (answer) => {
      await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: 'newer' } });
      return answer;
    });
    await requestRehome(db, alice.userId);
    expect((await row(alice.principalId)).rehomeStatus).toBeNull();
  });

  it('a receipt replaced while the new one is being stored is waited for, not overwritten', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    let locked = () => undefined as void;
    let commit = () => undefined as void;
    const held = new Promise<void>((resolve) => { commit = resolve; });
    let replacing: Promise<unknown> = Promise.resolve();
    issuedAnswer(async (answer) => {
      const taken = new Promise<void>((resolve) => { locked = resolve; });
      replacing = db.$transaction(async (tx) => {
        await tx.registryReceipt.update({ where: { principalId: alice.principalId }, data: { receipt: 'newer' } });
        locked();
        await held;
      });
      await taken;
      return answer;
    });
    const polling = pollRehomes(db);
    await vi.waitFor(async () => {
      const [{ n }] = await db.$queryRaw<[{ n: bigint }]>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(Number(n)).toBeGreaterThan(0);
    }, { timeout: 5000, interval: 20 });
    commit();
    await replacing;
    expect(await polling).toEqual({ asked: 1, done: 0 });
    expect((await row(alice.principalId)).receipt).toBe('newer');
  });

  it.each([
    ['another receipt stored after the request, the columns left as they were', (request: Date) => ({ storedAt: new Date(request.getTime() + 60_000) })],
    ['no chain', () => ({ hops: [] })],
    ['a holder that is not revoked', () => ({ holderServer: 'ap' })],
    ['this server as holder', () => ({ holderServer: 'eu' })],
    ['a receipt that cannot be read', () => ({ receipt: 'broken' })],
  ])('the poll sends nothing and drops the request for %s', async (_what, change) => {
    await fake.addServer({ id: 'ap' });
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    const asked = (await row(alice.principalId)).rehomeRequestedAt!;
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: change(asked) });
    expect(await pollRehomes(db)).toEqual({ asked: 0, done: 0 });
    expect(await row(alice.principalId)).toMatchObject({ rehomeStatus: null, rehomeRequestedAt: null });
    expect(calls()).toBe(1);
  });

  it('the poll sends nothing for a row this server holds, even where the directory shows it revoked', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { holderServer: 'eu' } });
    fake.setServerState('eu', 'revoked');
    expect(await pollRehomes(db)).toEqual({ asked: 0, done: 0 });
    expect((await row(alice.principalId)).rehomeStatus).toBeNull();
    expect(calls()).toBe(1);
  });

  it('a receipt stored by a clock ahead of this one is still asked about', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { storedAt: new Date(Date.now() + 3_600_000) } });
    await requestRehome(db, alice.userId);
    expect(await pollRehomes(db)).toEqual({ asked: 1, done: 0 });
  });

  it('a first request is judged on a directory copy no older than a minute', async () => {
    const alice = await cameFromUs('alice');
    await refreshDirectory(db);
    revokeAndOpen();
    await db.$executeRaw`UPDATE registry_state SET directory_fetched_at = directory_fetched_at - interval '2 minutes'`;
    expect(await requestRehome(db, alice.userId)).toEqual({ status: 'requested' });
  });

  it('an hour of links does not use up the rehome requests', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    for (let i = 0; i < 10; i += 1) takeLinkSlot(alice.userId);
    expect(await asGraphql().Mutation.requestRehome!(null, {}, signedIn(alice.userId))).toBe('requested');
  });

  it('a new receipt under another name is not stored', async () => {
    const alice = await cameFromUs('alice');
    const other = await cameFromUs('erin');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('alice', 'eu', 'approve');
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const answer = await fake.fetch(input, init);
      if (!String(input).includes('/v1/receipts/rehome')) return answer;
      return new Response(JSON.stringify({ status: 'issued', receipt: other.receipt }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const errors = vi.spyOn(log, 'error').mockImplementation((() => undefined) as never);
    expect(await pollRehomes(db)).toEqual({ asked: 1, done: 0 });
    expect(errors).toHaveBeenCalledWith({ event: 'fed.rehome.mismatch', principalId: alice.principalId });
    expect((await row(alice.principalId)).receipt).toBe(alice.receipt);
  });

  it('needs the person on a fresh sign-in, and refuses the sixth request in an hour', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    await refreshDirectory(db);
    const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const ctx = (ageMs: number, extra: Record<string, unknown> = {}): Context =>
      ({ workerCredential: null, db, userId: alice.userId, roles: ['READER'], portalHumanUserId: alice.userId, login: { method: 'email', at: Date.now() - ageMs }, ...extra }) as unknown as Context;
    for (const refused of [ctx(11 * 60_000), ctx(0, { apiKeyId: 'key' }), ctx(0, { impersonation: { adminUserId: 'admin' } })]) {
      await expect(M.requestRehome!(null, {}, refused)).rejects.toThrow();
    }
    expect(calls()).toBe(0);
    for (let i = 0; i < 5; i += 1) expect(await M.requestRehome!(null, {}, ctx(0))).toBe('requested');
    await expect(M.requestRehome!(null, {}, ctx(0))).rejects.toMatchObject(refusedWith('RATE_LIMITED'));
    expect(calls()).toBe(5);
  });

  const asGraphql = () => resolvers as unknown as Record<'Query' | 'Mutation', Record<string, (...a: unknown[]) => Promise<unknown>>>;
  const signedIn = (userId: string): Context =>
    ({ workerCredential: null, db, userId, roles: ['READER'], portalHumanUserId: userId, login: { method: 'email', at: Date.now() } }) as unknown as Context;

  it.each([
    ['the chain was refused', 'REHOME_REFUSED', true],
    ['no run was open', 'REHOME_NOT_OPEN', false],
  ])('a request that reached the registry counts toward the five an hour: %s', async (_what, code, open) => {
    const alice = await cameFromUs('alice');
    fake.setServerState('us', 'revoked');
    if (open) {
      fake.openRehome('us');
      await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { hops: ['not.a.hop'] } });
    }
    const ask = () => asGraphql().Mutation.requestRehome!(null, {}, signedIn(alice.userId));
    for (let i = 0; i < 5; i += 1) await expect(ask()).rejects.toMatchObject(refusedWith(code));
    await expect(ask()).rejects.toMatchObject(refusedWith('RATE_LIMITED'));
    expect(calls()).toBe(5);
  });

  it('a request that sent nothing costs no slot', async () => {
    const alice = await cameFromUs('alice');
    const ask = () => asGraphql().Mutation.requestRehome!(null, {}, signedIn(alice.userId));
    for (let i = 0; i < 6; i += 1) await expect(ask()).rejects.toMatchObject(refusedWith('REHOME_NOT_NEEDED'));
    revokeAndOpen();
    await refreshDirectory(db);
    expect(await ask()).toBe('requested');
  });

  it('a directory that cannot be refreshed keeps the slot', async () => {
    const alice = await cameFromUs('alice');
    revokeAndOpen();
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/v1/directory')) throw new Error('the registry is down');
      return fake.fetch(input, init);
    }) as typeof fetch;
    const ask = () => asGraphql().Mutation.requestRehome!(null, {}, signedIn(alice.userId));
    for (let i = 0; i < 5; i += 1) await expect(ask()).rejects.not.toMatchObject(refusedWith('RATE_LIMITED'));
    await expect(ask()).rejects.toMatchObject(refusedWith('RATE_LIMITED'));
  });

  it('says whether this server is the home', async () => {
    const alice = await cameFromUs('alice');
    const state = () => asGraphql().Query.homeServerState!(null, {}, signedIn(alice.userId));
    expect(await state()).toEqual({ holderServer: 'us', holderIsThisServer: false, holderRevoked: false, rehome: 'none' });
    await db.registryReceipt.update({ where: { principalId: alice.principalId }, data: { holderServer: 'eu' } });
    expect(await state()).toMatchObject({ holderServer: 'eu', holderIsThisServer: true });
    await db.registryReceipt.delete({ where: { principalId: alice.principalId } });
    expect(await state()).toMatchObject({ holderServer: null, holderIsThisServer: false });
  });

  it('an island answers not revoked and refuses the request', async () => {
    const alice = await cameFromUs('alice');
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, undefined);
    setRegistryClientForTests(null);
    expect(await rehomeState(db, alice.userId)).toMatchObject({ holderRevoked: false });
    await expect(requestRehome(db, alice.userId)).rejects.toMatchObject(refusedWith('ISLAND'));
  });

  it('no name, identity id, receipt or hop is in a log line', async () => {
    const lines: unknown[] = [];
    for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(((entry: unknown) => { lines.push(entry); }) as never);
    const alice = await cameFromUs('zelda');
    revokeAndOpen();
    await requestRehome(db, alice.userId);
    fake.settleRehome('zelda', 'eu', 'approve');
    await pollRehomes(db);
    const said = JSON.stringify(lines);
    expect(said).toContain('fed.rehome.requested');
    for (const secret of ['zelda', alice.sub, alice.receipt.split('.')[1]!]) expect(said).not.toContain(secret);
  });
});
