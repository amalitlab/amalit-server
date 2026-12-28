/** #6482: the merge-train suite run reports progress, and a run with no new result for a set time is stalled: never PASS, no PR blamed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync } from 'node:fs';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { DEFAULT_STALL_SECONDS, execSuiteCommandWatched, readProgress, runBuiltSuite, shownName, testCommand, testTrain } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import Reporter from './merge-train-unhandled-reporter.mjs';

const passThrough = (command: string, args: string[]) => [command, args];
const CHECKED_DB = 'postgresql://t@localhost:5432/hadron_test';
let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'train6482-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const progressFile = () => join(dir, 'vitest.json.progress');
/** A stand-in suite: runs `body` with PROGRESS, REPORT and UNHANDLED set to the run's files. */
const standIn = (body: string) => (_c: string, _a: string[]) => [process.execPath, ['-e', `const fs=require('fs');const P=process.env.AMALIT_TRAIN_PROGRESS_FILE;const R=${JSON.stringify(join(dir, 'vitest.json'))};const U=process.env.AMALIT_TRAIN_UNHANDLED_FILE;const w=(f,finished,tests,open)=>fs.writeFileSync(f,JSON.stringify({version:1,total:3,finished,tests,open}));${body}`]];
const passingReport = () => JSON.stringify({ testResults: [{ name: join(dir, 'x.test.ts'), status: 'passed', assertionResults: [{ status: 'passed', fullName: 'a' }] }], numTotalTests: 1, numFailedTests: 0, numFailedTestSuites: 0 });
const batch = () => ({ repo: 'o/r', base: 'a'.repeat(40), head: 'b'.repeat(40), worktree: dir, historical: false, diagnostic: false, merged: [{ number: 1, head: '1'.repeat(40) }], dropped: [] });
// The slot wrapper is a host program (it waits for a free slot): the stand-in runs what comes after `run --` and nothing else.
const unslotted = (c: string, a: string[]): [string, string[]] => (c === 'test-slot' ? [a[a.indexOf('--') + 1]!, a.slice(a.indexOf('--') + 2)] : [c, a]);
const FAST = { stallSeconds: 1.5, pollMs: 100, killGraceMs: 500 };
const suite = (isolate: unknown, extra: Record<string, unknown> = {}, files: string[] | null = ['x.test.ts']) => runBuiltSuite(batch(), files, {
  isolate, databaseUrl: CHECKED_DB, tmpdir: dir, reportPath: join(dir, 'vitest.json'), workers: 1,
  // Install, generate and typecheck are stubbed (they carry no report path); only the suite step is real.
  run: async (c: string, a: string[], o: Record<string, unknown>) => (o.report ? execSuiteCommandWatched(...unslotted(c, a), { ...o, pollMs: FAST.pollMs, killGraceMs: FAST.killGraceMs }) : { code: 0 }), ...extra });

