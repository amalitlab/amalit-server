// #8353 (follow-up to #8339): every scripts/diagnose test that runs a child does it through the shared bounded run
// (scripts/diagnose/boundedRun.mjs, the runner4448 helper moved out of that file), never through a bare spawnSync.
// A bare spawnSync with `timeout` only signals the child it started: one that ignores TERM, or a grandchild holding the
// pipes, keeps the call (and the whole vitest shard) waiting. Two pins:
//  1. the helper itself: a child that ignores TERM and a grandchild that holds its output are gone at the cap;
//  2. no diagnose test calls child_process.spawnSync directly (the files the issue names, and any later one).
// The scan in 2 names `spawnSync` only: `execSync`, `execFileSync`, `exec` and `spawn` are not scanned (#8480; snapshot2675.test.mjs
// uses an execFileSync, which is its own conversion).
import { test, expect, vi } from 'vitest';
import { readdirSync, readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { boundedRun, boundedSpawnSync } from './boundedRun.mjs';
import { isAlive } from './procAlive.mjs';

const here = dirname(fileURLToPath(import.meta.url));
vi.setConfig({ testTimeout: 30_000 });

test('a child that ignores TERM and a grandchild that holds the pipes are stopped at the cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bounded8353-'));
  try {
    const script = join(dir, 'hang.sh');
    writeFileSync(script, `#!/bin/bash\ntrap '' TERM HUP\n/bin/sleep 60 &\necho $! > '${dir}/grandchild.pid'\necho started\nwait\n`, { mode: 0o755 });
    const t0 = Date.now();
    const r = boundedSpawnSync('bash', [script], { timeout: 1500, allowTimeout: true });
    const took = Date.now() - t0;
    expect(r.timedOut).toBe(true);
    expect(took, `returned after ${took} ms, the cap is 1500`).toBeLessThan(10_000);
    expect(r.stdout).toContain('started');
    const pid = Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8'));
    // SIGKILL is delivered at once, but the kernel reaps the process a moment later: poll, do not assert in the same tick.
    for (let i = 0; i < 40 && isAlive(pid); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    expect(isAlive(pid), `grandchild ${pid} outlived the cap`).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run that hit the cap, or could not start, throws instead of reading as a non-zero exit', () => {
  expect(() => boundedSpawnSync('bash', ['-c', 'sleep 30'], { timeout: 500 })).toThrow(/hit its 500 ms cap/);
  expect(() => boundedSpawnSync('/nonexistent/bounded8353', [])).toThrow(/could not start/);
});

test('a runner that dies before the command finishes throws, it is not an ordinary exit', () => {
  // The output files cannot be created in a directory that is not there: the runner crashes before it starts the command.
  expect(() => boundedRun('true', [], { dir: '/nonexistent/bounded8353' })).toThrow(/runner died before the command finished/);
});

// #8480: the runner's crash reason keeps the END of its stderr (the Error line), not the Node source preamble at the start.
test('a runner that dies says why: the reason is in the message, not cut off after the preamble', () => {
  // Both ends mention ENOENT on some hosts, so the token that pins the END is Node's own last line of a crash, `Node.js v<version>`.
  expect(() => boundedRun('true', [], { dir: '/nonexistent/bounded8480' })).toThrow(/ENOENT[\s\S]*Node\.js v\d/);
});

// #8480: a run that is stopped says by what. All three read `timedOut: true`; none is an ordinary exit.
test('the cap is reported as reason "cap"', () => {
  const r = boundedSpawnSync('bash', ['-c', 'sleep 30'], { timeout: 500, allowTimeout: true });
  expect(r).toMatchObject({ timedOut: true, reason: 'cap' });
});

test('the outer backstop is reported as the backstop, not as a failure to start', () => {
  // The cap is far off and the backstop is brought forward below it, so spawnSync's own timeout fires first.
  const t0 = Date.now();
  const r = boundedSpawnSync('bash', ['-c', 'sleep 30'], { timeout: 20_000, backstopSlackMs: -19_000, allowTimeout: true });
  expect(r).toMatchObject({ timedOut: true, reason: 'backstop' });
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(() => boundedSpawnSync('bash', ['-c', 'sleep 30'], { timeout: 20_000, backstopSlackMs: -19_000 })).toThrow(/outer backstop/);
});

// #8720: the liveness check the tests below rely on. A killed child whose parent never reaps it is a zombie: `kill(pid, 0)`
// still succeeds on it, and isAlive must read it as dead. The parent here forks the child and never waits, like the
// reaping-less parent a CI container can leave behind. It sets SIGCHLD back to its default first: a parent that inherited
// SIGCHLD ignored (a shell cannot undo that) has its children reaped by the kernel, and no zombie is ever made.
test('isAlive reads a zombie as dead, and a running process as alive', async () => {
  const neverWaits = [
    'import os, signal, sys, time',
    'signal.signal(signal.SIGCHLD, signal.SIG_DFL)',
    'pid = os.fork()',
    'if pid == 0:',
    '    time.sleep(60)',
    '    os._exit(0)',
    'print(pid, flush=True)',
    'time.sleep(20)',
  ].join('\n');
  const parent = spawn('python3', ['-I', '-c', neverWaits], { stdio: ['ignore', 'pipe', 'ignore'] });
  let pid = null; // the child's pid, once known: the `finally` kills it too, so a failing pin leaves no 60 s sleeper
  try {
    pid = Number(await new Promise((resolve, reject) => {
      parent.stdout.once('data', (d) => resolve(String(d).trim()));
      parent.once('error', reject);
    }));
    expect(isAlive(pid)).toBe(true);
    process.kill(pid, 'SIGKILL');
    const state = () => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^\d+ \(.*\) /, '')[0]; } catch { return null; } };
    for (let i = 0; i < 40 && state() !== 'Z'; i++) await new Promise((r) => setTimeout(r, 50));
    expect(state(), 'the killed child is a zombie (its parent never reaps it)').toBe('Z');
    expect(() => process.kill(pid, 0), 'signal 0 still reaches a zombie').not.toThrow();
    expect(isAlive(pid)).toBe(false);
  } finally {
    // The child first: while the parent lives it still holds the child (a zombie at worst), so the pid cannot have been reused.
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    parent.kill('SIGKILL');
  }
});

