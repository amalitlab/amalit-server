/**
 * amalit-server#9595 (3), from #9399: `erasePersonRegistryRows` deletes the open claims BEFORE the receipt. `reportRoot` stores the
 * receipt and deletes the claim row in one transaction (ReadCommitted); an erasure that ran between those two statements, receipt
 * first, left a receipt behind for a deleted account. With the claims first the erasure holds the claim row, so a report either
 * waits for it (since #8927 the report locks the claim row before it stores anything, so it finds the row gone and stores no receipt: 'gone', not an error; before, its claim delete failed with P2025 and its receipt rolled back) or finished first (then the receipt is visible
 * to the erasure's delete).
 *
 * Each case runs the erasure on its own ReadCommitted transaction (the isolation that shows the race; `deleteUser`'s SERIALIZABLE
 * retry also closes it) and pauses it between its two deletes with a wrapper over the transaction.
 *
 * amalit-server#9757 (from #9597's deferred findings) adds two pauses: (1) after the gone-name receipt read, which must come after the
 * claim delete, or a report committing between them has its receipt deleted with no name recorded; (2) just before the claim delete,
 * where a report may finish after the `hadReceipt` count the code took before #9757: `hadReceipt` answers from the receipt the erasure read and removed, not from that count.
 */
import { FakeRegistry } from '@amalit/registry-client/fake';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../shared/test/lockWait.js';
import { reserveRootClaim } from '../../auth/lib/registry/claimedRoot.js';
import { erasePersonRegistryRows } from '../lib/erasePersonRegistryRows.js';
import { getRegistryClient, setRegistryClientForTests } from '../lib/registryClient.js';
import { reportRoot } from '../lib/rootClaims.js';
import { fillFedSlots } from '../fill.js';
import { account } from './registryAccountFixture.js';

const realFetch = globalThis.fetch;
let fake: FakeRegistry;

beforeEach(async () => {
  await cleanDb(db);
  fake = new FakeRegistry();
  const { privateJwk, kid } = await fake.addServer({ id: 'eu' });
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
  setRegistryClientForTests(null);
  fillFedSlots();
});

/** A reservation the registry confirmed, the open claim row a sign-up wrote for it, and the account it names. */
async function openClaimFor(handle: string) {
  const who = await account(handle);
  const claim = await reserveRootClaim(handle);
  await getRegistryClient()!.confirm({ reservation: claim.reservation!.token, kind: 'user' });
  await db.registryClaim.create({ data: { reservation: claim.reservation!.token, name: handle, kind: 'user', principalId: who.principalId } });
  return { who, reservation: claim.reservation! };
}

/** Where the erasure stops: after the call has answered, or (`before`) before it is sent. */
type Stop = { model: 'registryReceipt' | 'registryClaim'; method: 'deleteMany' | 'findUnique'; before?: true };
/** The default stop: the erasure's FIRST delete of a receipt or a claim row. */
const FIRST_DELETE: Stop[] = [{ model: 'registryReceipt', method: 'deleteMany' }, { model: 'registryClaim', method: 'deleteMany' }];

/**
 * Runs the erasure on a transaction that stops at the first call of any of `stops` (by default after its FIRST delete of a receipt or
 * a claim row, once that call has answered), until `release()`. `paused` settles with the transaction's backend pid when it stopped
 * (#9666: the lock holder a racing statement waits behind); `done` with the erasure's answer when it committed.
 */
function pausedErasure(userId: string, principalId: string, stops: Stop[] = FIRST_DELETE) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let stopped!: (pid: number) => void;
  const paused = new Promise<number>((resolve) => { stopped = resolve; });
  let first = true;
  let pid = 0;
  const stop = async () => { if (first) { first = false; stopped(pid); await gate; } };
  const pauseAt = <T extends object>(model: T, at: Stop[]): T => new Proxy(model, {
    get(target, key) {
      const real = Reflect.get(target, key) as unknown;
      const here = at.find((s) => s.method === key);
      if (!here || typeof real !== 'function') return real;
      return async (args: never) => {
        if (here.before) await stop();
        const result: unknown = await (real as (a: never) => Promise<unknown>).call(target, args);
        if (!here.before) await stop();
        return result;
      };
    },
  });
  const methodsOf = (model: Stop['model']) => stops.filter((s) => s.model === model);
  const done = db.$transaction(async (tx) => {
    pid = await backendPid(tx);
    const wrapped = new Proxy(tx, {
      get(target, key) {
        if (key === 'registryReceipt') return pauseAt(target.registryReceipt, methodsOf('registryReceipt'));
        if (key === 'registryClaim') return pauseAt(target.registryClaim, methodsOf('registryClaim'));
        return Reflect.get(target, key);
      },
    }) as Prisma.TransactionClient;
    return erasePersonRegistryRows(wrapped, userId, principalId, null);
  }, { timeout: 30_000 });
  return { paused, release, done };
}

