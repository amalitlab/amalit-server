/**
 * #8502: AMALIT_TEST_KEEP_FAILED_CLONE keeps the first failing file's worker clone and prints its vector state.
 * Recording pg client, no shared database is dropped (the style of namespace1137.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerDbName } from './dbWorkers.js';
import { runGraphRoot } from './graphRoot.js';
import {
  KEEP_RETENTION_MS,
  isKeptUnexpired,
  keepComment,
  keepFailedCloneEnabled,
  readFailureMarker,
  recordPoolFile,
  poolFilesBefore,
  poolFilesAfter,
  readFailureState,
  writeFailureState,
  writeFailureMarker,
} from './keepFailedClone.js';

const rec = vi.hoisted(() => ({
  sql: [] as string[],
  urls: [] as string[],
  rows: [] as { datname: string; note?: string | null }[],
  dims: [{ dims: 768, count: '3' }, { dims: 0, count: '1' }] as unknown[],
  failVector: false,
  failComment: false,
}));
vi.mock('pg', () => ({
  Client: class {
    constructor(opts?: { connectionString?: string }) { if (opts?.connectionString) rec.urls.push(opts.connectionString); }
    connect = async () => {};
    end = async () => {};
    query = async (q: string) => {
      rec.sql.push(q);
      if (q.startsWith('COMMENT ON') && rec.failComment) throw new Error('permission denied');
      if (q.includes('vector_dims')) {
        if (rec.failVector) throw new Error('relation "node_embeddings" does not exist');
        return { rows: rec.dims, rowCount: rec.dims.length };
      }
      if (q.includes('pg_relation_size')) return { rows: [{ size: '8192' }], rowCount: 1 };
      return { rows: rec.rows, rowCount: 0 };
    };
  },
}));
vi.mock('./schemaTemplate.js', () => ({ ensureSchemaTemplate: async () => 'b_s0123456789abcdef', assertBaseMatchesSchema: async () => {} }));
import { Client } from 'pg';
import { dropOrphanWorkerDbs, provisionParallel } from './globalSetup.js';

const scope = 'l' + 'a'.repeat(20);
const other = 'l' + 'b'.repeat(20);
const oldEnv = { scope: process.env.AMALIT_TEST_RUN_SCOPE, tmp: process.env.TMPDIR, flag: process.env.AMALIT_TEST_KEEP_FAILED_CLONE, old: process.env.HADRON_TEST_KEEP_FAILED_CLONE };
let tmp: string;
const dbName = (sc: string, pid: string, pool: number) => { process.env.AMALIT_TEST_RUN_SCOPE = sc; const n = workerDbName(pool, 'b', pid); process.env.AMALIT_TEST_RUN_SCOPE = scope; return n; };
const drops = () => rec.sql.filter((q) => q.startsWith('DROP DATABASE')).sort();
const dropOf = (n: string) => `DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'keep8502-'));
  process.env.TMPDIR = tmp;
  process.env.AMALIT_TEST_RUN_SCOPE = scope;
  delete process.env.AMALIT_TEST_KEEP_FAILED_CLONE;
  delete process.env.HADRON_TEST_KEEP_FAILED_CLONE;
  rec.sql = []; rec.urls = []; rec.rows = []; rec.failVector = false; rec.failComment = false;
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of [['AMALIT_TEST_RUN_SCOPE', oldEnv.scope], ['TMPDIR', oldEnv.tmp], ['AMALIT_TEST_KEEP_FAILED_CLONE', oldEnv.flag], ['HADRON_TEST_KEEP_FAILED_CLONE', oldEnv.old]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('#8502 the flag', () => {
  it('is off unless set to 1, under either name', () => {
    expect(keepFailedCloneEnabled({})).toBe(false);
    expect(keepFailedCloneEnabled({ AMALIT_TEST_KEEP_FAILED_CLONE: '0' })).toBe(false);
    expect(keepFailedCloneEnabled({ AMALIT_TEST_KEEP_FAILED_CLONE: 'true' })).toBe(false);
    expect(keepFailedCloneEnabled({ AMALIT_TEST_KEEP_FAILED_CLONE: '1' })).toBe(true);
    expect(keepFailedCloneEnabled({ HADRON_TEST_KEEP_FAILED_CLONE: '1' })).toBe(true);
  });
});

describe('#8502 keep note and retention', () => {
  const now = Date.UTC(2026, 11, 25, 12);
  it('is kept until the expiry, then not', () => {
    const note = keepComment(now);
    expect(isKeptUnexpired(note, now + KEEP_RETENTION_MS - 1)).toBe(true);
    expect(isKeptUnexpired(note, now + KEEP_RETENTION_MS)).toBe(false);
    expect(KEEP_RETENTION_MS).toBe(24 * 3600 * 1000);
  });
  it('treats no note, another note and a garbled note as not kept', () => {
    for (const n of [null, undefined, '', 'something else', 'amalit-keep-failed-clone until=never']) expect(isKeptUnexpired(n, now)).toBe(false);
  });
});

describe('#8502 the marker and the pool log', () => {
  it('the first failure wins; a second never overwrites it', () => {
    const root = join(tmp, 'root'); mkdirSync(root);
    expect(writeFailureMarker(root, { datname: 'b_one', poolId: '1', file: 'a.test.ts' })).toBe(true);
    expect(writeFailureMarker(root, { datname: 'b_two', poolId: '2', file: 'b.test.ts' })).toBe(false);
    expect(readFailureMarker(root)).toEqual({ datname: 'b_one', poolId: '1', file: 'a.test.ts' });
  });
  it('a marker that cannot be written returns false and never throws', () => {
    expect(writeFailureMarker(join(tmp, 'no', 'such', 'dir'), { datname: 'b_one', poolId: '1', file: 'a.test.ts' })).toBe(false);
    expect(() => recordPoolFile(join(tmp, 'no', 'such', 'dir'), '1', 'a.test.ts')).not.toThrow();
  });
  it('a missing or garbled marker reads as none', () => {
    const root = join(tmp, 'root'); mkdirSync(root);
    expect(readFailureMarker(root)).toBeNull();
    writeFileSync(join(root, 'keep-failed-clone.json'), '{nope');
    expect(readFailureMarker(root)).toBeNull();
    writeFileSync(join(root, 'keep-failed-clone.json'), JSON.stringify({ datname: 5 }));
    expect(readFailureMarker(root)).toBeNull();
  });
  it('lists the files that ran on a pool before the failing one, in order, per pool', () => {
    const root = join(tmp, 'root'); mkdirSync(root);
    for (const f of ['a.test.ts', 'b.test.ts', 'c.test.ts']) recordPoolFile(root, '1', f);
    recordPoolFile(root, '2', 'x.test.ts');
    expect(poolFilesBefore(root, '1', 'c.test.ts')).toEqual(['a.test.ts', 'b.test.ts']);
    expect(poolFilesBefore(root, '1', 'a.test.ts')).toEqual([]);
    expect(poolFilesBefore(root, '2', 'x.test.ts')).toEqual([]);
    expect(poolFilesBefore(root, '3', 'x.test.ts')).toEqual([]);
    expect(poolFilesAfter(root, '1', 'a.test.ts')).toEqual(['b.test.ts', 'c.test.ts']);
    expect(poolFilesAfter(root, '1', 'c.test.ts')).toEqual([]);
    expect(poolFilesAfter(root, '3', 'x.test.ts')).toEqual([]);
  });
  it('the failure-time state is written once (first wins) and read back; a garbled one reads as none', () => {
    const root = join(tmp, 'root'); mkdirSync(root);
    expect(readFailureState(root)).toBeNull();
    writeFailureState(root, { at: 't1', dbname: 'b_x', dims: [{ dims: 768, count: '3' }], indexSize: [{ size: '8192' }] });
    writeFailureState(root, { at: 't2', error: 'late' });
    expect(readFailureState(root)).toEqual({ at: 't1', dbname: 'b_x', dims: [{ dims: 768, count: '3' }], indexSize: [{ size: '8192' }] });
    writeFileSync(join(root, 'keep-failed-clone.state.json'), '[1');
    expect(readFailureState(root)).toBeNull();
  });
});

describe('#8502 teardown', () => {
  const setup = async (marker: { poolId: string; file: string } | 'none', pid = '1') => {
    const own1 = dbName(scope, pid, 1), own2 = dbName(scope, pid, 2);
    const teardown = await provisionParallel(new Client(), 'b', pid);
    const root = runGraphRoot(pid);
    mkdirSync(root, { recursive: true });
    for (const f of ['early.test.ts', 'findNodesChatMessages2836.test.ts']) recordPoolFile(root, '1', f);
    if (marker !== 'none') { writeFailureMarker(root, { datname: own1, poolId: marker.poolId, file: marker.file }); writeFailureState(root, { at: 'T0', dbname: 'b_x', dims: [], indexSize: [] }); }
    rec.sql = []; rec.urls = []; rec.rows = [{ datname: own1 }, { datname: own2 }];
    return { own1, own2, teardown };
  };

  it('flag set, a file failed: the first failing clone stays, the other is dropped, the three items print', async () => {
    process.env.AMALIT_TEST_KEEP_FAILED_CLONE = '1';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { own1, own2, teardown } = await setup({ poolId: '1', file: 'findNodesChatMessages2836.test.ts' });
    const now = Date.now();
    await teardown();
    expect(drops()).toEqual([dropOf(own2)]);
    const comment = rec.sql.find((q) => q.startsWith('COMMENT ON DATABASE'))!;
    expect(comment).toContain(`"${own1}"`);
    expect(comment).toContain('amalit-keep-failed-clone until=');
    const until = Date.parse(/until=([0-9TZ:.\-]+)/.exec(comment)![1]!);
    expect(until - now).toBeGreaterThan(KEEP_RETENTION_MS - 60_000);
    expect(until - now).toBeLessThanOrEqual(KEEP_RETENTION_MS + 60_000);
    expect(rec.urls.some((u) => u.includes(own1))).toBe(true);
    const out = err.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain(own1);
    expect(out).toMatch(/vector_dims.*768.*3/s);
    expect(out).toMatch(/vector_dims.*\b0\b.*1/s);
    expect(out).toContain('node_embeddings_embedding_hnsw');
    expect(out).toContain('8192');
    expect(out).toContain('early.test.ts');
    expect(out).toContain('at the end of the run');
    expect(out).toMatch(/state read by the failing worker at the failure: \{"at":"T0"/);
    expect(out).not.toMatch(/early\.test\.ts[^\n]*findNodesChatMessages2836/);
    expect(out).toContain(`DROP DATABASE "${own1}" WITH (FORCE)`);
  });

  it('a failing vector query is printed, not thrown, and the clone is still kept', async () => {
    process.env.AMALIT_TEST_KEEP_FAILED_CLONE = '1';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    rec.failVector = true;
    const { own1, own2, teardown } = await setup({ poolId: '1', file: 'findNodesChatMessages2836.test.ts' });
    await expect(teardown()).resolves.toBeUndefined();
    expect(drops()).toEqual([dropOf(own2)]);
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain('node_embeddings');
    expect(own1).toContain('_p1_1');
  });

  it('flag UNSET: a marker changes nothing, every own clone is dropped, nothing is printed', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { own1, own2, teardown } = await setup({ poolId: '1', file: 'findNodesChatMessages2836.test.ts' });
    await teardown();
    expect(drops()).toEqual([dropOf(own1), dropOf(own2)].sort());
    expect(rec.sql.some((q) => q.startsWith('COMMENT ON DATABASE'))).toBe(false);
    expect(err).not.toHaveBeenCalled();
  });

  it('flag set, no file failed (no marker): every own clone is dropped', async () => {
    process.env.AMALIT_TEST_KEEP_FAILED_CLONE = '1';
    const { own1, own2, teardown } = await setup('none');
    await teardown();
    expect(drops()).toEqual([dropOf(own1), dropOf(own2)].sort());
    expect(rec.sql.some((q) => q.startsWith('COMMENT ON DATABASE'))).toBe(false);
  });

  it('a marker naming a clone this run does not own is ignored (nothing kept, own clones dropped)', async () => {
    process.env.AMALIT_TEST_KEEP_FAILED_CLONE = '1';
    const { own1, own2, teardown } = await setup('none');
    const foreign = dbName(other, '1', 1);
    writeFailureMarker(runGraphRoot('1'), { datname: foreign, poolId: '1', file: 'x.test.ts' });
    rec.rows = [{ datname: own1 }, { datname: own2 }, { datname: foreign }];
    await teardown();
    expect(drops()).toEqual([dropOf(own1), dropOf(own2)].sort());
    expect(rec.sql.some((q) => q.startsWith('COMMENT ON DATABASE'))).toBe(false);
  });

  it('a note that cannot be written never fails the run; the clone is still not dropped and the output says so', async () => {
    process.env.AMALIT_TEST_KEEP_FAILED_CLONE = '1';
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    rec.failComment = true;
    const { own2, teardown } = await setup({ poolId: '1', file: 'findNodesChatMessages2836.test.ts' });
    await expect(teardown()).resolves.toBeUndefined();
    expect(drops()).toEqual([dropOf(own2)]);
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/note.*permission denied/is);
  });
});

describe('#8502 the orphan sweep and a kept clone', () => {
  const dead = '100';
  const kill = () => vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === 100) throw Object.assign(new Error(), { code: 'ESRCH' });
    return true;
  });

  it('skips a dead run\'s clone while its keep note is unexpired, collects it once the note has expired', async () => {
    kill();
    const kept = dbName(scope, dead, 1), expired = dbName(scope, dead, 2), plain = dbName(scope, dead, 3);
    rec.rows = [
      { datname: kept, note: keepComment(Date.now()) },
      { datname: expired, note: keepComment(Date.now() - KEEP_RETENTION_MS - 1000) },
      { datname: plain, note: null },
    ];
    await dropOrphanWorkerDbs(new Client(), 'b', '99');
    expect(drops()).toEqual([dropOf(expired), dropOf(plain)].sort());
  });

  it('a later run of the same name does not adopt a kept clone: the own-name reset still drops it', async () => {
    const own = dbName(scope, '99', 1);
    rec.rows = [{ datname: own, note: keepComment(Date.now()) }];
    await dropOrphanWorkerDbs(new Client(), 'b', '99');
    expect(drops()).toEqual([dropOf(own)]);
  });

  it('the sweep leaves a foreign-scope clone alone, noted or not', async () => {
    kill();
    rec.rows = [{ datname: dbName(other, dead, 1), note: null }];
    await dropOrphanWorkerDbs(new Client(), 'b', '99');
    expect(drops()).toEqual([]);
  });
});

describe('#8502 files', () => {
  it('creates nothing under the graph root when nothing is recorded', () => {
    expect(existsSync(runGraphRoot('1'))).toBe(false);
  });
});

describe('#8502 the worker setup file', () => {
  const setup = readFileSync(new URL('./keepFailedCloneSetup.ts', import.meta.url), 'utf8');
  // Kills: a first hook parameter that is not a destructuring pattern (vitest refuses it, so EVERY file would error with
  // the flag set; the e2e script scripts/test-harness/keep-failed-clone-check.sh runs a passing file for the same reason).
  it('takes a destructuring pattern first in both hooks', () => {
    expect(setup).toMatch(/beforeEach\(\(\{ onTestFailed \}\)/);
    expect(setup).toMatch(/afterAll\(async \(\{\}, suite\) => \{ if \(failed\(suite as unknown as Task\)\) await mark\(\)/);
  });
  it('registers nothing without the flag, and is listed in vitest.config.ts', () => {
    expect(setup).toMatch(/if \(PARALLEL_DBS && keepFailedCloneEnabled\(\)\) \{/);
    expect(readFileSync(new URL('../../../vitest.config.ts', import.meta.url), 'utf8')).toContain("'./src/shared/test/keepFailedCloneSetup.ts'");
  });
});
