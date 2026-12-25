/**
 * #8502: the worker half, end to end. Each case runs a child `vitest run` (vitest.keepFailed8502.config.ts) with
 * AMALIT_TEST_KEEP_FAILED_CLONE=1 on a probe file, then checks what a person would: the clone the teardown names is
 * really there (so `workerDbName` matches what perWorkerDb created), it carries a keep note, and the output has the
 * state read at the failure. A failing test and a throwing beforeAll are kept; a passing file is not.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { baseDbName, maintenanceUrl, parseWorkerDbName, quoteDbIdent } from './dbWorkers.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const vitestBin = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));

/**
 * The teardown's state line (keepFailedCloneTeardown.ts): the read that finished, or the snapshot's own timeout form
 * (keepFailedCloneSnapshot.ts gives up after 5 s). Either shows the keep path worked; the cases are not about host speed.
 */
const STATE_LINE = /state read by the failing worker at the failure: (?:\{"at":"[^"]+","dbname":"hadron_test[^"]*","dims":\[\],"indexSize":\[\{"size":"[0-9]+"\}\]\}|\{"at":"[^"]+","error":"timed out after 5 s"\})/;

/**
 * #8578: the child is a full `vitest run`, so it meets the host's two gates before it starts (globalSetup: the test hold of
 * #7306, which waits, then the train-quiet hold of #7502, which refuses at once). A hold that goes live after the parent
 * passed them would make the child wait past the spawn timeout and read as a kill (exit 143). So the child never waits
 * (`AMALIT_TEST_HOLD_MAX_WAIT_S=0`: a live hold fails it at once, the gate's own documented setting, not a bypass), and a
 * refusal by either gate is returned as `held`, which the cases turn into a skip that names the hold. A child that neither
 * ran its probe nor was held throws, so no case can pass because the child was killed or refused.
 */
/**
 * #8603: the other way a child can miss its probe is that the HOST was too busy for a nested `vitest run` (its own globalSetup, a clone of
 * the template, a worker, the teardown's state read) to finish inside the spawn timeout: its wall time scales with load while the limit is a
 * constant, so in a full suite on a loaded host every case was killed (exit 143) and read as a bug in the keep path. A kill at the spawn timeout
 * is therefore classified by something MEASURED, never by the kill alone: the host's 1-minute load average per core. At or above
 * LOADED_PER_CORE (more runnable tasks than cores, on average, over the minute the child ran) the case is skipped with a note that names the
 * load; below it, the same kill still throws, so a child that really hangs on an idle host never passes silently. (A hung child alone adds at
 * most about one core of load, far below the threshold on any host that runs this suite.)
 */
const SPAWN_TIMEOUT_MS = 150_000;
const LOADED_PER_CORE = 1;
const hostLoadPerCore = () => loadavg()[0] / availableParallelism();

const HELD_BY_TEST_HOLD = /\[test-hold\] .* is held by another run|AMALIT_TEST_HOLD_FILE .* was still held/;
const HELD_BY_TRAIN = /train-quiet: merge train \S+ holds orca1 quiet/;

/** `timeoutMs` and `loadPerCore` are for the #8603 cases only: a short limit that always kills, and a load the case controls. */
type ChildOpts = { timeoutMs?: number; loadPerCore?: () => number };

function child(probe: string, flag: string | undefined, extraEnv: Record<string, string | undefined> = {}, opts: ChildOpts = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  // The child is its own run: it stamps its own id and scope, and is not a worker of this one.
  for (const k of Object.keys(env)) if (k.startsWith('VITEST') || k === 'AMALIT_TEST_RUN_ID' || k === 'AMALIT_TEST_RUN_SCOPE') delete env[k];
  delete env.HADRON_TEST_KEEP_FAILED_CLONE;
  // The child needs per-worker clones: a parent run in serial mode (AMALIT_TEST_PARALLEL=0) must not make it serial too.
  delete env.HADRON_TEST_PARALLEL;
  env.AMALIT_TEST_PARALLEL = '1';
  // #8578: never wait on a hold (see above).
  delete env.HADRON_TEST_HOLD_MAX_WAIT_S;
  env.AMALIT_TEST_HOLD_MAX_WAIT_S = '0';
  if (flag === undefined) delete env.AMALIT_TEST_KEEP_FAILED_CLONE; else env.AMALIT_TEST_KEEP_FAILED_CLONE = flag;
  for (const [k, v] of Object.entries(extraEnv)) { if (v === undefined) delete env[k]; else env[k] = v; }
  const r = spawnSync(process.execPath, [vitestBin, 'run', '--config', 'vitest.keepFailed8502.config.ts', `src/shared/test/fixtures/keepFailed8502/${probe}.probe.ts`], { cwd: root, env, encoding: 'utf8', timeout: opts.timeoutMs ?? SPAWN_TIMEOUT_MS });
  const out = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const held = HELD_BY_TEST_HOLD.test(out) ? 'a host test hold (AMALIT_TEST_HOLD_FILE) is live' : HELD_BY_TRAIN.test(out) ? 'a merge train quiet hold (train-quiet) is live' : null;
  // #8603: killed by the spawn timeout (spawnSync reports ETIMEDOUT), not refused by a hold.
  const killed = !held && (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const load = killed ? (opts.loadPerCore ?? hostLoadPerCore)() : 0;
  const slow = killed && load >= LOADED_PER_CORE
    ? `the host was too loaded for the child to finish inside ${(opts.timeoutMs ?? SPAWN_TIMEOUT_MS) / 1000} s (load ${Math.round(load * 10) / 10} per core, threshold ${LOADED_PER_CORE}); the child was killed (status ${r.status}, signal ${r.signal}), so this case did not run`
    : null;
  // A run that got to its probe prints vitest's summary; one that was killed, refused or found no file does not.
  if (!held && !slow && !/Test Files\s+\d/.test(out)) {
    throw new Error(killed
      ? `the child was killed at the spawn timeout on a host that was not loaded (load ${Math.round(load * 10) / 10} per core, below ${LOADED_PER_CORE}), so it hung or is broken, not slow (status ${r.status}, signal ${r.signal}): ${out.slice(-1200)}`
      : `the child never ran its probe (status ${r.status}, signal ${r.signal}, not held by a hold): ${out.slice(-1200)}`);
  }
  return { code: r.status, out, held, slow };
}

/** A case whose child was killed on a loaded host is skipped with the measured load named; it never reads as a keep-path failure. */
function skipIfSlow(ctx: { skip: (note?: string) => never }, r: { slow: string | null }) {
  if (r.slow) ctx.skip(`slow host: ${r.slow}`);
}

/** The result of a child run, or a skip that says the child was held: the cases are about the keep path, not the host's holds. */
function ran(ctx: { skip: (note?: string) => never }, probe: string, flag: string | undefined) {
  const r = child(probe, flag);
  skipIfSlow(ctx, r);
  if (r.held) ctx.skip(`held: ${r.held}; the child did not start, so this case did not run (re-run after the hold)`);
  return r;
}

async function withAdmin<T>(f: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: maintenanceUrl() });
  await c.connect();
  try { return await f(c); } finally { await c.end(); }
}

