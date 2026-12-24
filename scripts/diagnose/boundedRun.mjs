// #8339 / #8353: the one bounded run of a child for every scripts/diagnose test (moved here from runner4448.test.mjs).
//
// A bare spawnSync with `timeout` signals only the child it started: a child that ignores TERM, or a grandchild holding
// the pipes, keeps the call waiting and so holds the vitest shard. boundedRun runs the command in its own process group,
// with its output in files rather than pipes; at the cap the whole group gets SIGKILL, and the group is killed again when
// the command exits, so nothing it started is left. spawnSync's own timeout stays as the outer backstop.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const DEFAULT_CAP_MS = 20_000;

const GROUP_RUNNER = `
const { spawn } = require('node:child_process');
const { openSync, writeFileSync } = require('node:fs');
const [capMs, outFile, errFile, cmd, ...args] = process.argv.slice(1);
const c = spawn(cmd, args, { detached: true, stdio: ['ignore', openSync(outFile, 'w'), openSync(errFile, 'w')], env: process.env });
let timedOut = false;
const killGroup = () => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} };
const t = setTimeout(() => { timedOut = true; writeFileSync(outFile + '.timedout', '1'); killGroup(); }, Number(capMs));
// The outer spawnSync backstop signals this runner, not the workload: take the group down with it.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { writeFileSync(outFile + '.timedout', '1'); killGroup(); process.exit(124); });
c.on('error', () => { clearTimeout(t); process.exit(127); });
c.on('exit', (code, signal) => { clearTimeout(t); killGroup(); process.exit(code ?? (signal ? 128 : 1)); });
`;
export function boundedRun(cmd, args, { env, capMs = DEFAULT_CAP_MS, dir, cwd }) {
  // run.out and run.err are overwritten by each run and read straight after it; the .timedout marker says the cap fired, out of band of the exit status.
  const outFile = join(dir, 'run.out'), errFile = join(dir, 'run.err');
  rmSync(outFile + '.timedout', { force: true });
  const r = spawnSync(process.execPath, ['-e', GROUP_RUNNER, String(capMs), outFile, errFile, cmd, ...args], { env, cwd, stdio: 'ignore', timeout: capMs + 10_000 });
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  return { status: r.status, stdout: read(outFile), stderr: read(errFile), timedOut: existsSync(outFile + '.timedout') || r.signal !== null };
}

/**
 * A drop-in for `spawnSync(cmd, args, { cwd, env, timeout })` with the group bound: `timeout` is the cap in ms (default
 * DEFAULT_CAP_MS). Returns { status, signal, stdout, stderr, timedOut } with both streams as strings; nothing else of
 * spawnSync's options is read (no `input`, no `encoding`, output is always utf8).
 */
export function boundedSpawnSync(cmd, args, { cwd, env, timeout = DEFAULT_CAP_MS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bounded-run-'));
  try {
    const r = boundedRun(cmd, args, { env, cwd, capMs: timeout, dir });
    return { ...r, signal: null };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
