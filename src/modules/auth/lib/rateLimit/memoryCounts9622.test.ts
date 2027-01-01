/**
 * amalit-server#9622: while FAN_OUT_READS, WRITES or OTHER_READS is LOG_ONLY, a charged call is counted in memory (no database
 * statement) and the counts are added to the shared bucket rows every interval; ENFORCING counts exactly as before. Acceptance 1-7
 * and Xabat's conditions (key rotation between writes, the mode flip under load, readiness and the timer, the memory bound).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../../shared/test/rateWindow.js';
import type { FieldClass } from './config.js';
import {
  admitRate, admitOperationRate, assertRateReadiness, checkRateConfiguration, configFence, rateMemoryStore, startRateMemoryCounting,
  RateConfigurationError, type RateMemoryHandle,
} from './index.js';
import { beginRateKeyOverlap } from './lifecycle.js';
import {
  RATE_MEMORY_BATCH_SIZE, RATE_MEMORY_FLUSH_MS_DEFAULT, RATE_MEMORY_MAX_ENTRIES_DEFAULT, RATE_MEMORY_SETTINGS_REFUSAL, RateMemoryCounter,
  rateAlias, readRateMemorySettings, type RateMemorySettings, type RateMemoryStore,
} from './memoryCounts.js';

const OLD = '1'.repeat(64);
const NEW = '2'.repeat(64);
const ring = { current: 'old', keys: { old: OLD } };
const ring2 = { current: 'old', keys: { old: OLD, new: NEW } };
const who = { principal: 'USER:m9622', key: 'USER_KEY:m9622', ip: '192.0.2.22', internal: false };
/** A long interval: a test writes with flushNow, the timer never fires inside it. */
const SETTINGS: RateMemorySettings = { intervalMs: 60_000, maxEntries: 1000, batchSize: RATE_MEMORY_BATCH_SIZE };

let handles: RateMemoryHandle[] = [];
async function start(options: Parameters<typeof startRateMemoryCounting>[1] = {}): Promise<RateMemoryHandle> {
  const h = await startRateMemoryCounting(db, { settings: SETTINGS, ...options });
  handles.push(h);
  return h;
}
async function setPolicy(fieldClass: FieldClass, data: { enforcementMode?: 'LOG_ONLY' | 'ENFORCING'; principalLimit?: number; keyLimit?: number; ipLimit?: number }) {
  await db.rateLimitPolicy.update({ where: { fieldClass }, data });
}
/** used per dimension, with every alias row of a dimension holding the same number. */
async function usedBy(bucketClass: string): Promise<Record<string, number>> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass } });
  const out: Record<string, number> = {};
  for (const r of rows) {
    const n = Number(r.used);
    if (out[r.dimension] !== undefined && out[r.dimension] !== n) throw new Error(`aliases of ${r.dimension} differ: ${out[r.dimension]} and ${n}`);
    out[r.dimension] = n;
  }
  return out;
}
const unavailable = () => Object.assign(new Error('synthetic: database unreachable'), { code: 'P1001' });

