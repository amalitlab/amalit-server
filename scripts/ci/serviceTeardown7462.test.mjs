// #7462 (gate CHECKED T1 by Xanthe, 2026-12-20): a hung service-container teardown must not hold a required check.
// On 2026-12-20 four test jobs passed their suite and then stalled for 40+ minutes in the runner's own "Stop containers"
// post step. That step prints the service container's whole log before it removes the container. Each stalled log
// ends inside one line: the #6792 slow-statement log of skillPlan's 33 MB properties INSERT, bind parameters in full.
//
// No Actions run and no database: the pins read the real test.yml, and run the real stop script through bash with
// stand-ins for docker and sudo on PATH.
//
// Pins, for both test jobs (test-shard and test-related):
//   1. the cause: the throwaway cluster cuts each logged bind parameter at 1 kB, and the settings check waits for it;
//   2. the #6792 evidence step cuts each printed log line at 4 kB, so it cannot stall the same way on a failed run;
//   3. the bound: the LAST step stops the cluster through scripts/ci/stop-service-container.sh, if: always(),
//      continue-on-error, with a cap well under the 10 min of acceptance (a); it comes after the suite and the
//      #6792/#4377 evidence steps, whose conditions are unchanged (acceptance (b));
//   4. the script reads the log path first, stops the container with a short grace, empties its json-file log and
//      exits 0; on a job that is not green, after the stop and before the empty, it prints a bounded copy of the log,
//      which would otherwise be lost, from the daemon or, if that fails, from the log file;
//   5. the script ends within its own deadlines when docker hangs, and still exits 0, so it never fails the job; a
//      failed stop still empties the log, and a failed empty is a warning, never a failure;
//   6. the check names are unchanged (acceptance (c)): the job ids and the `test` aggregator's inputs.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const SCRIPT = join(repo, 'scripts', 'ci', 'stop-service-container.sh');
const wf = () => parse(readFileSync(join(repo, '.github/workflows/test.yml'), 'utf8'));
const JOBS = ['test-shard', 'test-related'];
const STEP = "Stop the test cluster before the runner's teardown (#7462)";

const named = (steps, prefix) => {
  const i = steps.findIndex((s) => typeof s.name === 'string' && s.name.startsWith(prefix));
  expect(i, `step "${prefix}"`).toBeGreaterThanOrEqual(0);
  return i;
};

test.each(JOBS)('1. %s: the throwaway cluster logs each bind parameter cut at 1 kB, and waits until it applies', (job) => {
  const steps = wf().jobs[job].steps;
  const run = steps[named(steps, 'Run the throwaway test cluster without durability (#3877)')].run;
  expect(run).toContain(`-c "ALTER SYSTEM SET log_parameter_max_length = 1024"`);
  // The setting is set before the reload, and the settings check below it compares it too.
  expect(run.indexOf('log_parameter_max_length = 1024')).toBeLessThan(run.indexOf('SELECT pg_reload_conf()'));
  expect(run).toContain("current_setting('log_parameter_max_length')");
  expect(run).toContain('[ "$got" = "offoffoff30s1kB" ] && exit 0');
});

test.each(JOBS)('2. %s: the #6792 evidence step prints the service log with each line cut at 4 kB', (job) => {
  const steps = wf().jobs[job].steps;
  const run = steps[named(steps, 'Postgres evidence for a failed test step (#6792)')].run;
  expect(run).toContain('docker logs --timestamps ${{ job.services.postgres.id }} 2>&1 | cut -c1-4096');
  expect(run).not.toMatch(/docker logs --timestamps \$\{\{ job\.services\.postgres\.id \}\} 2>&1\n/);
});

