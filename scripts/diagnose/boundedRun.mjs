// #8339 / #8353: the one bounded run of a child for every scripts/diagnose test (moved here from runner4448.test.mjs).
//
// A bare spawnSync with `timeout` signals only the child it started: a child that ignores TERM, or a grandchild holding
// the pipes, keeps the call waiting and so holds the vitest shard. boundedRun runs the command in its own process group,
// with its output in files rather than pipes; at the cap the whole group gets SIGKILL, and the group is killed again when
// the command exits, so nothing it started is left. spawnSync's own timeout stays as the outer backstop.
//
// What it does not do (#8480): a descendant that calls setsid leaves the group and survives the kill; a runner killed with
// SIGKILL from outside cannot take its group down (a TERM, INT or HUP can, and does). A run that is stopped for any reason
// is reported with `timedOut: true` and a `reason` ('cap', 'backstop' or 'killed:<SIGNAL>'), never as an ordinary exit.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const DEFAULT_CAP_MS = 20_000;

const LAUNCH_FAILED = 'bounded-run: could not start ';
const GROUP_RUNNER = `
const LAUNCH_FAILED = ${JSON.stringify(LAUNCH_FAILED)};
const { spawn } = require('node:child_process');
const { openSync, writeFileSync } = require('node:fs');
const [capMs, outFile, errFile, cmd, ...args] = process.argv.slice(1);
// The handlers come BEFORE spawn (#8789, #8782): a signal that reaches the runner between spawn and a later install takes the default
// action, the runner dies and nothing kills the group. A handler runs from the event loop, after the synchronous code that assigns
// \`c\`, so it never sees it unassigned.
let c;
const killGroup = () => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} };
let t;
// The outer spawnSync backstop signals this runner, not the workload: take the group down with it.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { writeFileSync(outFile + '.timedout', 'killed:' + sig); killGroup(); process.exit(124); });
c = spawn(cmd, args, { detached: true, stdio: ['ignore', openSync(outFile, 'w'), openSync(errFile, 'w')], env: process.env });
t = setTimeout(() => { writeFileSync(outFile + '.timedout', 'cap'); killGroup(); }, Number(capMs));
c.on('error', (e) => { clearTimeout(t); writeFileSync(errFile, LAUNCH_FAILED + cmd + ': ' + e.message + '\\n'); writeFileSync(outFile + '.done', '127'); process.exit(127); });
c.on('exit', (code, signal) => { clearTimeout(t); killGroup(); const status = code ?? (signal ? 128 : 1); writeFileSync(outFile + '.done', String(status)); process.exit(status); });
`;
// `backstopSlackMs` is how long after the cap the outer spawnSync gives up on the runner (a test shortens it, even below zero, to reach the backstop).
export function boundedRun(cmd, args, { env, capMs = DEFAULT_CAP_MS, dir, cwd, backstopSlackMs = 10_000 }) {
  // run.out and run.err are overwritten by each run and read straight after it; the .timedout marker says the cap fired, out of band of the exit status.
  const outFile = join(dir, 'run.out'), errFile = join(dir, 'run.err');
  rmSync(outFile + '.timedout', { force: true });
  rmSync(outFile + '.done', { force: true });
  const r = spawnSync(process.execPath, ['-e', GROUP_RUNNER, String(capMs), outFile, errFile, cmd, ...args], { env, cwd, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: capMs + backstopSlackMs });
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
  // spawnSync's own timeout reports as an ETIMEDOUT error with the kill signal: that is the backstop, not a failure to start.
  const backstop = r.error?.code === 'ETIMEDOUT';
  const marker = existsSync(outFile + '.timedout') ? readFileSync(outFile + '.timedout', 'utf8') : '';
  const timedOut = marker !== '' || r.signal !== null || backstop;
  // Why it stopped: the cap (the runner's timer), the backstop (spawnSync's timeout), or a signal sent to the runner from outside.
  const reason = !timedOut ? null : backstop ? 'backstop' : marker === 'cap' ? 'cap' : marker !== '' ? marker : `killed:${r.signal}`;
  // The runner writes .done as it exits with the command's status. No marker and no cap means the runner itself died
  // (an unwritable output file, a crash in it): its own exit status says nothing about the command, so it is never returned as one.
  if (!r.error && !timedOut && !existsSync(outFile + '.done')) throw new Error(`bounded run of ${cmd}: the runner died before the command finished (status ${r.status}): ${String(r.stderr ?? '').trim().slice(-400)}`);
  return { status: r.status, stdout: read(outFile), stderr: read(errFile), timedOut, reason, error: backstop ? undefined : r.error };
}

/**
 * A drop-in for `spawnSync(cmd, args, { cwd, env, timeout })` with the group bound: `timeout` is the cap in ms (default
 * DEFAULT_CAP_MS; 0 is a cap of 0 ms, not "no timeout" as it is for spawnSync). Returns { status, signal, stdout, stderr,
 * timedOut, reason } with both streams as strings; `signal` is always null: a command killed by a signal reads as status 128.
 * Nothing else of spawnSync's options is read (no `input`, no `encoding`, output is always utf8).
 *
 * A run that did not finish on its own is never returned as an ordinary non-zero exit, so an `expect(status).not.toBe(0)`
 * cannot pass on a hung or unlaunchable child: it throws when the cap fired, when the command could not be started, or
 * when the runner itself failed. A test that expects the cap to fire passes `allowTimeout: true` and reads `timedOut`.
 */
export function boundedSpawnSync(cmd, args, { cwd, env, timeout = DEFAULT_CAP_MS, allowTimeout = false, backstopSlackMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bounded-run-'));
  try {
    const r = boundedRun(cmd, args, { env, cwd, capMs: timeout, dir, backstopSlackMs });
    if (r.error) throw new Error(`bounded run of ${cmd}: the runner failed to start: ${r.error.message}`);
    const stopped = r.reason === 'cap' ? `hit its ${timeout} ms cap and its process group was killed`
      : r.reason === 'backstop' ? `was stopped by the outer backstop (the runner did not finish ${timeout} ms plus the slack)`
        : `was stopped because its runner was killed from outside (${String(r.reason).replace('killed:', '')})`;
    if (r.timedOut && !allowTimeout) throw new Error(`bounded run of ${cmd} ${stopped}; stdout: ${JSON.stringify(r.stdout.slice(-300))} stderr: ${JSON.stringify(r.stderr.slice(-300))}`);
    if (r.status === 127 && r.stderr.startsWith(LAUNCH_FAILED)) throw new Error(r.stderr.trim());
    if (r.status === null && !r.timedOut) throw new Error(`bounded run of ${cmd} ended with no exit status`);
    return { ...r, signal: null };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
