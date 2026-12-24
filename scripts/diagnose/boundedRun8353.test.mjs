// #8353 (follow-up to #8339): every scripts/diagnose test that runs a child does it through the shared bounded run
// (scripts/diagnose/boundedRun.mjs, the runner4448 helper moved out of that file), never through a bare spawnSync.
// A bare spawnSync with `timeout` only signals the child it started: one that ignores TERM, or a grandchild holding the
// pipes, keeps the call (and the whole vitest shard) waiting. Two pins:
//  1. the helper itself: a child that ignores TERM and a grandchild that holds its output are gone at the cap;
//  2. no diagnose test calls child_process.spawnSync directly (the files the issue names, and any later one).
import { test, expect, vi } from 'vitest';
import { readdirSync, readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { boundedRun, boundedSpawnSync } from './boundedRun.mjs';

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
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    expect(alive(), `grandchild ${pid} outlived the cap`).toBe(false);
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