test.each(JOBS)('3. %s: the last step stops the cluster, after the suite and the evidence, and cannot fail the job', (job) => {
  const steps = wf().jobs[job].steps;
  const last = steps[steps.length - 1];
  expect(last.name).toBe(STEP);
  expect(last.if).toBe('always()');
  expect(last['continue-on-error']).toBe(true);
  // Acceptance (a): 10 minutes. The step's own cap plus the runner's now-empty print and remove stay well under it.
  expect(last['timeout-minutes']).toBeLessThanOrEqual(3);
  expect(last.env).toEqual({ SERVICE_ID: '${{ job.services.postgres.id }}', JOB_STATUS: '${{ job.status }}' });
  expect(last.run).toBe('scripts/ci/stop-service-container.sh "$SERVICE_ID" "$JOB_STATUS"');
  // Acceptance (b): everything that reads the cluster runs first, with its condition as before.
  const at = steps.length - 1;
  expect(named(steps, 'Run vitest suite')).toBeLessThan(at);
  const evidence = named(steps, 'Postgres evidence for a failed test step (#6792)');
  expect(evidence).toBeLessThan(at);
  expect(steps[evidence].if).toMatch(/^failure\(\) && /);
  const checkpoints = named(steps, 'Checkpoint log of the test cluster (#4377)');
  expect(checkpoints).toBeLessThan(at);
  expect(steps[checkpoints].if).toBe('always()');
  // The suite step itself is not continue-on-error, so a failed test still fails the job.
  expect(steps[named(steps, 'Run vitest suite')]['continue-on-error']).toBeUndefined();
  // Only one such step.
  expect(steps.filter((s) => s.name === STEP)).toHaveLength(1);
});

// A PATH holding stand-ins for docker and sudo that append each call to a file, and the real coreutils (timeout).
const sandbox = (dockerBody) => {
  const dir = mkdtempSync(join(tmpdir(), 'stop-service-7462-'));
  const calls = join(dir, 'calls.txt');
  const log = join(dir, 'container-json.log');
  writeFileSync(log, 'x'.repeat(64 * 1024));
  const write = (name, body) => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  write('docker', dockerBody.replace('$LOG', log));
  write('sudo', '[ "$1" = "-n" ] && shift; exec "$@"');
  return { dir, calls, log, path: `${dir}:${process.env.PATH}` };
};
const run = (sb, args, extraEnv = {}, timeout = 30_000) => {
  const started = Date.now();
  const r = spawnSync('bash', [SCRIPT, ...args], {
    env: { PATH: sb.path, ...extraEnv }, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  });
  return { ...r, ms: Date.now() - started, calls: existsSync(sb.calls) ? readFileSync(sb.calls, 'utf8').trim().split('\n') : [] };
};

const sh = (sb, args, env) => run(sb, args, env);
const quick = { STOP_SERVICE_STOP_DEADLINE_S: '1', STOP_SERVICE_CALL_DEADLINE_S: '1', STOP_SERVICE_PRINT_DEADLINE_S: '1', STOP_SERVICE_KILL_AFTER_S: '1' };
const INSPECT = 'docker inspect --format {{.LogPath}} abc123';
const STOP = 'docker stop --time 5 abc123';
const LOGS = 'docker logs --timestamps --tail 2000 abc123';