describe('#6482 a stalled run', () => {
  it('stops a run with no new result, names the pass, the files finished and the files still open, and is ERROR', async () => {
    const hang = standIn(`w(P,1,5,['${dir}/src/slow.test.ts','${dir}/src/other.test.ts']);setInterval(()=>{},1000);`);
    const started = Date.now();
    const r = await suite(hang, { stallSeconds: FAST.stallSeconds });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.status).toBe('ERROR');
    expect(r.stalled).toBe(true);
    expect(r.reason).toMatch(/suite stalled \(failure rerun\): no new result for \d+s/);
    expect(r.reason).toContain('1 of 3 files finished, 5 test results');
    expect(r.reason).toContain('src/slow.test.ts, src/other.test.ts');
    expect(r.reason).toContain('says nothing about the batch');
  });

  it('names the main pass "full suite" and never reports PASS even when the batch left a passing report behind', async () => {
    const hang = standIn(`fs.writeFileSync(R,${JSON.stringify(passingReport())});fs.writeFileSync(U,'{"version":1,"unhandledErrors":0}');w(P,3,9,[]);setInterval(()=>{},1000);`);
    const r = await suite(hang, { stallSeconds: FAST.stallSeconds }, null);
    expect(r.status).toBe('ERROR');
    expect(r.reason).toContain('suite stalled (full suite)');
    expect(r.reason).toContain('3 of 3 files finished');
  });

  it('a run that keeps producing results is not stalled, however long it takes', async () => {
    const slowButMoving = standIn(`let n=0;const t=setInterval(()=>{w(P,Math.min(n,3),n,[]);if(++n>14){clearInterval(t);fs.writeFileSync(R,${JSON.stringify(passingReport())});fs.writeFileSync(U,'{"version":1,"unhandledErrors":0}');}},200);`);
    const lines: string[] = [];
    const r = await suite(slowButMoving, { stallSeconds: FAST.stallSeconds, log: (l: string) => lines.push(l) });
    expect(r.stalled).toBeUndefined();
    expect(r.status).toBe('PASS');
    expect(lines.length).toBeGreaterThan(2);
  });

  it('shows the progress while the run goes: the pass, files finished, results so far, and when', async () => {
    const moving = standIn(`w(P,0,0,['a']);setTimeout(()=>{w(P,2,7,['b']);},300);setTimeout(()=>{fs.writeFileSync(R,${JSON.stringify(passingReport())});fs.writeFileSync(U,'{"version":1,"unhandledErrors":0}');},900);`);
    const lines: string[] = [];
    await suite(moving, { stallSeconds: 5, log: (l: string) => lines.push(l) });
    expect(lines.some((l) => /full suite|failure rerun/.test(l) && /0 of 3 files finished, 0 test results/.test(l))).toBe(true);
    const last = lines.at(-1)!;
    expect(last).toMatch(/^merge-train test: failure rerun: 2 of 3 files finished, 7 test results, last result \d{4}-\d\d-\d\dT/);
  });

  it('the batch cannot keep a run alive with a forged progress file: a link, a wrong shape or an oversized file is no progress', async () => {
    writeFileSync(join(dir, 'target.json'), JSON.stringify({ version: 1, total: 1, finished: 0, tests: 0, open: [] }));
    for (const body of [
      `fs.symlinkSync(${JSON.stringify(join(dir, 'target.json'))},P);setInterval(()=>{},1000);`,
      `fs.writeFileSync(P,'{"version":2,"total":1,"finished":0,"tests":0,"open":[]}');setInterval(()=>{fs.writeFileSync(P,'{"version":2,"total":1,"finished":'+Date.now()+',"tests":0,"open":[]}')},50);`,
      `fs.writeFileSync(P,'x'.repeat(2*1024*1024));setInterval(()=>{},1000);`,
    ]) {
      const r = await suite(standIn(body), { stallSeconds: FAST.stallSeconds });
      expect(r.stalled, body).toBe(true);
      expect(r.status, body).toBe('ERROR');
    }
  }, 30_000);

  it('a slot wrapper that has not started the reporter yet is waiting, not stalled; the run is stalled once the reporter has written', async () => {
    const started = Date.now();
    const slow = standIn(`setTimeout(()=>{w(P,0,0,['a']);setInterval(()=>{},1000);},3000);`); // later than one stall time, within twelve
    const r = await suite(slow, { stallSeconds: FAST.stallSeconds, useTestSlot: true });
    expect(Date.now() - started).toBeGreaterThan(3000);
    // with a slot, the wrapper is outside the sandbox: `test-slot run -- ...`; the stand-in ignores its arguments
    expect(r.stalled).toBe(true);
    expect(r.reason).toContain('0 of 3 files finished');
  });

  it('a slot run whose reporter never writes is stopped too, at twelve times the stall time (F1)', async () => {
    const started = Date.now();
    const r = await suite(standIn(`setInterval(()=>{},1000);`), { stallSeconds: 0.5, useTestSlot: true });
    expect(r.stalled).toBe(true);
    expect(r.reason).toContain('the reporter never wrote a result');
    expect(r.reason).toContain('(limit 6s)');
    expect(Date.now() - started).toBeGreaterThan(5500);
  }, 40_000);

  it('without a progress file the clock starts at the start of the run (no slot): a suite that never reports is stalled too', async () => {
    const r = await suite(standIn(`setInterval(()=>{},1000);`), { stallSeconds: FAST.stallSeconds });
    expect(r.stalled).toBe(true);
    expect(r.reason).toContain('the reporter never wrote a result');
  });

  it('signals only the command it started: its own child, not another process', async () => {
    const bystander = (await import('node:child_process')).spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    try {
      const r = await suite(standIn(`setInterval(()=>{},1000);`), { stallSeconds: FAST.stallSeconds });
      expect(r.stalled).toBe(true);
      expect(() => process.kill(bystander.pid!, 0)).not.toThrow();
    } finally { bystander.kill('SIGKILL'); }
  });

  it('a child that ignores SIGTERM is ended by the SIGKILL after the grace, and is gone when the run returns', async () => {
    const pidFile = join(dir, 'stubborn.pid');
    const stubborn = standIn(`process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));w(P,0,0,['a']);setInterval(()=>{},1000);`);
    const started = Date.now();
    try {
      const r = await suite(stubborn, { stallSeconds: FAST.stallSeconds });
      expect(r.stalled).toBe(true);
      expect(Date.now() - started).toBeGreaterThan(FAST.stallSeconds * 1000 + FAST.killGraceMs - 100); // it waited out the grace
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 200)); // the kernel reaps it
      expect(() => process.kill(pid, 0), 'the stubborn child is gone').toThrow(/ESRCH/);
    } finally { try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ } }
  }, 30_000);

  it('a descendant that holds the pipes open does not keep a stalled run from returning (F1)', async () => {
    const started = Date.now();
    const pidFile = join(dir, 'grandchild.pid');
    const script = `node -e "setInterval(()=>{},1000)" & echo $! > ${pidFile}; printf '{"version":1,"total":2,"finished":0,"tests":0,"open":[],"running":[]}' > "$AMALIT_TRAIN_PROGRESS_FILE"; wait`;
    try {
      const r = await suite((_c: string, _a: string[]) => ['/bin/sh', ['-c', script]], { stallSeconds: FAST.stallSeconds });
      expect(r.stalled).toBe(true);
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      // the grandchild is not ours to signal in the product (the sandbox's namespace ends it); the stand-in is cleaned up here
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    }
  }, 40_000);

  it('a child that ended by itself returns its real exit status even when a leaked descendant holds its pipes', async () => {
    const pidFile = join(dir, 'leak.pid');
    const script = `node -e "setInterval(()=>{},1000)" & echo $! > ${pidFile}; printf '{"version":1,"total":1,"finished":1,"tests":2,"open":[],"running":[]}' > "$AMALIT_TRAIN_PROGRESS_FILE"; exit 3`;
    try {
      const r = await suite((_c: string, _a: string[]) => ['/bin/sh', ['-c', script]], { stallSeconds: 30 });
      expect(r.stalled).toBeUndefined();
      expect(r.reason).toBe('missing or malformed Vitest report'); // exit 3, no report: read as the run it was, not as a stall
    } finally { try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ } }
  }, 40_000);

  it('names the files that are running before the ones that were never started (F2)', async () => {
    const queued = Array.from({ length: 12 }, (_, i) => `${dir}/q${i}.test.ts`);
    const record = { version: 1, total: 30, finished: 2, tests: 9, open: [...queued, `${dir}/hung.test.ts`], running: [`${dir}/hung.test.ts`] };
    const r = await suite(standIn(`fs.writeFileSync(P,${JSON.stringify(JSON.stringify(record))});setInterval(()=>{},1000);`), { stallSeconds: FAST.stallSeconds });
    expect(r.reason).toContain('running: hung.test.ts; 12 more not started');
  });

  it('before the reporter has written anything the run gets three times the time (a copy without the new reporter is not killed at the limit)', async () => {
    const started = Date.now();
    const r = await suite(standIn(`setTimeout(()=>{fs.writeFileSync(R,${JSON.stringify(passingReport())});fs.writeFileSync(U,'{"version":1,"unhandledErrors":0}');},2600);`), { stallSeconds: FAST.stallSeconds });
    expect(r.stalled).toBeUndefined();
    expect(r.status).toBe('PASS');
    expect(Date.now() - started).toBeGreaterThan(2500);
  });

  it('a stallSeconds of zero, a negative or a bad value does not turn the watchdog off', async () => {
    const seen: Record<string, unknown>[] = [];
    for (const v of [0, -5, Number.NaN]) {
      await runBuiltSuite(batch(), ['x.test.ts'], { isolate: passThrough, databaseUrl: CHECKED_DB, tmpdir: dir, reportPath: join(dir, 'vitest.json'), workers: 1, stallSeconds: v,
        run: async (_c: string, _a: string[], o: Record<string, unknown>) => { seen.push(o); return { code: null }; } });
    }
    expect(seen.map((o) => o.stallMs)).toEqual([900_000, 900_000, 900_000]);
  });

  it('sets the default at 15 minutes and clears an old progress file before the run', async () => {
    expect(DEFAULT_STALL_SECONDS).toBe(900);
    writeFileSync(progressFile(), JSON.stringify({ version: 1, total: 9, finished: 9, tests: 99, open: [] }));
    const r = await suite(standIn(`if(fs.existsSync(P)) process.exit(7); fs.writeFileSync(R,${JSON.stringify(passingReport())});fs.writeFileSync(U,'{"version":1,"unhandledErrors":0}');`), { stallSeconds: 5 });
    expect(r.status).toBe('PASS');
  });
});

