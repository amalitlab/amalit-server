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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
 * #8603: the other way a child can miss its probe is that the HOST was too busy for a nested `vitest run` (its own globalSetup, a clone of
 * the template, a worker, the teardown's state read) to finish inside the spawn timeout: its wall time scales with load while the limit is a
 * constant, so in a full suite on a loaded host every case was killed (exit 143) and read as a bug in the keep path. A kill at the spawn timeout
 * is therefore classified by something MEASURED, never by the kill alone: the host's 1-minute load average per core, read BEFORE the child is
 * spawned (a hung child cannot have caused that) and again after the kill; the larger counts. At or above LOADED_PER_CORE, on a host with at
 * least MIN_CORES cores, the case is skipped with a note that names the load; otherwise the same kill still throws, so a child that really
 * hangs on an idle host never passes silently. It is a heuristic, not a proof: the load average is host-wide (a container sees its host's),
 * counts tasks waiting on I/O, and a 1.0-per-core load is what a healthy parallel suite looks like, which is the case this is for. On a host
 * with fewer than MIN_CORES cores one hung child is itself most of the load and would mask itself, so it is never classified slow there.
 */
const SPAWN_TIMEOUT_MS = 150_000;
const LOADED_PER_CORE = 1;
const MIN_CORES = 4;
const hostLoadPerCore = () => loadavg()[0] / availableParallelism();
const perCore = (n: number) => Math.round(n * 10) / 10;

/**
 * #8578: the child is a full `vitest run`, so it meets the host's two gates before it starts (globalSetup: the test hold of
 * #7306, which waits, then the train-quiet hold of #7502, which refuses at once). A hold that goes live after the parent
 * passed them would make the child wait past the spawn timeout and read as a kill (exit 143). So the child never waits
 * (`AMALIT_TEST_HOLD_MAX_WAIT_S=0`: a live hold fails it at once, the gate's own documented setting, not a bypass), and a
 * refusal by either gate is returned as `held`, which the cases turn into a skip that names the hold. A child that neither
 * ran its probe nor was held throws, so no case can pass because the child was killed or refused.
 *
 * The wording matched below is the gates' own, copied: the first two strings are printed by `testHold.ts` (its "is held by another run;
 * waiting" line and its "was still held" refusal), the third by `trainQuietGate.ts` (its "merge train ... holds orca1 quiet" refusal).
 * A reworded gate turns the held cases into "the child never ran its probe" throws, which is the loud way for this copy to go stale.
 */
const HELD_BY_TEST_HOLD = /\[test-hold\] .* is held by another run|AMALIT_TEST_HOLD_FILE .* was still held/;
const HELD_BY_TRAIN = /train-quiet: merge train \S+ holds orca1 quiet/;

/** `timeoutMs`, `readLoadPerCore` and `cores` are for the #8603 cases only: a short limit that always kills, and a load and core count the case controls. */
type ChildOpts = { timeoutMs?: number; readLoadPerCore?: () => number; cores?: number };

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
  const readLoad = opts.readLoadPerCore ?? hostLoadPerCore;
  // #8650 item 6: read on every call, though it matters only when the child is killed. It cannot be deferred: the load before the spawn is
  // one of the two that count (the kill itself lowers the other; the larger is used, below), and whether there will be a kill is not known until
  // after. One read of /proc/loadavg is trivial.
  const loadBefore = readLoad();
  const r = spawnSync(process.execPath, [vitestBin, 'run', '--config', 'vitest.keepFailed8502.config.ts', `src/shared/test/fixtures/keepFailed8502/${probe}.probe.ts`], { cwd: root, env, encoding: 'utf8', timeout: opts.timeoutMs ?? SPAWN_TIMEOUT_MS });
  const out = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
  const held = HELD_BY_TEST_HOLD.test(out) ? 'a host test hold (AMALIT_TEST_HOLD_FILE) is live' : HELD_BY_TRAIN.test(out) ? 'a merge train quiet hold (train-quiet) is live' : null;
  // #8603: killed by the spawn timeout (spawnSync reports ETIMEDOUT), not refused by a hold.
  const killed = !held && (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const load = killed ? Math.max(loadBefore, readLoad()) : 0;
  const cores = opts.cores ?? availableParallelism();
  const slow = killed && cores >= MIN_CORES && load >= LOADED_PER_CORE
    ? `the host was too loaded for the child to finish inside ${(opts.timeoutMs ?? SPAWN_TIMEOUT_MS) / 1000} s (load ${perCore(load)} per core on ${cores} cores, threshold ${LOADED_PER_CORE}); the child was killed (status ${r.status}, signal ${r.signal}), so this case did not run`
    : null;
  // A run that got to its probe prints vitest's summary; one that was killed (even after it printed), refused or found no file does not count as run.
  if (!held && !slow && (killed || !/Test Files\s+\d/.test(out))) {
    throw new Error(killed
      ? `the child was killed at the spawn timeout on a host that was not shown to be loaded (load ${perCore(load)} per core on ${cores} cores; a load of ${LOADED_PER_CORE} per core on at least ${MIN_CORES} cores is needed to call it slow), so it hung or is broken, not slow (status ${r.status}, signal ${r.signal}): ${out.slice(-1200)}`
      : `the child never ran its probe (status ${r.status}, signal ${r.signal}, not held by a hold): ${out.slice(-1200)}`);
  }
  return { code: r.status, signal: r.signal, out, held, slow, killed };
}

/** A case whose child was killed on a loaded host is skipped with the measured load named; it never reads as a keep-path failure. */
function skipIfSlow(ctx: { skip: (note?: string) => never }, r: { slow: string | null }) {
  if (r.slow) ctx.skip(`slow host: ${r.slow}`);
}

/** The result of a child run, or a skip that says the child was held: the cases are about the keep path, not the host's holds. */
function ran(
  ctx: { skip: (note?: string) => never },
  probe: string,
  flag: string | undefined,
  extraEnv: Record<string, string | undefined> = {},
) {
  const r = child(probe, flag, extraEnv);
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
  let tmp = '';
  beforeAll(() => { tmp = mkdtempSync(join(tmpdir(), 'keepfailed8578-')); });
  afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });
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
    const t0 = Date.now();
    const r = child('failing', '1', { AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: dir, TRAIN_QUIET_OVERRIDE: undefined });
    skipIfSlow(ctx, r);
    expect(r.held, r.out.slice(-800)).toMatch(/train-quiet/);
    expect(Date.now() - t0).toBeLessThan(60_000); // refused at once, as the first gate's case shows, not killed at the spawn timeout
  }, 170_000);
  // Both gates through ran(): a held child is refused at once, so it is never classified slow and `ran()` reaches its held skip.
  const noHolds = () => ({ AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: join(tmp, 'none'), TRAIN_QUIET_OVERRIDE: undefined });
  const heldBy = {
    'a host test hold': () => ({ ...noHolds(), AMALIT_TEST_HOLD_FILE: join(tmp, 'test-hold-ran'), AMALIT_TEST_HOLD_TOKEN: 'not-the-holder' }),
    'a merge train quiet hold': () => ({ ...noHolds(), TRAIN_QUIET_DIR: join(tmp, 'quiet-ran') }),
  } as const;
  it.each(Object.keys(heldBy) as Array<keyof typeof heldBy>)('a child held by %s makes ran() skip the case and name the hold; the skip is what keeps a held run from reading as a failure', async (hold) => {
    writeFileSync(join(tmp, 'test-hold-ran'), 'some-other-run');
    mkdirSync(join(tmp, 'quiet-ran'), { recursive: true });
    writeFileSync(join(tmp, 'quiet-ran', 'hold.json'), JSON.stringify({ train: 't8821', pid: 0, since: 1, expires: Math.floor(Date.now() / 1000) + 600 }));
    // A ctx whose skip throws its note, so the case can see ran() reach it (vitest's own skip would skip THIS case).
    // A slow note would throw first, through skipIfSlow; that cannot happen here, since a held child exits at once.
    const skipped: { skip: (note?: string) => never } = { skip: (note) => { throw new Error(`skipped: ${note}`); } };
    const t0 = Date.now();
    await expect(async () => ran(skipped, 'failing', '1', heldBy[hold]()))
      .rejects.toThrow(/^skipped: held: a (host test hold \(AMALIT_TEST_HOLD_FILE\)|merge train quiet hold \(train-quiet\)) is live; the child did not start/);
    expect(Date.now() - t0).toBeLessThan(60_000);
  }, 170_000);
  it('a child that never ran its probe throws and names it, instead of letting a case pass', () => {
    // No hold of its own, and TRAIN_QUIET_DIR pointed at a directory that does not exist, as in the no-hold case below: a host hold must not change what this shows.
    // The load is pinned low so that, even if the host were slow enough to kill this child, it throws (the kill message) instead of skipping.
    // #8650 item 4: the regex takes either message on purpose. A missing probe file makes vitest exit at once ("never ran its probe"), but on a host so
    // loaded that even that start-up passes the spawn timeout the child is killed and the kill message comes instead. Both are a throw, which is what
    // this case is for (a child that did not run its probe never lets a case pass); asserting the fast path alone would make this case flaky there.
    expect(() => child('no-such-probe', '1', { AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: join(tmp, 'none'), TRAIN_QUIET_OVERRIDE: undefined }, { readLoadPerCore: () => 0 })).toThrow(/never ran its probe|killed at the spawn timeout/);
  }, 170_000);
  it('with no hold the child runs its probe and is not held, and is not classified slow whatever the load (#8603)', (ctx) => {
    const r = child('passing', undefined, { AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: join(tmp, 'none'), TRAIN_QUIET_OVERRIDE: undefined }, { readLoadPerCore: () => 9 });
    skipIfSlow(ctx, r);
    expect(r.killed).toBe(false);
    expect(r.slow).toBeNull(); // a load of 9 per core changes nothing for a child that finished inside the limit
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
 * MEASURED load (see the constants above), never by the kill alone: on a loaded host the case is skipped with a note that names the load;
 * otherwise the same kill still throws, so a child that really hangs never passes silently.
 */
describe('#8603 a child killed at the spawn timeout', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'keepfailed8603-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  // The host's own holds must not reach these children: a live hold would refuse the child (held) before the 1 s kill.
  const isolated = () => ({ AMALIT_TEST_HOLD_FILE: undefined, TRAIN_QUIET_DIR: join(tmp, 'none'), TRAIN_QUIET_OVERRIDE: undefined });
  // A 1 s limit is far below a nested vitest run's start-up, so the child is always killed; the load and the core count are the case's.
  const killedAt = (readLoadPerCore: () => number, cores = 32) => child('passing', undefined, isolated(), { timeoutMs: 1000, readLoadPerCore, cores });

  it('on a loaded host (load per core at or above the threshold) is reported slow, naming the load, not thrown', () => {
    const r = killedAt(() => 3.5);
    expect(r.killed, 'the child was killed at the spawn timeout').toBe(true);
    // spawnSync kills with SIGTERM; the nested vitest may die by the signal (status null) or catch it and exit 143 (as on CI): either is a kill.
    expect([null, 143], `status ${r.code}, signal ${r.signal}`).toContain(r.code);
    expect(r.slow, 'a kill on a loaded host is reported slow').toMatch(/load 3\.5 per core on 32 cores/);
    expect(r.held).toBeNull();
  }, 60_000);
  it('counts the load BEFORE the spawn: a host already loaded when the child started is slow even if the load fell by the kill', () => {
    // #8650 item 5: `reads` is consumed in order by child()'s readLoad() calls: the first is the load BEFORE the spawn (3.5), the second the load
    // after the kill (0.1), and any further read falls back to 0.1. Adding a readLoad() call to child() before the `loadBefore` read shifts these and
    // breaks this case (one between that read and the spawn does not).
    const reads = [3.5, 0.1];
    expect(killedAt(() => reads.shift() ?? 0.1).slow).toMatch(/load 3\.5 per core/);
  }, 60_000);
  it('on an idle host (load per core below the threshold) still fails: a hung child never passes silently', () => {
    expect(() => killedAt(() => 0.2)).toThrow(/killed at the spawn timeout on a host that was not shown to be loaded/);
  }, 60_000);
  it('on a host with fewer cores than MIN_CORES a kill is never called slow: one hung child would mask itself there', () => {
    expect(() => killedAt(() => 9, MIN_CORES - 1)).toThrow(/killed at the spawn timeout on a host that was not shown to be loaded/);
  }, 60_000);
});