beforeEach(async () => {
  vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring));
  await cleanDb(db);
  await assertRateReadiness(db);
});
afterEach(async () => {
  for (const h of handles) await h.stop().catch(() => undefined);
  handles = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
// As rateWindow3074: the manifest written under this file's keyring must not outlive the file.
afterAll(async () => { await cleanDb(db); });

describe('#9622 settings', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('defaults, and refuses a value out of range or not a whole number without echoing it', () => {
    expect(readRateMemorySettings({})).toEqual({ intervalMs: RATE_MEMORY_FLUSH_MS_DEFAULT, maxEntries: RATE_MEMORY_MAX_ENTRIES_DEFAULT, batchSize: RATE_MEMORY_BATCH_SIZE });
    expect(readRateMemorySettings({ RATE_LIMIT_MEMORY_FLUSH_MS: '250', RATE_LIMIT_MEMORY_MAX_ENTRIES: '7' })).toMatchObject({ intervalMs: 250, maxEntries: 7 });
    for (const env of [{ RATE_LIMIT_MEMORY_FLUSH_MS: '99' }, { RATE_LIMIT_MEMORY_FLUSH_MS: '60001' }, { RATE_LIMIT_MEMORY_FLUSH_MS: '5s' }, { RATE_LIMIT_MEMORY_FLUSH_MS: '' },
      { RATE_LIMIT_MEMORY_MAX_ENTRIES: '0' }, { RATE_LIMIT_MEMORY_MAX_ENTRIES: '-1' }, { RATE_LIMIT_MEMORY_MAX_ENTRIES: 'secret-ish' }]) {
      let thrown: unknown;
      try { readRateMemorySettings(env); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(RateConfigurationError);
      expect((thrown as Error).message).toBe(RATE_MEMORY_SETTINGS_REFUSAL);
    }
  });
});

describe('#9622 LOG_ONLY: counted in memory', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('acceptance 1: a charged call of each busy class runs no database statement, and nothing is written before the interval', async () => {
    const h = await start();
    const tx = vi.spyOn(db, '$transaction');
    for (const c of ['FAN_OUT_READS', 'WRITES', 'OTHER_READS'] as const) {
      await expect(admitRate(db, c, who)).resolves.toEqual({ admitted: true, retryAfterSeconds: 0, fieldClass: c });
    }
    expect(tx).not.toHaveBeenCalled();
    expect(await db.rateLimitBucket.count()).toBe(0);
    expect(h.counter.size).toBe(9);
  });

  it('acceptance 2: after the write each count equals the calls, by principal, key and address, weighted calls at their weight', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const h = await start();
    for (let i = 0; i < 4; i++) await admitRate(db, 'FAN_OUT_READS', who);
    await admitRate(db, 'FAN_OUT_READS', who, 5);
    await admitRate(db, 'FAN_OUT_READS', { principal: who.principal, internal: false }, 2);
    await admitRate(db, 'FAN_OUT_READS', who, 1, true);
    expect(await h.flushNow()).toBeGreaterThan(0);
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 11, key: 9, ip: 9 });
    expect(await usedBy('FAN_OUT_READS:count')).toEqual({ principal: 1, key: 1, ip: 1 });
    const subjects = (await db.rateLimitBucket.findMany({ where: { fieldClass: 'FAN_OUT_READS', dimension: 'principal' } })).map(r => r.subject);
    expect(subjects).toEqual([rateAlias('old', Buffer.from(OLD, 'hex'), 'FAN_OUT_READS', 'principal', who.principal)]);
  });

  it('acceptance 2: two processes and the exact path add up, also when their writes run at once', async () => {
    await withinOneRateWindow(db, 'WRITES');
    await admitRate(db, 'WRITES', who); // no counter registered: exact, as today
    const keys = new Map([['old', Buffer.from(OLD, 'hex')]]);
    const a = new RateMemoryCounter(rateMemoryStore(db), SETTINGS);
    const b = new RateMemoryCounter(rateMemoryStore(db), SETTINGS);
    await Promise.all([a.tick(), b.tick()]);
    for (let i = 0; i < 7; i++) expect(a.count('WRITES', who, 1n, false, keys)).toBe(true);
    for (let i = 0; i < 5; i++) expect(b.count('WRITES', who, 2n, false, keys)).toBe(true);
    await Promise.all([a.tick(), b.tick()]);
    expect(await usedBy('WRITES')).toEqual({ principal: 18, key: 18, ip: 18 });
  });

  it('each alias of one operation is charged on the memory path too (#9611 acceptance 3)', async () => {
    await withinOneRateWindow(db, 'OTHER_READS');
    const h = await start();
    const operation = {};
    await Promise.all([1, 2, 3].map(() => admitOperationRate(operation, db, 'OTHER_READS', who)));
    await h.flushNow();
    expect(await usedBy('OTHER_READS')).toEqual({ principal: 3, key: 3, ip: 3 });
  });

  it('acceptance 3: the stop writes what memory holds, and a call after it is counted exactly', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const h = await start();
    await admitRate(db, 'FAN_OUT_READS', who);
    await admitRate(db, 'FAN_OUT_READS', who);
    expect(await db.rateLimitBucket.count()).toBe(0);
    await h.stop();
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 2, key: 2, ip: 2 });
    await admitRate(db, 'FAN_OUT_READS', who);
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 3, key: 3, ip: 3 });
  });

  it('acceptance 6: a call near the end of a window counts in that window, on the database clock', async () => {
    const base = 1_900_000_020_000; // a window boundary
    let now = base - 1;
    const real = rateMemoryStore(db);
    let offset = 0;
    const store: RateMemoryStore = { readPolicies: async () => ({ ...(await real.readPolicies())!, clockOffsetMs: offset }), write: real.write };
    const h = await start({ store, clock: () => now });
    await admitRate(db, 'FAN_OUT_READS', { principal: 'USER:edge', internal: false });
    now = base + 10;
    await admitRate(db, 'FAN_OUT_READS', { principal: 'USER:edge', internal: false });
    // This clock is 5 s behind the database: a call at base - 1 s on it is made in the next window.
    offset = 5000;
    await h.flushNow();
    now = base - 1000;
    await admitRate(db, 'FAN_OUT_READS', { principal: 'USER:edge', internal: false });
    await h.flushNow();
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'FAN_OUT_READS' }, orderBy: { windowStart: 'asc' } });
    expect(rows.map(r => [r.windowStart.getTime(), Number(r.used)])).toEqual([[base - 60_000, 1], [base, 2]]);
  });
});

