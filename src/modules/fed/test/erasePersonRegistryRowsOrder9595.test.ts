/**
 * amalit-server#9595 (3), from #9399: `erasePersonRegistryRows` deletes the open claims BEFORE the receipt. `reportRoot` stores the
 * receipt and deletes the claim row in one transaction (ReadCommitted); an erasure that ran between those two statements, receipt
 * first, left a receipt behind for a deleted account. With the claims first the erasure holds the claim row, so a report either
 * waits for it (then its claim delete fails with P2025 and its receipt rolls back) or finished first (then the receipt is visible
 * to the erasure's delete).
 *
 * Each case runs the erasure on its own ReadCommitted transaction (the isolation that shows the race; `deleteUser`'s SERIALIZABLE
 * retry also closes it) and pauses it between its two deletes with a wrapper over the transaction.
 */
import { FakeRegistry } from '@amalit/registry-client/fake';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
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

/**
 * Runs the erasure on a transaction that stops after its FIRST delete of a receipt or a claim row, until `release()`. `paused` settles
 * when it stopped; `done` when the transaction committed.
 */
function pausedErasure(userId: string, principalId: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let stopped!: () => void;
  const paused = new Promise<void>((resolve) => { stopped = resolve; });
  let first = true;
  const pauseAfter = <T extends { deleteMany: (args: never) => Promise<unknown> }>(model: T): T => new Proxy(model, {
    get(target, key) {
      if (key !== 'deleteMany') return Reflect.get(target, key);
      return async (args: never) => {
        const result = await target.deleteMany(args);
        if (first) { first = false; stopped(); await gate; }
        return result;
      };
    },
  });
  const done = db.$transaction(async (tx) => {
    const wrapped = new Proxy(tx, {
      get(target, key) {
        if (key === 'registryReceipt') return pauseAfter(target.registryReceipt);
        if (key === 'registryClaim') return pauseAfter(target.registryClaim);
        return Reflect.get(target, key);
      },
    }) as Prisma.TransactionClient;
    return erasePersonRegistryRows(wrapped, userId, principalId, null);
  }, { timeout: 30_000 });
  return { paused, release, done };
}

describe('#9595 (3) the erasure and a report that is on the wire', () => {
  it('a report that runs between the erasure\'s two deletes leaves no receipt, and its claim delete fails with P2025', async () => {
    const { who, reservation } = await openClaimFor('e9595-a');
    const erasure = pausedErasure(who.id, who.principalId);
    await erasure.paused;
    // The report reads the claim (still committed), stores the receipt, and waits at its claim delete for the erasure's lock.
    const report = reportRoot(db, reservation).then(() => null, (e: unknown) => e as { code?: string });
    await new Promise((r) => setTimeout(r, 500));
    erasure.release();
    await erasure.done;
    const failure = await report;
    expect(failure?.code).toBe('P2025');
    expect(await db.registryReceipt.count({ where: { principalId: who.principalId } })).toBe(0);
    expect(await db.registryClaim.count({ where: { principalId: who.principalId } })).toBe(0);
  }, 40_000);

  it('a report that finished before the erasure\'s claim delete has its receipt removed by the erasure', async () => {
    const { who, reservation } = await openClaimFor('e9595-b');
    // The report's own two statements, as `reportRoot` runs them, held open by hand: the claim row is locked by its delete.
    let commit!: () => void;
    const commitGate = new Promise<void>((resolve) => { commit = resolve; });
    let held!: () => void;
    const heldReport = new Promise<void>((resolve) => { held = resolve; });
    const report = db.$transaction(async (tx) => {
      await tx.registryReceipt.create({ data: { principalId: who.principalId, receipt: 'r', hops: [], holderServer: 'eu' } });
      await tx.registryClaim.deleteMany({ where: { reservation: reservation.token } });
      held();
      await commitGate;
    }, { timeout: 30_000 });
    await heldReport;
    const erasure = db.$transaction((tx) => erasePersonRegistryRows(tx, who.id, who.principalId, null), { timeout: 30_000 });
    await new Promise((r) => setTimeout(r, 500));
    commit();
    await report;
    await erasure;
    expect(await db.registryReceipt.count({ where: { principalId: who.principalId } })).toBe(0);
    expect(await db.registryClaim.count({ where: { principalId: who.principalId } })).toBe(0);
  }, 40_000);
});