test('a runner stopped from outside with TERM is reported as killed, and its group goes with it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bounded8480t-'));
  try {
    const r = boundedSpawnSync('bash', ['-c', `sleep 60 & echo $! > '${dir}/bg.pid'; kill -TERM $PPID; sleep 30`], { timeout: 20_000, allowTimeout: true });
    expect(r).toMatchObject({ timedOut: true, reason: 'killed:SIGTERM' });
    const pid = Number(readFileSync(join(dir, 'bg.pid'), 'utf8'));
    for (let i = 0; i < 40 && isAlive(pid); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    expect(isAlive(pid), `background child ${pid} outlived the TERM to its runner`).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(() => boundedSpawnSync('bash', ['-c', 'kill -TERM $PPID; sleep 30'], { timeout: 20_000 })).toThrow(/killed from outside \(SIGTERM\)/);
});

// #8789 / #8782: a TERM that reaches the runner right after it spawns the command must still take the group down. The runner
// used to install its TERM/INT/HUP handlers after `spawn`, so a signal in between took the default action: the runner died and
// nothing killed the group. The preload holds the runner for 500 ms right after `spawn` returns (the window, made wide), and
// the command signals its runner at once; the background child must be gone, the same as when the signal comes later.
test('a TERM that reaches the runner right after it spawns the command still takes the group down', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bounded8789-'));
  try {
    const preload = join(dir, 'hold-after-spawn.cjs');
    writeFileSync(preload, [
      "const cp = require('node:child_process');",
      'const spawn = cp.spawn;',
      'cp.spawn = (...args) => {',
      '  const child = spawn(...args);',
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);',
      '  return child;',
      '};',
    ].join('\n'));
    const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${preload}`.trim() };
    const r = boundedSpawnSync('bash', ['-c', `sleep 60 & echo $! > '${dir}/bg.pid'; kill -TERM $PPID; sleep 30`], { timeout: 20_000, allowTimeout: true, env });
    expect(r).toMatchObject({ timedOut: true, reason: 'killed:SIGTERM' });
    const pid = Number(readFileSync(join(dir, 'bg.pid'), 'utf8'));
    for (let i = 0; i < 40 && isAlive(pid); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    const alive = isAlive(pid);
    if (alive) process.kill(pid, 'SIGKILL'); // a failing pin leaves no 60 s sleeper
    expect(alive, `background child ${pid} outlived a TERM that came right after spawn`).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a runner killed from outside with KILL is reported as killed (its group is not taken down: a header limit)', () => {
  // $PPID is the runner. The sleep outlives it for a moment and ends on its own.
  const r = boundedSpawnSync('bash', ['-c', 'kill -KILL $PPID; sleep 2'], { timeout: 20_000, allowTimeout: true });
  expect(r).toMatchObject({ timedOut: true, reason: 'killed:SIGKILL' });
});

// #8480: pins what the header says. A command killed by a signal is status 128 and signal null.
test('a command killed by a signal reads as status 128 with signal null', () => {
  expect(boundedSpawnSync('bash', ['-c', 'kill -KILL $$'])).toMatchObject({ status: 128, signal: null, timedOut: false, reason: null });
});

// #8480: the group is killed again when the command exits, so nothing it started is left (the header's claim, which had no test).
test('a background child of a command that exits normally is gone when the run returns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bounded8480-'));
  try {
    const r = boundedSpawnSync('bash', ['-c', `sleep 60 & echo $! > '${dir}/bg.pid'; exit 0`]);
    expect(r).toMatchObject({ status: 0, timedOut: false });
    const pid = Number(readFileSync(join(dir, 'bg.pid'), 'utf8'));
    for (let i = 0; i < 40 && isAlive(pid); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    expect(isAlive(pid), `background child ${pid} outlived the command`).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a command that finishes returns its status and both streams, as spawnSync does', () => {
  const r = boundedSpawnSync('bash', ['-c', 'echo out; echo err >&2; exit 3'], { cwd: tmpdir() });
  expect(r).toMatchObject({ status: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
});

const CONVERTED = [
  'cleanup2629', 'cleanup', 'entry2619', 'entry2627', 'interval2624', 'load5841', 'load5845',
  'messages2628', 'preload5845', 'preload6160', 'runner2619', 'safety2619', 'runner4448',
].map((n) => `${n}.test.mjs`);

test('the files the issue names are all still there (the scan below is not vacuous)', () => {
  for (const f of CONVERTED) expect(existsSync(join(here, f)), f).toBe(true);
});

test.each(readdirSync(here).filter((f) => f.endsWith('.test.mjs') && f !== 'boundedRun8353.test.mjs'))(
  '%s runs no child with a bare spawnSync',
  (file) => {
    const src = readFileSync(join(here, file), 'utf8');
    expect(src.match(/\bspawnSync\b/g) ?? [], `${file} still names spawnSync: use boundedSpawnSync from ./boundedRun.mjs`).toEqual([]);
  },
);