describe('#9622 ENFORCING: exact, as today', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('acceptance 5: refuses at the limit call by call, and two racing for the last free call admit exactly one', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    await setPolicy('FAN_OUT_READS', { enforcementMode: 'ENFORCING', principalLimit: 2 });
    const h = await start();
    expect(h.counter.modeOf('FAN_OUT_READS')).toBe('ENFORCING');
    await admitRate(db, 'FAN_OUT_READS', who);
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 1, key: 1, ip: 1 });
    const raced = await Promise.allSettled([admitRate(db, 'FAN_OUT_READS', who), admitRate(db, 'FAN_OUT_READS', who)]);
    expect(raced.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const refused = raced.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'FAN_OUT_READS' });
    expect(h.counter.size).toBe(0);
  });

  it('CREDENTIALS and OUTBOUND are never counted in memory', async () => {
    const h = await start();
    expect(h.counter.modeOf('CREDENTIALS')).toBeNull();
    await admitRate(db, 'CREDENTIALS', who);
    await admitRate(db, 'OUTBOUND', who);
    expect(h.counter.size).toBe(0);
    expect(await db.rateLimitBucket.count()).toBe(6);
  });
});

describe('#9622 the mode flip under load (condition 2)', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('turning ENFORCING writes memory first: the next exact call sees those counts, and is refused by none it should not', async () => {
    await withinOneRateWindow(db, 'WRITES');
    const h = await start();
    for (let i = 0; i < 3; i++) await admitRate(db, 'WRITES', who);
    await setPolicy('WRITES', { enforcementMode: 'ENFORCING', principalLimit: 4 });
    const flip = h.flushNow();
    // Arrives while the interval runs: counted exactly, after the 3 in memory are written.
    const during = admitRate(db, 'WRITES', who);
    await flip;
    await expect(during).resolves.toMatchObject({ admitted: true });
    expect(await usedBy('WRITES')).toEqual({ principal: 4, key: 4, ip: 4 });
    await expect(admitRate(db, 'WRITES', who)).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
  });

  it('an exact call made while the flip write is in flight waits for it, and is refused on the written count (Gaby F1)', async () => {
    await withinOneRateWindow(db, 'WRITES');
    const real = rateMemoryStore(db);
    let gate: Promise<void> | null = null;
    let open!: () => void;
    let writing!: () => void;
    const writeStarted = new Promise<void>(r => { writing = r; });
    const store: RateMemoryStore = {
      readPolicies: () => real.readPolicies(),
      write: async (batch, policies) => { if (gate) { writing(); await gate; } return real.write(batch, policies); },
    };
    const h = await start({ store });
    for (let i = 0; i < 3; i++) await admitRate(db, 'WRITES', who);
    await setPolicy('WRITES', { enforcementMode: 'ENFORCING', principalLimit: 3 });
    gate = new Promise<void>(r => { open = r; });
    const flip = h.flushNow();
    await writeStarted;
    // The view says ENFORCING and the 3 counts are not written yet: without the wait this call would be admitted on 0.
    expect(h.counter.modeOf('WRITES')).toBe('ENFORCING');
    let settled = false;
    const call = admitRate(db, 'WRITES', who).finally(() => { settled = true; });
    call.catch(() => undefined);
    try {
      await new Promise(r => setTimeout(r, 200));
      expect(settled).toBe(false);
    } finally {
      // Released on a failure too, so a red case cannot hold the next test's write.
      open();
      await flip;
    }
    await expect(call).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'WRITES' } });
    expect(await usedBy('WRITES')).toEqual({ principal: 3, key: 3, ip: 3 });
  });

  it('calls arriving across both flips are all counted once, none skipped', async () => {
    await withinOneRateWindow(db, 'OTHER_READS');
    const h = await start();
    const calls: Array<Promise<unknown>> = [];
    const burst = () => { for (let i = 0; i < 10; i++) calls.push(admitRate(db, 'OTHER_READS', who)); };
    burst();
    await setPolicy('OTHER_READS', { enforcementMode: 'ENFORCING' });
    const first = h.flushNow();
    burst();
    await first;
    burst();
    await setPolicy('OTHER_READS', { enforcementMode: 'LOG_ONLY' });
    const second = h.flushNow();
    burst();
    await second;
    burst();
    await Promise.all(calls);
    await h.flushNow();
    expect(h.counter.modeOf('OTHER_READS')).toBe('LOG_ONLY');
    expect(await usedBy('OTHER_READS')).toEqual({ principal: 50, key: 50, ip: 50 });
  });
});

