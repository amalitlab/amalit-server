// #9148 item 3: the minute-by-minute sampler in test.yml's two test lanes (test-shard and test-related) prints the load as well as
// memory. It recorded memory only, so a shard that ran 1.4 to 2.1 times slower (run 52220052133) could be inferred from timings but
// not shown. This pins that both loops carry /proc/loadavg and a short vmstat (its `st` column is CPU stolen by the host), and
// that what they add to a public log is small and holds numbers and column names only (nothing secret). The commands are run, so a
// mistyped one fails here and not in a shard.
// #9241: every line of the sampler section of the step's run text is judged, not only the loop body. Accepted limit: the section
// ends at the first line that is the EXIT trap, so a later duplicate of that line is not judged (it is outside the sampler).
// #9302: the step's other keys are judged too (shell, env, working-directory, anything else), because a key outside the run text
// (`shell: bash -x`) changes what the public log prints without touching a line of it. The key set and every value are exact.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
const wf = parse(readFileSync(join(repo, '.github/workflows/test.yml'), 'utf8'));

/** The loop body of every sampler in the workflow: the one line that echoes `[sampler] <date>`, with the job it is in. */
const samplers = [];
/** #9241: the whole run step of each sampler lane, to judge every line of its sampler section, not only the loop body. */
const steps = [];
for (const [job, def] of Object.entries(wf.jobs)) {
  for (const step of def.steps ?? []) {
    if (typeof step.run !== 'string') continue;
    const line = step.run.split('\n').find((l) => /echo "\[sampler\] \$\(date/.test(l));
    if (line) {
      samplers.push({ job, line: line.trim() });
      steps.push({ job, text: step.run, step });
    }
  }
}

/** The commands of a loop body that print the load: its `;`-separated parts that name /proc/loadavg or vmstat. */
const loadPart = (line) => line.split('; ').filter((part) => /loadavg|vmstat/.test(part)).join('; ');
/** #9168: every `; `-separated part of the loop body, whole. The public CI log prints what each one prints, so the list is closed. */
const ALLOWED_PARTS = [
  'echo "[sampler] $(date -u +%FT%TZ)"',
  'free -m',
  'df -h /',
  'ps -eo rss,comm --sort=-rss | head -5',
  'cat /proc/loadavg',
  'vmstat 1 2 | tail -n 3',
];
/**
 * #9241: the sampler section of a run step, line by line: from the step's first line to the EXIT trap that stops the sampler. Every
 * line must be exactly one of these, in this order; the loop-body line is the one whose parts are ALLOWED_PARTS. A line added
 * anywhere in the section (before the nproc echo, on the `while :; do` line, on its own line in the loop) is not in the list, so it
 * fails here: it would run on the runner and print into the public log.
 */
const BODY = Symbol('loop body');
const SECTION = [
  'read -r up _ < /proc/uptime',
  'export WATCHDOG_STEP_STARTED_AT=${up%.*}',
  'echo "[sampler] nproc=$(nproc)"',
  '(',
  'set +e',
  `trap 'kill "$nap" 2>/dev/null; exit 0' TERM`,
  'while :; do',
  BODY,
  'sleep 60 >/dev/null 2>&1 & nap=$!; wait "$nap"',
  'done',
  ') &',
  'sampler=$!',
  `trap 'kill "$sampler" 2>/dev/null || true' EXIT`,
];
/** What is wrong with the sampler section of one run step's text: an empty list when every line is allowed. */
function samplerSectionProblems(text) {
  const lines = text.split('\n').map((l) => l.trim());
  const end = lines.indexOf(SECTION[SECTION.length - 1]);
  if (end < 0) return ['the EXIT trap that ends the sampler section is missing'];
  const section = lines.slice(0, end + 1);
  const problems = [];
  if (section.length !== SECTION.length) problems.push(`the section has ${section.length} lines, expected ${SECTION.length}`);
  section.forEach((line, i) => {
    const want = SECTION[i];
    if (want === BODY) {
      for (const part of line.split('; ')) if (!ALLOWED_PARTS.includes(part)) problems.push(`line ${i + 1}: part not allowed: ${part}`);
    } else if (line !== want) problems.push(`line ${i + 1}: not allowed here: ${line}`);
  });
  return problems;
}
/**
 * #9302: what test.yml has around the sampler, exactly. A key outside the run text changes what the public log prints without
 * touching a line of it (`shell: bash -x`; BASH_ENV, SHELLOPTS or PS4 in an env block), so for each lane this pins:
 *   - the sampler step's keys other than `run`: the key set and every value, `env` included (an unknown key fails, so does a missing
 *     one). `shell` and `working-directory` are absent on purpose: the default shell is the one the run text was judged for;
 *   - the job's `env`, and that neither the job nor the workflow has `defaults` or (workflow) `env`;
 *   - that no step of the job writes to $GITHUB_ENV or $GITHUB_PATH (an earlier step could set BASH_ENV or SHELLOPTS for this one).
 * Accepted limit: an action a step `uses` could write those files too; its code is not read here.
 */
const SAMPLER_STEP_ENV = {
  AMALIT_TEST_MAX_WORKERS: "${{ github.event.repository.private && '2' || '3' }}",
  VITEST_TIMEOUT_ARGS: "${{ github.event.repository.private && '--testTimeout=30000 --hookTimeout=60000' || '' }}",
  WATCHDOG_MINUTES: '40',
  WATCHDOG_STEP_TIMEOUT_MINUTES: '45',
};
const JOB_ENV_SHARED = {
  AMALIT_TEST_SLOW: '1',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/hadron_test',
  TEST_DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/hadron_test',
};
const EXPECTED_JOBS = {
  'test-shard': {
    env: { ...JOB_ENV_SHARED, SHARD_TOTAL: '12', TEST_EXPECT_TX_TIMEOUT: "${{ matrix.pg == 17 && '1' || '' }}" },
    step: {
      name: 'Run vitest suite (shard ${{ matrix.shard }}/${{ env.SHARD_TOTAL }}, PG${{ matrix.pg }})',
      id: 'suite',
      if: '${{ !(github.event.repository.private && matrix.pg == 16) }}',
      'timeout-minutes': 45,
      env: SAMPLER_STEP_ENV,
    },
  },
  'test-related': {
    env: { ...JOB_ENV_SHARED, SHARD_TOTAL: '${{ needs.scope.outputs.shard_count }}', TEST_EXPECT_TX_TIMEOUT: '1' },
    step: {
      name: 'Run vitest suite (shard ${{ matrix.shard }}/${{ env.SHARD_TOTAL }}, PG17)',
      id: 'suite',
      'timeout-minutes': 45,
      env: SAMPLER_STEP_ENV,
    },
  },
};
const has = (object, key) => Object.hasOwn(object, key);
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([k]) => k !== key));
/** The canonical text of a value: objects with their keys sorted, so only content (not key order) is compared. */
const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
/** What is wrong with a sampler step's keys other than `run`: an empty list when they are exactly the expected ones. */
function stepKeyProblems(job, step) {
  const want = has(EXPECTED_JOBS, job) ? EXPECTED_JOBS[job].step : null;
  if (!want) return [`${job}: no expected keys for this job`];
  const keys = without(step, 'run');
  const problems = [];
  for (const k of Object.keys(keys)) if (!has(want, k)) problems.push(`${job}: unexpected step key: ${k}`);
  for (const [k, v] of Object.entries(want)) {
    if (!has(keys, k)) problems.push(`${job}: missing step key: ${k}`);
    else if (canonical(keys[k]) !== canonical(v)) problems.push(`${job}: step key ${k} changed`);
  }
  return problems;
}
/** What is wrong around the sampler jobs of a parsed workflow: defaults, env and writes to GITHUB_ENV / GITHUB_PATH. */
function surroundingProblems(workflow, jobNames) {
  const problems = [];
  if (jobNames.length === 0) problems.push('no sampler job to judge');
  if (has(workflow, 'defaults')) problems.push('the workflow has defaults');
  if (has(workflow, 'env')) problems.push('the workflow has env');
  for (const job of jobNames) {
    const def = workflow.jobs?.[job];
    if (!def || !has(EXPECTED_JOBS, job)) { problems.push(`${job}: not an expected sampler job`); continue; }
    if (has(def, 'defaults')) problems.push(`${job}: the job has defaults`);
    if (canonical(def.env) !== canonical(EXPECTED_JOBS[job].env)) problems.push(`${job}: the job env changed`);
    for (const [i, st] of (def.steps ?? []).entries()) {
      if (typeof st?.run === 'string' && /GITHUB_(ENV|PATH)/.test(st.run)) problems.push(`${job}: step ${i + 1} writes GITHUB_ENV or GITHUB_PATH`);
    }
  }
  return problems;
}
const run = (command) => spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 25_000 });

