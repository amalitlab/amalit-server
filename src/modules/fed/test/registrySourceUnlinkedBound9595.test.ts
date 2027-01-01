/**
 * amalit-server#9595 (1), from #9399: `registrySourceUnlinked` asks twice on purpose, once on the merge's transaction and once on a
 * fresh connection (a SERIALIZABLE merge keeps the snapshot it took before it waited for its locks). The second connection is taken
 * from the same pool the transaction holds one of, so a starved pool must refuse the merge and never stall it: the acquire is bounded
 * and a wait that ends, or any error of the fresh read, answers `false` ('linked', fail closed).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { joinRegistry } from './joinRegistry.js';
import { account, HERE } from './registryAccountFixture.js';
import { FRESH_READ_BOUND_MS, registrySourceUnlinked } from '../lib/registrySourceUnlinked.js';

// The pool's own wait (`pool_timeout`) is longer than the bound, so an unbounded wait shows as an overrun, not as a Prisma error.
const POOL_TIMEOUT_SECONDS = 20;

function poolOfOne(): PrismaClient {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('connection_limit', '1');
  url.searchParams.set('pool_timeout', String(POOL_TIMEOUT_SECONDS));
  return new PrismaClient({ datasourceUrl: url.toString() });
}

const small = poolOfOne();
afterAll(() => small.$disconnect());
// #9733: the last test's registry rows would stay in this worker's database for the next file (a server started there refuses to boot).
afterAll(async () => { await cleanDb(db); });

beforeEach(async () => { await cleanDb(db); await joinRegistry(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('#9595 (1) the fresh read is bounded and fails closed', () => {
  it('an unlinked account, asked on the only connection of a pool of one, answers false when the bound ends the wait', async () => {
    const a = await account('b9595-a', { identity: 1, holder: HERE });
    // #9666: the signals, not a wall-clock window. The bound's own timer is marked when it fires, and the fresh read (on the same pool of
    // one, so it waits for the connection the transaction holds) is marked when it settles: the answer must come with the first and before
    // the second.
    let boundFired = false;
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
      realSetTimeout((...args: unknown[]) => { if (ms === FRESH_READ_BOUND_MS) boundFired = true; fn(...args); }, ms, ...(rest as []))) as typeof setTimeout);
    let freshCalled = false;
    let freshSettled = false;
    const fresh = new Proxy(small, {
      get(target, key) {
        if (key !== 'user') return Reflect.get(target, key);
        return { findUnique: (args: never) => { freshCalled = true; return target.user.findUnique(args).finally(() => { freshSettled = true; }); } };
      },
    });
    const started = Date.now();
    let answer: boolean;
    let settledAtAnswer: boolean;
    try {
      answer = await small.$transaction(async (tx) => {
        const unlinked = await registrySourceUnlinked(tx, a.id, a.identityId!, fresh);
        settledAtAnswer = freshSettled;
        return unlinked;
      }, { timeout: 30_000 });
    } finally {
      spy.mockRestore();
    }
    expect(answer).toBe(false);
    expect(boundFired).toBe(true);
    // BLIND P3 on #9671: the fresh read went through this proxy, so "not settled at the answer" is about that read and not vacuous.
    expect(freshCalled).toBe(true);
    expect(settledAtAnswer!).toBe(false);
    // Only a ceiling, far from any load: the pool's own wait (20 s) did not decide it.
    expect(Date.now() - started).toBeLessThan(POOL_TIMEOUT_SECONDS * 1000);
  }, 40_000);

  it('the same account on a pool with a spare connection answers true, so the bound is the only reason for the false above', async () => {
    const a = await account('b9595-b', { identity: 2, holder: HERE });
    expect(await db.$transaction((tx) => registrySourceUnlinked(tx, a.id, a.identityId!, db))).toBe(true);
  });

  it('an error of the fresh read answers false', async () => {
    const a = await account('b9595-c', { identity: 3, holder: HERE });
    const broken = { user: { findUnique: async () => { throw new Error('connection reset'); } } } as unknown as PrismaClient;
    expect(await db.$transaction((tx) => registrySourceUnlinked(tx, a.id, a.identityId!, broken))).toBe(false);
  });
});