describe('#9595 (3) the erasure and a report that is on the wire', () => {
  it('a report that runs between the erasure\'s two deletes waits for the claim lock, finds the row gone and stores no receipt', async () => {
    const { who, reservation } = await openClaimFor('e9595-a');
    const erasure = pausedErasure(who.id, who.principalId);
    const erasurePid = await erasure.paused;
    // The report reads the claim (still committed) and waits at its `FOR UPDATE` of the claim row for the erasure's lock (#8927).
    const report = reportRoot(db, reservation).then(() => null, (e: unknown) => e as { code?: string });
    // #9666: released only once the report waits behind the erasure (no fixed sleep): a report that never waits fails here, loudly.
    // BLIND P3 on #9671: the erasure is released whether or not the wait succeeds, and both transactions end before the test does, so a
    // failed wait cannot leave one open holding its locks into the next test's cleanDb.
    let failure: { code?: string } | null;
    try {
      await waitForLockWaitersBlockedBy(db, erasurePid);
    } finally {
      erasure.release();
      [, failure] = await Promise.all([erasure.done.catch(() => undefined), report]);
    }
    await erasure.done;
    // The row is gone when the lock is granted: nothing is stored and nothing fails (a P2025 here would mean the lock is gone again).
    expect(failure).toBeNull();
    expect(await db.registryReceipt.count({ where: { principalId: who.principalId } })).toBe(0);
    expect(await db.registryClaim.count({ where: { principalId: who.principalId } })).toBe(0);
  }, 40_000);

  it('a report that finished before the erasure\'s claim delete has its receipt removed by the erasure', async () => {
    const { who, reservation } = await openClaimFor('e9595-b');
    // The report's own two statements, as `reportRoot` runs them, held open by hand: the claim row is locked by its delete.
    let commit!: () => void;
    const commitGate = new Promise<void>((resolve) => { commit = resolve; });
    let held!: (pid: number) => void;
    const heldReport = new Promise<number>((resolve) => { held = resolve; });
    const report = db.$transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.registryReceipt.create({ data: { principalId: who.principalId, receipt: 'r', hops: [], holderServer: 'eu' } });
      await tx.registryClaim.deleteMany({ where: { reservation: reservation.token } });
      held(pid);
      await commitGate;
    }, { timeout: 30_000 });
    const reportPid = await heldReport;
    const erasure = db.$transaction((tx) => erasePersonRegistryRows(tx, who.id, who.principalId, null), { timeout: 30_000 });
    // #9666: the report commits only once the erasure waits behind it.
    try {
      await waitForLockWaitersBlockedBy(db, reportPid);
    } finally {
      commit();
      await Promise.allSettled([report, erasure]);
    }
    await report;
    await erasure;
    expect(await db.registryReceipt.count({ where: { principalId: who.principalId } })).toBe(0);
    expect(await db.registryClaim.count({ where: { principalId: who.principalId } })).toBe(0);
  }, 40_000);
});

describe('#9757 the gone name and `hadReceipt` against a report on the wire', () => {
  const goneNames = async () => (await db.registryGoneName.findMany({ orderBy: { name: 'asc' } })).map((r) => r.name);

  it('(1) the gone-name read comes after the claim delete: a report cannot commit between them, so no receipt goes unrecorded', async () => {
    const { who, reservation } = await openClaimFor('e9757-a');
    // Stopped once the receipt read has answered (no receipt yet). The claim row is already deleted and locked, so the report waits.
    // With the read moved above the claim delete, the report commits here unhindered, and the erasure then deletes its receipt
    // without the name: the wait below fails loudly.
    const erasure = pausedErasure(who.id, who.principalId, [{ model: 'registryReceipt', method: 'findUnique' }]);
    const erasurePid = await erasure.paused;
    const report = reportRoot(db, reservation).then(() => null, (e: unknown) => e as { code?: string });
    let failure: { code?: string } | null;
    try {
      await waitForLockWaitersBlockedBy(db, erasurePid);
    } finally {
      erasure.release();
      [, failure] = await Promise.all([erasure.done.catch(() => undefined), report]);
    }
    await erasure.done;
    // How the waiting report ends is reportRoot's business, not this pin's: before #8927 (PR #9575) its claim delete fails with P2025
    // and its receipt rolls back; after it, it locks the claim row first, finds it gone and stores nothing. Either way it stored no
    // receipt (SECURITY P3 on #9779).
    expect(failure === null || failure.code === 'P2025').toBe(true);
    expect(await db.registryReceipt.count({ where: { principalId: who.principalId } })).toBe(0);
    // No receipt was ever committed, so none was removed unrecorded: nothing was held, and no name is recorded.
    expect(await goneNames()).toEqual([]);
  }, 40_000);

  it('(2) a report that finishes just before the claim delete: `hadReceipt` is true, the name is kept', async () => {
    const { who, reservation } = await openClaimFor('e9757-b');
    // Stopped just before the claim delete is sent. The code before #9757 had counted the receipt by then (0); no row lock is held
    // yet, so the whole report commits in this gap.
    const erasure = pausedErasure(who.id, who.principalId, [{ model: 'registryClaim', method: 'deleteMany', before: true }]);
    await erasure.paused;
    try {
      await reportRoot(db, reservation);
    } finally {
      erasure.release();
    }
    const answer = await erasure.done;
    // The erasure read this receipt, recorded its name and deleted it: it had one. The count said 0.
    expect(answer).toEqual({ linkedServers: [], hadReceipt: true });
    expect(await db.registryReceipt.count({ where: { principalId: who.principalId } })).toBe(0);
    expect(await goneNames()).toEqual(['e9757-b']);
  }, 40_000);
});