test('the samplers this file judges are the two test lanes', () => {
  expect(samplers.map((s) => s.job).sort()).toEqual(['test-related', 'test-shard']);
});

test('each sampler loop prints /proc/loadavg and a vmstat, and keeps its memory, disk and process lines', () => {
  for (const { job, line } of samplers) {
    expect(line, `${job}: loadavg`).toMatch(/cat \/proc\/loadavg/);
    expect(line, `${job}: vmstat`).toMatch(/vmstat 1 2/);
    expect(line, `${job}: the lines it always had`).toMatch(/free -m; df -h \/; ps -eo rss,comm --sort=-rss \| head -5/);
  }
});

test('each sampler line holds only allowlisted parts (nothing else reaches the public log)', () => {
  for (const { job, line } of samplers) {
    for (const part of line.split('; ')) {
      expect(ALLOWED_PARTS, `${job}: part not in the allowlist: ${part}`).toContain(part);
    }
  }
});

test('every line of each sampler section is allowlisted, in order (#9241)', () => {
  for (const { job, text } of steps) expect(samplerSectionProblems(text), job).toEqual([]);
});

// #9241: the same check on mutated copies of the real step text. Each puts `env | head -3` (it would print the runner's
// environment into the public log) in one of the places the loop-body test never looked at, and must fail.
const EVASIONS = {
  'on its own line in the loop': (t) => t.replace(/^( *)while :; do$/m, '$&\n$1  env | head -3'),
  'on the `while :; do` line': (t) => t.replace(/^( *)while :; do$/m, '$& env | head -3'),
  'before the nproc echo, on its own line': (t) => t.replace(/^( *)echo "\[sampler\] nproc=\$\(nproc\)"$/m, '$1env | head -3\n$&'),
  'before the nproc echo, on its line': (t) => t.replace(/^( *)echo "\[sampler\] nproc=\$\(nproc\)"$/m, '$1env | head -3; $&'),
};
test.each(Object.keys(EVASIONS))('a mutated sampler step with env | head -3 %s fails', (where) => {
  for (const { job, text } of steps) {
    const mutated = EVASIONS[where](text);
    expect(mutated, `${job}: the mutation changed nothing`).not.toBe(text);
    expect(samplerSectionProblems(mutated), job).not.toEqual([]);
  }
});