describe('#6482 a stalled suite in the train', () => {
  const stalledSuite = async (_b: unknown, files: string[] | null) => ({ status: 'ERROR', failures: [], stalled: true, reason: `suite stalled (${files ? 'failure rerun' : 'full suite'}): no new result for 900s` });
  it('is an ERROR with the stall in the reason, blames no pull request, drops none and rebuilds nothing', async () => {
    const result = await testTrain(batch(), { runSuite: stalledSuite, rebuild: async () => { throw new Error('unexpected rebuild'); } });
    expect(result.suite).toBe('ERROR');
    expect(result.reason).toContain('suite stalled (full suite)');
    expect(result.culprit).toBeNull();
    expect(result.failures).toEqual([]);
    expect(result.dropped).toEqual([]);
  });
  it('a stalled retry pass (the 2026-12-14 hang) keeps the stall in the reason, and is not a pass or a flake', async () => {
    let call = 0;
    const runSuite = async (b: unknown, files: string[] | null) => (call++ === 0
      ? { status: 'FAIL', failures: [{ file: 'src/a.test.ts', tests: ['a'] }] }
      : stalledSuite(b, files));
    const result = await testTrain(batch(), { runSuite, rebuild: async () => { throw new Error('unexpected rebuild'); } });
    expect(result.suite).toBe('ERROR');
    expect(result.reason).toContain('failure rerun did not complete: suite stalled (failure rerun)');
    expect(result.flaky).toEqual([]);
    expect(result.culprit).toBeNull();
  });
});

