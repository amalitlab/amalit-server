/**
 * amalit-server#9868 (follow-ups of #9614, part of #1793): the nine WRITES calls a host's poller makes on a timer are charged,
 * count-only, once each, and counting them costs the database nothing while the class is LOG_ONLY.
 *
 * - Each of the nine adds one to the person's WRITES count-only counter through the table, and each is wrapped by the GraphQL charge.
 * - The cost, measured before the rows were charged (the method and figures are on the pull request): 41 callers of one person
 *   making 1 107 calls in memory ran no transaction and no statement and left no lock waiter; counted exactly, the same calls take
 *   1.1 to 1.3 transactions each and queue on the person's lock. The case below pins the first: a counted call does no database work.
 * - A call stays served: count-only never refuses, also with the class ENFORCING and the limit at one.
 * - The WRITES class fails open with memory counting on (#9614 acceptance 6): a process that has not read the policy counts exactly
 *   and, with the store unreachable, serves the call; a flush that fails keeps the counts and serves the calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { assertRateReadiness, startRateMemoryCounting } from '../modules/auth/lib/rateLimit/index.js';
import type { RateMemoryStore } from '../modules/auth/lib/rateLimit/memoryCounts.js';
import { resolvers } from './api/graphql/schema/resolvers.js';
import { RATE_CLASS_TABLE, rateKey } from './rateClassTable.js';
import { chargeClass, withRootFieldClassCharge } from './rateClassCharge.js';

const TIMER_CALLED = ['acknowledgeDeliveryBatches', 'acknowledgeWakes', 'collectHostOperations', 'recordHostSweepRun', 'registerHost',
  'reportHostOperation', 'reportHostSessionModel', 'setHostWorkerAvailability', 'setHostWorkerTerminals'] as const;
const COUNTED = 'WRITES:count';

let userId = '';
/** One call as the GraphQL entrance makes it: its own request context, the object its admissions queue on. */
const call = (name: string) => {
  const ctx = { userId, roles: ['ADMIN'], workerCredential: null, db } as never;
  return chargeClass(ctx, ctx, 'Mutation', name);
};
/** What the limiter counted for the person: the largest `used` of the count-only rows. */
async function used(): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: COUNTED, dimension: 'principal' } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}

beforeEach(async () => {
  await cleanDb(db);
  await assertRateReadiness(db);
  userId = (await db.user.create({ data: { githubId: 986801, githubUsername: 'rate-class-9868', roles: ['ADMIN'] } })).id;
  await withinOneRateWindow(db, 'WRITES');
}, RATE_WINDOW_TEST_TIMEOUT_MS);
afterEach(() => { vi.restoreAllMocks(); });