test('the sampler step carries exactly the expected keys besides run, and nothing around it can change the shell (#9302)', () => {
  for (const { job, step } of steps) expect(stepKeyProblems(job, step), job).toEqual([]);
  expect(surroundingProblems(wf, steps.map((s) => s.job))).toEqual([]);
});

// #9302: the same checks on mutated copies of the real parsed step and workflow; each makes one change and must fail, for the
// reason named (a mutation that fails for another reason would prove nothing about its guard).
const KEY_MUTATIONS = {
  'shell: bash -x': [(step) => ({ ...step, shell: 'bash -x' }), /unexpected step key: shell/],
  'a working-directory': [(step) => ({ ...step, 'working-directory': '/' }), /unexpected step key: working-directory/],
  'an extra env entry': [(step) => ({ ...step, env: { ...step.env, BASH_XTRACEFD: '1' } }), /step key env changed/],
  'a changed env value': [(step) => ({ ...step, env: { ...step.env, WATCHDOG_MINUTES: '400' } }), /step key env changed/],
  'a removed env entry': [(step) => ({ ...step, env: without(step.env, 'WATCHDOG_MINUTES') }), /step key env changed/],
  'an unknown key': [(step) => ({ ...step, 'continue-on-error': true }), /unexpected step key: continue-on-error/],
  'a key named like an inherited property': [(step) => ({ ...step, constructor: true }), /unexpected step key: constructor/],
  'a removed key (id)': [(step) => without(step, 'id'), /missing step key: id/],
  'a changed timeout-minutes': [(step) => ({ ...step, 'timeout-minutes': 450 }), /step key timeout-minutes changed/],
};
test.each(Object.keys(KEY_MUTATIONS))('a sampler step with %s fails the key check', (what) => {
  const [mutate, reason] = KEY_MUTATIONS[what];
  for (const { job, step } of steps) {
    const mutated = mutate(step);
    expect(canonical(mutated), `${job}: the mutation changed nothing`).not.toBe(canonical(step));
    expect(stepKeyProblems(job, mutated).join('\n'), job).toMatch(reason);
  }
});
test('the unchanged step passes the same check the mutations fail, and an unknown job fails it', () => {
  for (const { job, step } of steps) expect(stepKeyProblems(job, { ...step }), job).toEqual([]);
  expect(stepKeyProblems('constructor', {}).join('\n')).toMatch(/no expected keys for this job/);
});