describe('#6482 a stall during bisection (F3)', () => {
  it('is an ERROR with the stall as its reason, no culprit and no drop, and the batch intact', async () => {
    const merged = [1, 2, 3, 4].map((n) => ({ number: n, head: String(n).repeat(40) }));
    const b = { ...batch(), merged };
    const calls: Array<string[] | null> = [];
    const runSuite = async (_b: unknown, files: string[] | null) => {
      calls.push(files);
      if (calls.length === 1) return { status: 'FAIL', failures: [{ file: 'src/a.test.ts', tests: ['a'] }] }; // the full suite fails
      if (calls.length === 2) return { status: 'FAIL', failures: [{ file: 'src/a.test.ts', tests: ['a'] }], executed: [{ file: 'src/a.test.ts', tests: ['a'] }] }; // the rerun: it persists
      if (calls.length === 3) return { status: 'PASS', failures: [] }; // the base is green, so the PRs are searched
      return { status: 'ERROR', failures: [], stalled: true, reason: 'suite stalled (full suite): no new result for 900s (limit 900s)' }; // the first half of the bisection stalls
    };
    const result = await testTrain(b, { runSuite: runSuite as never, rebuild: async () => b });
    expect(calls).toEqual([null, ['src/a.test.ts'], null, null]);
    expect(result.suite).toBe('ERROR');
    expect(result.reason).toBe('suite stalled (full suite): no new result for 900s (limit 900s)');
    expect(result.culprit).toBeNull();
    expect(result.dropped).toEqual([]);
    expect(result.prs.map((p: { number: number }) => p.number)).toEqual([1, 2, 3, 4]);
  });
});