/** Read the named clone's keep note, then drop it (only a worker clone of this base that carries the note). */
async function noteThenDrop(name: string): Promise<string | null> {
  return withAdmin(async (c) => {
    expect(parseWorkerDbName(name, baseDbName()), `${name} is a worker clone name`).not.toBeNull();
    const { rows } = await c.query<{ note: string | null }>("SELECT shobj_description(oid, 'pg_database') AS note FROM pg_database WHERE datname = $1", [name]);
    const note = rows[0]?.note ?? null;
    if (rows.length && note?.startsWith('amalit-keep-failed-clone until=')) await c.query(`DROP DATABASE ${quoteDbIdent(name)} WITH (FORCE)`);
    return rows.length ? note : null;
  });
}

describe('#8502 the state line the child cases look for', () => {
  // The cases below are about the keep path, not host speed: on a busy host the snapshot's 5 s read gives up and the line carries
  // its timeout form (keepFailedCloneSnapshot.ts), which must pass too.
  it('accepts the snapshot\'s own timeout form', () => {
    expect('state read by the failing worker at the failure: {"at":"2026-12-25T10:00:00.000Z","error":"timed out after 5 s"}').toMatch(STATE_LINE);
  });
  it('still rejects a line that carries neither form', () => {
    expect('state read by the failing worker at the failure: {"at":"2026-12-25T10:00:00.000Z","error":"boom"}').not.toMatch(STATE_LINE);
    expect('no state was read at the failure time (the worker could not).').not.toMatch(STATE_LINE);
  });
});