test('4. a green job: the script reads the log path, stops the container with a 5 s grace, empties its log, exits 0', () => {
  const sb = sandbox('case "$1" in inspect) echo "$LOG" ;; logs) echo should-not-print ;; *) : ;; esac');
  try {
    const r = sh(sb, ['abc123', 'success']);
    expect(r.error).toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual([INSPECT, STOP, `sudo -n truncate -s 0 ${sb.log}`]);
    expect(readFileSync(sb.log, 'utf8')).toBe('');
    expect(r.stdout).toContain('stopped abc123');
    expect(r.stdout).toContain(`emptied its log (${sb.log})`);
    expect(r.stdout).not.toContain('::warning::');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test.each(['failure', 'cancelled', ''])('4b. job status %j: a bounded copy of the log is printed after the stop, before the empty', (status) => {
  // The daemon gives the last 2000 lines (--tail 2000); one of them is 10 kB and comes out cut at 4096 bytes.
  const sb = sandbox(`case "$1" in
    inspect) echo "$LOG" ;;
    logs) for i in $(seq 1 1999); do echo "line-$i"; done; printf 'z%.0s' $(seq 1 10240); echo ;;
    *) : ;;
  esac`);
  try {
    const r = sh(sb, ['abc123', status]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual([INSPECT, STOP, LOGS, `sudo -n truncate -s 0 ${sb.log}`]);
    const body = r.stdout.split('::group::')[1].split('::endgroup::')[0].split('\n').slice(1, -1);
    expect(body).toHaveLength(2000);
    expect(body[0]).toBe('line-1');
    expect(body[1999]).toBe('z'.repeat(4096));
    expect(r.stdout).not.toContain('::warning::');
    expect(readFileSync(sb.log, 'utf8')).toBe('');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test.each([
  ['hangs', 'exec sleep 600'],
  ['fails', 'echo daemon-error; exit 1'],
])('4c. docker logs %s: a warning, then the last 4 MB of the log file is the copy, then the empty', (_what, logsBody) => {
  const sb = sandbox(`case "$1" in inspect) echo "$LOG" ;; logs) ${logsBody} ;; *) : ;; esac`);
  try {
    const r = sh(sb, ['abc123', 'failure'], quick);
    expect(r.error, 'the script did not finish in time').toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual([INSPECT, STOP, LOGS, `sudo -n tail -c 4194304 ${sb.log}`, `sudo -n truncate -s 0 ${sb.log}`]);
    expect(r.stdout).toContain('::warning::stop-service-container: docker logs did not give the copy');
    // The file holds one 64 kB line: the copy is that line cut at 4096 bytes.
    const fileCopy = r.stdout.split('::group::Service container log file')[1].split('::endgroup::')[0].split('\n').slice(1, -1);
    expect(fileCopy).toEqual(['x'.repeat(4096)]);
    expect(r.stdout).not.toContain('no copy of the service log could be kept');
    expect(readFileSync(sb.log, 'utf8')).toBe('');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('5. a hung docker cannot hold the step: each call ends at its deadline and the script still exits 0', () => {
  // `exec sleep` so that timeout's signal reaches the sleeping process itself.
  const sb = sandbox('exec sleep 600');
  try {
    const r = sh(sb, ['abc123', 'cancelled'], quick);
    expect(r.error, 'the script did not finish in time').toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    // Three bounded docker calls (inspect, stop, logs), about 1 s each; the log path is then unknown, so there is
    // no file copy and no truncate, and both are warnings.
    expect(r.ms).toBeLessThan(12_000);
    expect(r.calls).toEqual([INSPECT, STOP, LOGS]);
    expect(r.stdout).toContain("::warning::stop-service-container: no copy of the service log could be kept (path '')");
    expect(r.stdout).toContain('::warning::stop-service-container: docker stop did not finish');
    expect(r.stdout).toContain("::warning::stop-service-container: did not empty its log (path '')");
    expect(readFileSync(sb.log, 'utf8')).toHaveLength(64 * 1024);
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('5b. a process that ignores TERM is killed at the deadline plus the kill delay', () => {
  const sb = sandbox(`case "$1" in inspect) echo "$LOG" ;; stop) trap '' TERM; sleep 600 >/dev/null 2>&1 & wait ;; *) : ;; esac`);
  try {
    const r = sh(sb, ['abc123', 'success'], quick);
    expect(r.error, 'the script did not finish in time').toBeUndefined();
    expect(r.status, r.stderr).toBe(0);
    expect(r.ms).toBeLessThan(10_000);
    expect(r.stdout).toContain('::warning::stop-service-container: docker stop did not finish');
    // The path was read before the stop, so the log is still emptied.
    expect(readFileSync(sb.log, 'utf8')).toBe('');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('5c. a failed empty (no sudo, or no log path) is a warning and the script still exits 0', () => {
  for (const docker of ['case "$1" in inspect) echo "$LOG" ;; *) : ;; esac', 'case "$1" in inspect) echo ;; *) : ;; esac']) {
    const sb = sandbox(docker);
    writeFileSync(join(sb.dir, 'sudo'), '#!/usr/bin/env bash\nexit 1\n');
    try {
      const r = sh(sb, ['abc123', 'success']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('::warning::stop-service-container: did not empty its log');
      expect(readFileSync(sb.log, 'utf8')).toHaveLength(64 * 1024);
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  }
});

test('5d. with no container id the script does nothing and exits 0', () => {
  const sb = sandbox(':');
  try {
    const r = sh(sb, ['', 'failure']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual([]);
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('6. the check names are unchanged: the job ids and the inputs of the `test` aggregator', () => {
  const jobs = wf().jobs;
  expect(Object.keys(jobs)).toEqual(['node-regressions', 'scope', 'test-shard', 'test-related', 'test']);
  // Each check's name, exactly as on main at 137a9dc299: the two test jobs carry a display name, the rest are named by id.
  expect(Object.fromEntries(Object.entries(jobs).map(([id, j]) => [id, j.name]))).toEqual({
    'node-regressions': undefined,
    scope: undefined,
    'test-shard': "test-shard (${{ matrix.shard }}${{ matrix.pg == 16 && ', pg16' || '' }})",
    'test-related': 'test-related (${{ matrix.shard }})',
    test: undefined,
  });
  expect(jobs.test.needs).toEqual(['scope', 'test-shard', 'test-related', 'node-regressions']);
});