describe('#6482 the progress record the batch writes is read strictly', () => {
  const read = (record: unknown) => { writeFileSync(progressFile(), typeof record === 'string' ? record : JSON.stringify(record)); return readProgress(progressFile()); };
  const good = { version: 1, total: 3, finished: 1, tests: 4, open: ['a'], running: ['b'], updatedAt: 1_700_000_000_000 };
  it('takes the exact shape, and nothing else', () => {
    expect(read(good)).toEqual({ total: 3, finished: 1, tests: 4, open: ['a'], running: ['b'], updatedAt: 1_700_000_000_000 });
    expect(read({ ...good, running: undefined, updatedAt: undefined })).toEqual({ total: 3, finished: 1, tests: 4, open: ['a'], running: [], updatedAt: undefined });
    expect(read({ ...good, open: undefined })).toBeUndefined(); // the record of an older reporter shape names its open files
    for (const bad of [{ ...good, total: -1 }, { ...good, finished: -1 }, { ...good, tests: -1 }, { ...good, finished: 4 }, { ...good, tests: 1.5 }, { ...good, total: 2.5 }, { ...good, total: '3' }, { ...good, version: 2 }, 'not json', '[]', 'null']) expect(read(bad as never), JSON.stringify(bad)).toBeUndefined();
    expect(readProgress(join(dir, 'missing.json'))).toBeUndefined();
  });
  it('an updatedAt outside the Date range reads as absent, so the printer falls back to the read time (#9002)', () => {
    for (const updatedAt of [8.64e15 + 1, Number.MAX_SAFE_INTEGER]) {
      expect(read({ ...good, updatedAt })).toMatchObject({ total: 3, updatedAt: undefined });
      expect(() => new Date(read({ ...good, updatedAt })!.updatedAt ?? Date.now()).toISOString()).not.toThrow();
    }
    expect(read({ ...good, updatedAt: 8.64e15 })).toMatchObject({ updatedAt: 8.64e15 });
  });
  it('an unspawnable command is an error result, not a stall or a throw', async () => {
    const r = await execSuiteCommandWatched('/nonexistent/merge-train-6482', [], { cwd: dir, env: process.env, progressPath: progressFile(), stallMs: 60_000 });
    expect(r.code).not.toBe(0);
    expect(r.stalled).toBeUndefined();
    expect(String(r.error)).toMatch(/ENOENT/);
  });
  it('shows the time of the last result the reporter wrote, not the time it was read', async () => {
    const lines: string[] = [];
    const old = Date.UTC(2026, 11, 14, 16, 40, 0);
    await suite(standIn(`fs.writeFileSync(P,JSON.stringify({version:1,total:3,finished:1,tests:2,open:[],running:[],updatedAt:${old}}));setTimeout(()=>{fs.writeFileSync(R,${JSON.stringify(passingReport())});fs.writeFileSync(U,'{"version":1,"unhandledErrors":0}');},500);`), { stallSeconds: 30, log: (l: string) => lines.push(l) });
    expect(lines[0]).toContain('last result 2026-12-14T16:40:00.000Z');
  });
});