const withJob = (job, change) => {
  if (!has(wf.jobs, job)) throw new Error(`withJob: the workflow has no job "${job}"`);
  return { ...wf, jobs: { ...wf.jobs, [job]: change(wf.jobs[job]) } };
};
const SURROUNDING_MUTATIONS = {
  'defaults.run.shell on the workflow': [() => ({ ...wf, defaults: { run: { shell: 'bash -x {0}' } } }), /the workflow has defaults/],
  'a null defaults on the workflow': [() => ({ ...wf, defaults: null }), /the workflow has defaults/],
  'env on the workflow (BASH_ENV)': [() => ({ ...wf, env: { BASH_ENV: '/tmp/x' } }), /the workflow has env/],
  'defaults.run.shell on the job': [(job) => withJob(job, (d) => ({ ...d, defaults: { run: { shell: 'bash -x {0}' } } })), /the job has defaults/, true],
  'SHELLOPTS in the job env': [(job) => withJob(job, (d) => ({ ...d, env: { ...d.env, SHELLOPTS: 'xtrace' } })), /the job env changed/, true],
  'a removed job env entry': [(job) => withJob(job, (d) => ({ ...d, env: without(d.env, 'AMALIT_TEST_SLOW') })), /the job env changed/, true],
  'an earlier step writing GITHUB_ENV': [
    (job) => withJob(job, (d) => ({ ...d, steps: [{ run: 'echo "BASH_ENV=/tmp/x" >> "$GITHUB_ENV"' }, ...d.steps] })), /writes GITHUB_ENV or GITHUB_PATH/, true,
  ],
  'an earlier step writing GITHUB_PATH': [
    (job) => withJob(job, (d) => ({ ...d, steps: [...d.steps, { run: 'echo /tmp/bin >> $GITHUB_PATH' }] })), /writes GITHUB_ENV or GITHUB_PATH/, true,
  ],
};
test.each(Object.keys(SURROUNDING_MUTATIONS))('%s fails the surrounding check, in each sampler job', (what) => {
  const [mutate, reason, jobLevel] = SURROUNDING_MUTATIONS[what];
  for (const { job } of steps) {
    const problems = surroundingProblems(mutate(job), steps.map((s) => s.job));
    expect(problems.join('\n'), job).toMatch(reason);
    // Every sampler job is judged, but only `job` was mutated: the problem must name it, not another job.
    if (jobLevel) expect(problems.filter((p) => reason.test(p)).every((p) => p.startsWith(`${job}: `)), `${job}: ${problems.join(' | ')}`).toBe(true);
  }
});
test('a null step in a sampler job is no TypeError, and the steps after it are still judged', () => {
  const { job } = steps[0];
  const jobs = steps.map((s) => s.job);
  const problems = surroundingProblems(withJob(job, (d) => ({ ...d, steps: [null, { run: 'echo /tmp/bin >> $GITHUB_PATH' }, ...d.steps] })), jobs);
  expect(problems).toEqual([`${job}: step 2 writes GITHUB_ENV or GITHUB_PATH`]);
});
test('withJob says which job is missing', () => {
  expect(() => withJob('nope', (d) => d)).toThrow(/no job "nope"/);
});
test('the surrounding check refuses an empty or unknown job list', () => {
  expect(surroundingProblems(wf, []).join('\n')).toMatch(/no sampler job to judge/);
  expect(surroundingProblems(wf, ['nope']).join('\n')).toMatch(/not an expected sampler job/);
});

test('the load commands run, and what they print is few lines, small, and numbers and column names only', () => {
  for (const { job, line } of samplers) {
    const r = run(loadPart(line));
    expect([r.status, r.stderr], job).toEqual([0, '']);
    // The kernel's load line, and vmstat's column header with the CPU split (us sy id wa st).
    expect(r.stdout, job).toMatch(/^\d+\.\d+ \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+$/m);
    expect(r.stdout, job).toMatch(/\br\s+b\s+swpd\s+free\s+buff\s+cache\s+si\s+so\s+bi\s+bo\s+in\s+cs\s+us\s+sy\s+id\s+wa\s+st\b/);
    const lines = r.stdout.trim().split('\n');
    expect(lines.length, `${job}: lines added`).toBeGreaterThanOrEqual(4);
    expect(lines.length, `${job}: lines added`).toBeLessThanOrEqual(6);
    expect(Buffer.byteLength(r.stdout), `${job}: bytes added`).toBeLessThanOrEqual(600);
    // No variable, path, user or process name: only digits, lower-case column names, dots, dashes, slashes and spaces.
    for (const l of lines) expect(l, `${job}: ${l}`).toMatch(/^[a-z0-9 ./-]*$/);
  }
}, 60_000);