describe('#8578 a child that a host hold keeps from starting is reported held, never killed', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'keepfailed8578-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  // The hold files are this test's own, so what it shows does not depend on the host having a hold.
  it('a live test hold (the first gate) answers held at once, not a 150 s kill', (ctx) => {
    const file = join(tmp, 'test-hold');
    writeFileSync(file, 'some-other-run');
    const t0 = Date.now();
    const r = child('failing', '1', { AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_TOKEN: 'not-the-holder', TRAIN_QUIET_DIR: join(tmp, 'none'), TRAIN_QUIET_OVERRIDE: undefined });
    skipIfSlow(ctx, r);
    expect(r.held, r.out.slice(-800)).toMatch(/test hold/);
    // It was told not to wait at all, not merely to wait less than the spawn timeout.
    expect(r.out).toContain('gives up after 0 s');
    expect(Date.now() - t0).toBeLessThan(60_000);
  }, 170_000);
  it('a live train quiet hold (the second gate) answers held', (ctx) => {
    const dir = join(tmp, 'quiet');
    mkdirSync(dir);
    writeFileSync(join(dir, 'hold.json'), JSON.stringify({ train: 't8578', pid: 0, since: 1, expires: Math.floor(Date.now() / 1000) + 600 }));
    const r = child('failing', '1', { AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: dir, TRAIN_QUIET_OVERRIDE: undefined });
    skipIfSlow(ctx, r);
    expect(r.held, r.out.slice(-800)).toMatch(/train-quiet/);
  }, 170_000);
  it('a child that never ran its probe throws and names it, instead of letting a case pass', () => {
    expect(() => child('no-such-probe', '1')).toThrow(/never ran its probe/);
  }, 170_000);
  it('with no hold the child runs its probe and is not held', (ctx) => {
    const r = child('passing', undefined, { AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: join(tmp, 'none'), TRAIN_QUIET_OVERRIDE: undefined });
    skipIfSlow(ctx, r);
    expect(r.held).toBeNull();
    expect(r.code).toBe(0);
  }, 170_000);
});

describe('#8502 a child vitest run with the flag set', () => {
  for (const probe of ['failing', 'hook'] as const) {
    it(`keeps the clone of a ${probe === 'failing' ? 'failing test' : 'file whose beforeAll throws'}, with a keep note and the state read at the failure`, async (ctx) => {
      const r = ran(ctx, probe, '1');
      const name = /keeping clone (\S+)/.exec(r.out)?.[1];
      // Once the child has named a clone it is dropped whatever the assertions say, so a failing assertion cannot leak it.
      let note: string | null = null;
      if (name) note = await noteThenDrop(name);
      expect(r.code).not.toBe(0);
      expect(name, r.out.slice(-1500)).toBeTruthy();
      expect(note, `${name} exists and is noted`).toMatch(/^amalit-keep-failed-clone until=/);
      expect(r.out).toMatch(STATE_LINE);
      expect(r.out).toMatch(/files that ran on pool \d+ after \S+: \[/);
    }, 170_000);
  }

  it('keeps nothing for a passing file', (ctx) => {
    const r = ran(ctx, 'passing', '1');
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('keeping clone');
  }, 170_000);

  it('keeps nothing and prints nothing for a failing file with the flag unset', (ctx) => {
    const r = ran(ctx, 'failing', undefined);
    // Ran its probe (child() throws otherwise) and it failed: the absence below is then about the child, not a dead run.
    expect(r.out).toMatch(/Tests\s+1 failed/);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('[keep-failed-clone]');
  }, 170_000);
});

/**
 * #8603: a child killed at the spawn timeout is a keep-path bug only when the host was not the cause. The classification is driven by a
 * MEASURED load (the host's 1-minute load average per core), never by the kill alone: on a loaded host the case is skipped with a note
 * that names the load; on an idle host the same kill still throws, so a child that really hangs never passes silently.
 */
describe('#8603 a child killed at the spawn timeout', () => {
  // A 1 s limit is far below a nested vitest run's start-up, so the child is always killed; `load` is the measured load per core.
  it('on a loaded host (load per core at or above the threshold) is reported slow, naming the load, not thrown', () => {
    const r = child('passing', undefined, {}, { timeoutMs: 1000, loadPerCore: () => 3.5 });
    expect(r.slow, 'a kill on a loaded host is reported slow').toMatch(/load 3\.5 per core/);
    expect(r.held).toBeNull();
  }, 60_000);
  it('on an idle host (load per core below the threshold) still fails: a hung child never passes silently', () => {
    expect(() => child('passing', undefined, {}, { timeoutMs: 1000, loadPerCore: () => 0.2 })).toThrow(/killed at the spawn timeout on a host that was not loaded/);
  }, 60_000);
  it('a child that finishes inside the limit is not classified, whatever the load', (ctx) => {
    const r = child('passing', undefined, { AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_OVERRIDE: undefined }, { loadPerCore: () => 9 });
    expect(r.slow).toBeNull(); // the load is read only for a kill; 9 per core here changes nothing for a child that finished
    expect(r.code).toBe(0);
  }, 170_000);
});