describe('#6482 the reporter and the progress record', () => {
  it('writes the files the run set out to do, then each finished file, with the files still open', () => {
    const path = join(dir, 'p.json');
    process.env.AMALIT_TRAIN_PROGRESS_FILE = path;
    try {
      const rep = new Reporter();
      rep.onTestRunStart([{ moduleId: '/w/a.test.ts' }, { moduleId: '/w/b.test.ts' }]);
      expect(readProgress(path)).toMatchObject({ total: 2, finished: 0, tests: 0, open: ['/w/a.test.ts', '/w/b.test.ts'], running: [] });
      rep.onTestCaseResult();
      rep.onTestModuleEnd({ moduleId: '/w/a.test.ts' });
      expect(readProgress(path)).toMatchObject({ total: 2, finished: 1, tests: 1, open: ['/w/b.test.ts'], running: [] });
      rep.onTestModuleEnd({ moduleId: '/w/a.test.ts' }); // a file counts once
      expect(readProgress(path)!.finished).toBe(1);
      expect(existsSync(`${path}.${process.pid}`)).toBe(false);
    } finally { delete process.env.AMALIT_TRAIN_PROGRESS_FILE; }
  });
  it('keeps the unhandled-error record, and writes no progress when no file is named', () => {
    const path = join(dir, 'u.json');
    process.env.AMALIT_TRAIN_UNHANDLED_FILE = path;
    try {
      const rep = new Reporter();
      rep.onTestRunStart([{ moduleId: '/w/a.test.ts' }]);
      rep.onTestRunEnd([], [new Error('x')]);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 1, unhandledErrors: 1 });
      expect(readdirNames(dir)).toEqual(['u.json']);
    } finally { delete process.env.AMALIT_TRAIN_UNHANDLED_FILE; }
  });
  it('shows a name from the batch as one printable short line, relative to the worktree', () => {
    expect(shownName('/w/src/a.test.ts', '/w')).toBe('src/a.test.ts');
    expect(shownName('/w/src/\u001b[31mred\nline.test.ts', '/w')).toBe('src/?[31mred?line.test.ts');
    expect(shownName('x'.repeat(500), '/w')).toHaveLength(200);
  });

  // The real Vitest, with the real reporter: one file passes, the other never returns.
  it('end to end: a real Vitest with a hung file is reported stalled after the first file finished, with the hung file open', async () => {
    mkdirSync(join(dir, 'src'));
    symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'));
    writeFileSync(join(dir, 'vitest.config.mjs'), "export default { test: { include: ['src/**/*.test.ts'], testTimeout: 3_600_000, pool: 'threads' } };\n");
    writeFileSync(join(dir, 'src/a.test.ts'), "import { it } from 'vitest';\nit('a', () => {});\n");
    writeFileSync(join(dir, 'src/hung.test.ts'), "import { it } from 'vitest';\nit('hung', async () => { await new Promise(() => setInterval(() => {}, 1000)); });\n");
    const vitest = (_c: string, args: string[]) => [process.execPath, [join(process.cwd(), 'node_modules/vitest/vitest.mjs'), ...args.slice(1)]];
    const r = await suite(vitest, { stallSeconds: 20 }, null);
    expect(r.status).toBe('ERROR');
    expect(r.stalled).toBe(true);
    expect(r.reason).toContain('suite stalled (full suite)');
    expect(r.reason).toContain('1 of 2 files finished');
    expect(r.reason).toContain('src/hung.test.ts');
    expect(r.reason).not.toContain('src/a.test.ts');
  }, 120_000);
});

const readdirNames = (d: string) => readdirSync(d).sort();