describe('#9868 the nine calls made on a timer are charged', () => {
  it.each(TIMER_CALLED)('%s adds one to the person\'s count-only WRITES counter', async (name) => {
    await call(name);
    expect(await used()).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it.each(TIMER_CALLED)('%s, called by a host with its App key and no person, is counted on the App and the key, and served', async (name) => {
    // The host poller's real caller: an App key (`hostKeyEntry` refuses anything else), so no userId, a principal APP:<id> and a key APP_KEY:<id>.
    const ctx = { appId: 'app-9868', appKeyId: 'key-9868', roles: [], workerCredential: null, db } as never;
    await expect(chargeClass(ctx, ctx, 'Mutation', name)).resolves.toBeUndefined();
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: COUNTED } });
    expect(rows.map((r) => [r.dimension, Number(r.used)]).sort()).toEqual([['key', 1], ['principal', 1]]);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('each is a count-only WRITES row and each GraphQL field is wrapped by the charge', () => {
    const raw = resolvers as unknown as { Mutation: Record<string, unknown> };
    const wrapped = withRootFieldClassCharge(raw);
    for (const name of TIMER_CALLED) {
      expect(RATE_CLASS_TABLE.get(rateKey('Mutation', name)), name).toEqual({ status: 'charged', fieldClass: 'WRITES', countOnly: true });
      expect(raw.Mutation[name], name).toBeDefined();
      expect(wrapped.Mutation[name], name).not.toBe(raw.Mutation[name]);
    }
  });
});

describe('#9868 what counting them costs, with memory counting on and the class LOG_ONLY', () => {
  it('41 callers of one person making every one of the nine, three times, run no transaction and no statement, and the flush writes one row with every unit', async () => {
    const memory = await startRateMemoryCounting(db);
    try {
      const transaction = vi.spyOn(db, '$transaction');
      const raw = vi.spyOn(db, '$queryRaw');
      const exec = vi.spyOn(db, '$executeRaw');
      await Promise.all(Array.from({ length: 41 }, async () => {
        for (let round = 0; round < 3; round++) for (const name of TIMER_CALLED) await call(name);
      }));
      expect([transaction.mock.calls.length, raw.mock.calls.length, exec.mock.calls.length], 'database work done by 1 107 counted calls').toEqual([0, 0, 0]);
      vi.restoreAllMocks();
      expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'WRITES' } } }), 'nothing is written before the flush').toBe(0);
      await memory.flushNow();
      expect(await used()).toBe(41 * 3 * TIMER_CALLED.length);
      expect(await db.rateLimitBucket.count({ where: { fieldClass: COUNTED } }), 'one row for the person, whatever the number of calls').toBe(1);
    } finally {
      await memory.stop();
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9868 the calls stay served', () => {
  it('with the class ENFORCING and the limit at one, 41 callers making every one of the nine are all served and all counted', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'WRITES' }, data: { principalLimit: 1, keyLimit: 1, ipLimit: 1, enforcementMode: 'ENFORCING' } });
    const served = await Promise.all(Array.from({ length: 41 }, async () => {
      for (const name of TIMER_CALLED) await expect(call(name), name).resolves.toBeUndefined();
      return true;
    }));
    expect(served).toHaveLength(41);
    expect(await used()).toBe(41 * TIMER_CALLED.length);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9868 the WRITES class fails open with memory counting on (#9614 acceptance 6)', () => {
  /** A store as seen from a process whose database cannot be reached: it has read no policy. */
  const unreachable: RateMemoryStore = { readPolicies: async () => null, write: async () => { throw new Error('store unavailable'); } };

  it('a process that has read no policy counts exactly; with the policy read failing the call is served and nothing is counted', async () => {
    const memory = await startRateMemoryCounting(db, { store: unreachable });
    try {
      const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
      const seen = { failed: 0 };
      vi.spyOn(db, '$transaction').mockImplementation(((first: unknown, ...rest: unknown[]) => {
        if (typeof first !== 'function') return real(first, ...rest);
        return real((tx: object) => first(new Proxy(tx, {
          get(target, prop) {
            if (prop === 'rateLimitPolicy') return { findUnique: () => { seen.failed += 1; return Promise.reject(Object.assign(new Error('connection lost'), { code: 'P1001' })); } };
            const value = Reflect.get(target, prop) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })), ...rest);
      }) as never);
      for (const name of TIMER_CALLED) await expect(call(name), name).resolves.toBeUndefined();
      expect(seen.failed, 'each call took the exact path and met the unreadable store').toBe(TIMER_CALLED.length);
      vi.restoreAllMocks();
      expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'WRITES' } } })).toBe(0);
    } finally {
      await memory.stop().catch(() => undefined);
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a flush that fails keeps the counts, serves the calls, and the next flush writes them', async () => {
    let writes = 0;
    const units: bigint[] = [];
    const policy = { mode: 'LOG_ONLY' as const, principalLimit: 1, keyLimit: 1, ipLimit: 1 };
    const store: RateMemoryStore = {
      readPolicies: async () => ({ policies: new Map([['WRITES', policy]]), clockOffsetMs: 0 }),
      write: async (batch) => {
        writes += 1;
        units.push(batch.reduce((sum, c) => sum + c.units, 0n));
        if (writes === 1) throw new Error('write failed');
      },
    };
    const memory = await startRateMemoryCounting(db, { store });
    try {
      for (const name of TIMER_CALLED) await expect(call(name), name).resolves.toBeUndefined();
      await memory.flushNow().catch(() => undefined);
      expect(writes, 'the first flush failed').toBe(1);
      await memory.flushNow();
      expect(writes, 'the second flush wrote what the first kept').toBe(2);
      // The principal dimension alone carries the nine units; the batch of the failed write and the next one hold the same.
      expect(units[1], 'the units the second flush wrote').toBe(units[0]);
      expect(units[1]! >= BigInt(TIMER_CALLED.length), 'at least the nine units of the nine calls').toBe(true);
    } finally {
      await memory.stop().catch(() => undefined);
    }
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