describe('#9622 key rotation between two writes (condition 1)', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('an overlap begun between the call and the write puts each count on both aliases, once', async () => {
    vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring2));
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    await admitRate(db, 'FAN_OUT_READS', who); // exact, under the manifest [old]
    const h = await start();
    await admitRate(db, 'FAN_OUT_READS', who);
    await admitRate(db, 'FAN_OUT_READS', who);
    await beginRateKeyOverlap(db, 'new');
    await h.flushNow();
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'FAN_OUT_READS', dimension: 'principal' } });
    expect(rows.map(r => [r.subject.split(':')[0], Number(r.used)]).sort()).toEqual([['new', 3], ['old', 3]]);
  });

  it('a key retired between the call and the write: the counts go to the kept alias only', async () => {
    vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring2));
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    await beginRateKeyOverlap(db, 'new');
    const h = await start();
    await admitRate(db, 'FAN_OUT_READS', who, 2);
    // retireRateKey waits 24 h; its effect on the manifest, under the exclusive fence:
    await db.$transaction(async tx => {
      await configFence(tx, true);
      const m = await tx.rateLimitManifest.findUniqueOrThrow({ where: { id: 'global' } });
      const fp = m.fingerprints as Record<string, string>;
      await tx.rateLimitManifest.update({ where: { id: 'global' }, data: { keyIds: ['new'], fingerprints: { new: fp.new }, overlapStartedAt: null, version: { increment: 1 } } });
    });
    await h.flushNow();
    const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: 'FAN_OUT_READS', dimension: 'principal' } });
    expect(rows.map(r => [r.subject.split(':')[0], Number(r.used)])).toEqual([['new', 2]]);
  });
});

describe('#9622 the store, the bound and the timer (acceptance 4, conditions 4 and 5)', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('an unreachable store: calls are served, the counts kept and written at the next try', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const real = rateMemoryStore(db);
    let down = false;
    const store: RateMemoryStore = {
      readPolicies: async () => (down ? null : real.readPolicies()),
      write: async (batch, policies) => { if (down) throw unavailable(); return real.write(batch, policies); },
    };
    const h = await start({ store });
    down = true;
    await admitRate(db, 'FAN_OUT_READS', who);
    await expect(h.flushNow()).rejects.toMatchObject({ code: 'P1001' });
    await expect(admitRate(db, 'FAN_OUT_READS', who)).resolves.toMatchObject({ admitted: true });
    expect(h.counter.modeOf('FAN_OUT_READS')).toBe('LOG_ONLY');
    expect(await db.rateLimitBucket.count()).toBe(0);
    down = false;
    await h.flushNow();
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 2, key: 2, ip: 2 });
  });

  it('memory holds at most maxEntries counts; what does not fit is dropped, counted and reported', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = await start({ settings: { ...SETTINGS, maxEntries: 2 } });
    for (const p of ['USER:a', 'USER:b', 'USER:c']) await admitRate(db, 'WRITES', { principal: p, internal: false }, 3);
    await admitRate(db, 'WRITES', { principal: 'USER:a', internal: false }); // held: adds to its count
    expect(h.counter.size).toBe(2);
    expect(h.counter.droppedTotal).toBe(3n);
    await h.flushNow();
    expect(warn).toHaveBeenCalledWith('rate-limit-memory-dropped', { dropped: '3', maxEntries: 2 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('USER:');
  });

  it('two intervals asked for at once run as one: one policy read and one write (Gaby F2)', async () => {
    const real = rateMemoryStore(db);
    let reads = 0;
    let writes = 0;
    const store: RateMemoryStore = {
      readPolicies: async () => { reads += 1; return real.readPolicies(); },
      write: async (batch, policies) => { writes += 1; return real.write(batch, policies); },
    };
    const h = await start({ store });
    reads = 0;
    await admitRate(db, 'OTHER_READS', who);
    const [a, b] = await Promise.all([h.flushNow(), h.counter.tick()]);
    expect([reads, writes, a, b]).toEqual([1, 1, 3, 3]);
  });

  it('a failed interval is reported and the next one runs', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const real = rateMemoryStore(db);
    let reads = 0;
    const store: RateMemoryStore = {
      readPolicies: async () => { reads += 1; if (reads === 2) throw new RateConfigurationError(); return real.readPolicies(); },
      write: real.write,
    };
    await start({ store, settings: { ...SETTINGS, intervalMs: 100 } });
    await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(4), { timeout: 5000, interval: 50 });
    expect(error).toHaveBeenCalledWith('rate-limit memory write failed', { code: 'RATE_CONFIGURATION' });
  });

  it('a configuration error on the policy read sends every call to the exact path, which refuses as today', async () => {
    const h = await start();
    // A manifest whose fingerprint no longer matches the keyring: a configuration error, never a store outage.
    await db.rateLimitManifest.update({ where: { id: 'global' }, data: { fingerprints: { old: '0'.repeat(64) } } });
    await expect(h.flushNow()).rejects.toBeInstanceOf(RateConfigurationError);
    expect(h.counter.modeOf('WRITES')).toBeNull();
    await expect(admitRate(db, 'WRITES', who)).rejects.toBeInstanceOf(RateConfigurationError);
  });

  it('readiness: a missing or invalid keyring still refuses every call and the readiness check', async () => {
    await start();
    vi.stubEnv('RATE_LIMIT_KEYRING', '{"current":"old"}');
    await expect(admitRate(db, 'FAN_OUT_READS', who)).rejects.toBeInstanceOf(RateConfigurationError);
    await expect(checkRateConfiguration(db)).rejects.toBeInstanceOf(RateConfigurationError);
    vi.stubEnv('RATE_LIMIT_KEYRING', '');
    await expect(admitRate(db, 'FAN_OUT_READS', who)).rejects.toBeInstanceOf(RateConfigurationError);
  });
});