describe('#6482 test (the command) hands the stall time and the progress file to the suite run', () => {
  const run = async (extra: Record<string, unknown>) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mt6482-')));
    const worktree = join(root, 'worktree'), gitDir = join(root, 'git');
    mkdirSync(worktree); mkdirSync(gitDir);
    const state = { ...batch(), worktree, merged: [{ number: 1, head: '1'.repeat(40) }] };
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify(state));
    const git = vi.fn((_c: string, args: string[]) => ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDir}\n` : args.includes('HEAD') ? `${state.head}\n` : '' }));
    const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: git, checkTmpdir: vi.fn(), list: vi.fn(() => [{ status: 'ELIGIBLE', head: '1'.repeat(40) }]) };
    const seen: Record<string, unknown>[] = [];
    const commandRunner = vi.fn(async (_c: string, _a: string[], o: Record<string, unknown>) => {
      if (!o.report) return { code: 0 };
      seen.push(o);
      (o.onProgress as (p: unknown) => void)({ total: 4, finished: 1, tests: 3, open: [] });
      return { code: null, signal: 'SIGTERM', stalled: { idleSeconds: 77, finished: 1, tests: 3, total: 4, open: [`${worktree}/src/hung.test.ts`], started: true } };
    });
    const out = vi.fn(), err = vi.fn(), log = vi.fn();
    try {
      const code = await testCommand({ boundary: () => ({ ok: true, isolate: passThrough, databaseUrl: CHECKED_DB }), worktree, operator: 'Maren', tmpdir: root, train, commandRunner, out, err, log, ...extra });
      return { code, seen, log, out, result: JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8')) };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  it('defaults to 15 minutes, takes --stall-seconds, shows the progress, and a stalled run is exit 1 and an ERROR result', async () => {
    const d = await run({});
    expect(d.seen[0]).toMatchObject({ stallMs: 900_000, waitForFirstProgress: false });
    expect(String(d.seen[0]!.progressPath)).toMatch(/vitest\.json\.progress$/);
    expect(d.log).toHaveBeenCalledWith(expect.stringMatching(/merge-train test: full suite: 1 of 4 files finished, 3 test results, last result \d{4}-/));
    expect(d.code).toBe(1);
    expect(d.result.suite).toBe('ERROR');
    expect(d.result.reason).toMatch(/suite stalled \(full suite\): no new result for 77s.*src\/hung\.test\.ts/);
    expect(d.result.culprit).toBeNull();
    expect(d.result.dropped).toEqual([]);
    expect((await run({ stallSeconds: 120, useTestSlot: true, workers: 4 })).seen[0]).toMatchObject({ stallMs: 120_000, waitForFirstProgress: true });
  });
  it('with no runner given, the real one watches: a hung suite is stopped and the command ends with exit 1', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mt6482b-')));
    const worktree = join(root, 'worktree'), gitDir = join(root, 'git'), bin = join(root, 'bin');
    mkdirSync(worktree); mkdirSync(gitDir); mkdirSync(bin);
    writeFileSync(join(bin, 'tsc-slot'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'tsc-slot'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const state = { ...batch(), worktree };
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify(state));
    const git = vi.fn((_c: string, args: string[]) => ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDir}\n` : args.includes('HEAD') ? `${state.head}\n` : '' }));
    const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: git, checkTmpdir: vi.fn(), list: vi.fn(() => [{ status: 'ELIGIBLE', head: '1'.repeat(40) }]) };
    const hang = `const fs=require('fs');fs.writeFileSync(process.env.AMALIT_TRAIN_PROGRESS_FILE,JSON.stringify({version:1,total:2,finished:0,tests:0,open:['${worktree}/src/never.test.ts']}));setInterval(()=>{},1000);`;
    const isolate = (_c: string, a: string[]) => [process.execPath, ['-e', a[0] === 'vitest' ? hang : '0']];
    const out = vi.fn(), err = vi.fn();
    try {
      const code = await testCommand({ boundary: () => ({ ok: true, isolate, databaseUrl: CHECKED_DB }), worktree, operator: 'Maren', tmpdir: root, train, out, err, log: vi.fn(), stallSeconds: 1 });
      const result = JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8'));
      expect(code).toBe(1);
      expect(result.suite).toBe('ERROR');
      expect(result.reason).toContain('suite stalled (full suite)');
      expect(result.reason).toContain('src/never.test.ts');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});