describe('#9622 acceptance 7: the batch takes its locks in today\'s order', { timeout: RATE_WINDOW_TEST_TIMEOUT_MS }, () => {
  it('the shared config fence first, then the subject locks in ascending order, then one read and one write', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    const statements: Array<{ query: string; params: string }> = [];
    let capture = false;
    logged.$on('query', e => { if (capture) statements.push({ query: e.query, params: e.params }); });
    try {
      const counter = new RateMemoryCounter(rateMemoryStore(logged), SETTINGS);
      await counter.tick();
      const keys = new Map([['old', Buffer.from(OLD, 'hex')]]);
      for (const p of ['USER:x', 'USER:y', 'USER:z']) counter.count('FAN_OUT_READS', { principal: p, ip: '192.0.2.1', internal: false }, 1n, false, keys);
      capture = true;
      await counter.tick();
      capture = false;
      const lastIndex = (list: typeof statements, re: RegExp) => list.reduce((at, st, i) => (re.test(st.query) ? i : at), -1);
      // The write's own transaction: from the BEGIN before its INSERT (Riana F1: not the policy read's fence).
      const insertAt = lastIndex(statements, /INSERT INTO rate_limit_buckets/);
      const write = statements.slice(lastIndex(statements.slice(0, insertAt), /^BEGIN/) + 1, insertAt + 1);
      expect(write[0]!.query).toMatch(/pg_advisory_xact_lock_shared\(1793, 0\)/);
      const locks = write.filter(s => /SELECT pg_advisory_xact_lock\(\$1::bigint\)/.test(s.query)).map(s => BigInt((JSON.parse(s.params) as Array<string | number>)[0]!));
      expect(locks).toHaveLength(4); // three principals and one shared address
      expect(locks).toEqual([...locks].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      const lastLock = lastIndex(write, /pg_advisory_xact_lock\(\$1::bigint\)/);
      expect(write.slice(0, lastLock).some(s => /rate_limit_buckets/.test(s.query))).toBe(false);
      expect(write.filter(s => /INSERT INTO rate_limit_buckets/.test(s.query))).toHaveLength(1);
    } finally { await logged.$disconnect(); }
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 1, ip: 3 });
  });

  it('waits behind an exclusive config fence and completes after it, with no lock left behind', async () => {
    await withinOneRateWindow(db, 'FAN_OUT_READS');
    const h = await start();
    await admitRate(db, 'FAN_OUT_READS', who);
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let fenced!: () => void;
    const fenceTaken = new Promise<void>(r => { fenced = r; });
    const holder = db.$transaction(async tx => { await configFence(tx, true); fenced(); await held; }, { timeout: 20_000 });
    await fenceTaken;
    let done = false;
    const flush = h.flushNow().then(() => { done = true; });
    await new Promise(r => setTimeout(r, 300));
    expect(done).toBe(false);
    release();
    await holder;
    await flush;
    expect(await usedBy('FAN_OUT_READS')).toEqual({ principal: 1, key: 1, ip: 1 });
  });
});
