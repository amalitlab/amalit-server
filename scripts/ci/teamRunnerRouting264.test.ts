/**
 * hadron-internal#264: the workflows choose their runner by repository visibility. On this PUBLIC repository nothing may
 * change: every job still resolves to the runner and the Postgres image it had before (the table below is main at
 * ea2e73acc, frozen). On a PRIVATE copy each job either runs on the `team2-private` runner, with the runner's own
 * Postgres standing in for an emptied service, or is skipped there by name, with the reason.
 *
 * The expressions are EVALUATED here for both values of `github.event.repository.private`, but only the exact forms the
 * workflows use; any other expression in `runs-on` or a service `image` fails the test (the workflow guard,
 * scripts/check-workflow-triggers.mjs, holds `runs-on` to the same form).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const DIR = join(process.cwd(), '.github', 'workflows');
const PRIVATE_LABEL = 'team2-private';

// [workflow, job, runs-on, postgres service image, POSTGRES_DB] on main at ea2e73acc, before this change.
const PUBLIC: Array<[string, string, string, string | null, string | null]> = [
  ['action-meanings', 'action-meanings', 'ubuntu-latest', null, null], // #9262, added after ea2e73acc: a git-only check, no service
  ['conflict-markers', 'conflict-markers', 'ubuntu-latest', null, null],
  ['core-level-tests', 'core-level-tests', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'hadron_test'],
  ['db-ops-budget', 'db-ops-budget', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'hadron_test'],
  ['e2e-seed', 'seed-row', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'e2e'],
  ['graphql-breaking-report', 'graphql-breaking-report', 'ubuntu-latest', null, null],
  ['graphql-sdl-parse', 'graphql-sdl-parse', 'ubuntu-latest', null, null],
  ['memory-only-server', 'memory-only-server', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'hadron_test'],
  ['migration-replay', 'replay-from-empty', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'postgres'],
  ['migration-smoke-test', 'smoke-test', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'hadron_smoke'],
  ['migration-smoke-test', 'serve-role-smoke', 'ubuntu-latest', 'pgvector/pgvector:pg17', null],
  ['module-boundaries', 'module-boundaries', 'ubuntu-latest', null, null],
  ['no-agent-specific-code', 'no-agent-specific-code', 'ubuntu-latest', null, null],
  ['no-gitlinks', 'no-gitlinks', 'ubuntu-latest', null, null],
  ['no-station-refs', 'no-station-refs', 'ubuntu-latest', null, null],
  ['no-unscoped-loc', 'no-unscoped-loc', 'ubuntu-latest', null, null],
  ['object-store-import-boundary', 'object-store-import-boundary', 'ubuntu-latest', null, null],
  ['object-store-real', 'object-store-real', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'hadron_test'],
  ['restore-private-cluster', 'restore-private-cluster', 'ubuntu-24.04', null, null],
  ['sdl-export-manifest', 'sdl-export-manifest', 'ubuntu-latest', null, null],
  ['server-version-claim', 'server-version-claim', 'ubuntu-latest', null, null],
  ['test', 'node-regressions', 'ubuntu-latest', null, null],
  ['test', 'scope', 'ubuntu-latest', null, null],
  ['test', 'test-shard', 'ubuntu-latest', 'pgvector/pgvector:pg${{ matrix.pg }}', 'hadron_test'],
  ['test', 'test-related', 'ubuntu-latest', 'pgvector/pgvector:pg17', 'hadron_test'],
  ['test', 'test', 'ubuntu-latest', null, null],
  ['tsc', 'tsc', 'ubuntu-latest', null, null],
  ['urn-rename-aliased', 'urn-rename-aliased', 'ubuntu-latest', null, null],
  ['workflow-guard', 'workflow-guard', 'ubuntu-latest', null, null],
];

// Jobs a private copy skips, because its runner (no Docker, no sudo) cannot give them what they need.
const SKIPPED_ON_PRIVATE = new Set(['e2e-seed/seed-row', 'object-store-real/object-store-real', 'restore-private-cluster/restore-private-cluster']);

// Steps of team2 jobs that call docker. On a private run the service id is empty; each of these already tolerates
// failure (continue-on-error or `|| true`), and stop-service-container.sh exits 0 on an empty id.
const DOCKER_TOLERANT = new Set([
  'test/test-shard/Postgres evidence for a failed test step (#6792)',
  'test/test-shard/Checkpoint log of the test cluster (#4377)',
  'test/test-shard/Stop the test cluster before the runner\'s teardown (#7462)',
  'test/test-related/Postgres evidence for a failed test step (#6792)',
  'test/test-related/Checkpoint log of the test cluster (#4377)',
  'test/test-related/Stop the test cluster before the runner\'s teardown (#7462)',
]);

type Step = { name?: string; uses?: string; run?: string; if?: string; with?: Record<string, unknown>; 'continue-on-error'?: boolean };
type Job = { 'runs-on': string; if?: string; services?: { postgres?: { image: string; env?: Record<string, string> } }; steps: Step[] };

const jobs: Array<{ key: string; job: Job }> = readdirSync(DIR)
  .filter((f) => f.endsWith('.yml'))
  .sort()
  .flatMap((f) => {
    const doc = parse(readFileSync(join(DIR, f), 'utf8')) as { jobs: Record<string, Job> };
    return Object.entries(doc.jobs).map(([id, job]) => ({ key: `${f.replace(/\.yml$/, '')}/${id}`, job }));
  });

/**
 * GitHub's `a && b || c` as GitHub evaluates it, not as a ternary: `&&` yields `a` when `a` is falsy, else `b`; `||`
 * yields its left side when that is truthy, else `c`. `''`, `false`, `null` and `0` are falsy (BLIND P1 on #8727: with
 * a ternary, `private && '' || 'img'` read as '' on a private copy, where GitHub gives 'img').
 */
const truthy = (v: unknown) => v !== '' && v !== false && v !== null && v !== undefined && v !== 0;
const andOr = (a: unknown, b: unknown, c: unknown) => {
  const left = truthy(a) ? b : a;
  return truthy(left) ? left : c;
};

/** The exact expression forms the workflows use, evaluated with GitHub's semantics; anything else throws. */
function evaluate(value: string, isPrivate: boolean): string {
  if (!value.includes('${{')) return value;
  const ctx = '(!?)github\\.event\\.repository\\.private';
  const str = "'([^']*)'";
  // The shard matrix's image: the public branch is the old literal with the matrix reference left in place.
  const fmt = "format\\('([^']*)\\{0\\}', matrix\\.pg\\)";
  const m = new RegExp(`^\\$\\{\\{ ${ctx} && (?:${str}|${fmt}) \\|\\| ${str} \\}\\}$`).exec(value);
  if (!m) throw new Error(`not an admitted expression: ${value}`);
  const [, neg, lit, fmtPrefix, alt] = m;
  const cond = neg ? !isPrivate : isPrivate;
  const b = lit ?? `${fmtPrefix}\${{ matrix.pg }}`;
  return String(andOr(cond, b, alt));
}

describe('hadron-internal#264: runner choice by repository visibility', () => {
  it('the evaluator falls through like GitHub, and catches the inverted image form', () => {
    expect(andOr(true, '', 'img')).toBe('img');
    expect(andOr(false, 'x', '')).toBe('');
    expect(evaluate("${{ github.event.repository.private && '' || 'pgvector/pgvector:pg17' }}", true)).toBe('pgvector/pgvector:pg17');
    expect(evaluate("${{ !github.event.repository.private && 'pgvector/pgvector:pg17' || '' }}", true)).toBe('');
    expect(evaluate("${{ !github.event.repository.private && 'pgvector/pgvector:pg17' || '' }}", false)).toBe('pgvector/pgvector:pg17');
  });

  it('every job is in the frozen table, and the table holds no job the tree lacks', () => {
    // A new or renamed job fails here: add its row to PUBLIC with the runner and image it has on this public repository,
    // and either give it the runs-on form (and the Postgres step, if it has a service) or add it to SKIPPED_ON_PRIVATE.
    expect(jobs.map((j) => j.key).sort(), 'add the job to PUBLIC (and decide its private side): see the comment above').toEqual(PUBLIC.map(([w, j]) => `${w}/${j}`).sort());
  });

  it('on this public repository every job resolves to the runner and Postgres image it had before', () => {
    for (const [w, id, runsOn, image] of PUBLIC) {
      const { job } = jobs.find((j) => j.key === `${w}/${id}`)!;
      expect(evaluate(job['runs-on'], false), `${w}/${id} runs-on`).toBe(runsOn);
      const svc = job.services?.postgres;
      expect(svc ? evaluate(svc.image, false) : null, `${w}/${id} image`).toBe(image);
    }
  });

  it('on a private copy each job runs on team2-private, or is skipped there by its job-level if', () => {
    for (const { key, job } of jobs) {
      if (SKIPPED_ON_PRIVATE.has(key)) {
        expect(job['runs-on'], key).not.toContain('${{');
        expect(String(job.if), key).toMatch(/&& !github\.event\.repository\.private$|^\$\{\{ !github\.event\.repository\.private \}\}$/);
      } else {
        expect(evaluate(job['runs-on'], true), key).toBe(PRIVATE_LABEL);
        expect(String(job.if ?? ''), key).not.toContain('repository.private');
      }
    }
  });

  it('on a private copy a team2 job gets no service container and the runner Postgres instead, right after checkout', () => {
    for (const { key, job } of jobs) {
      const svc = job.services?.postgres;
      if (!svc || SKIPPED_ON_PRIVATE.has(key)) continue;
      expect(evaluate(svc.image, true), key).toBe('');
      const co = job.steps.findIndex((s) => s.uses === 'actions/checkout@v4');
      const pg = job.steps[co + 1];
      expect(pg?.if, key).toBe('github.event.repository.private');
      // The database the service would have given: POSTGRES_DB, or the default `postgres` without one.
      expect(pg?.run, key).toBe(`bash scripts/ci/local-postgres.sh ${svc.env?.POSTGRES_DB ?? 'postgres'}`);
      expect(job.steps.filter((s) => s.run?.includes('local-postgres.sh')).length, key).toBe(1);
      // The steps before it may not need the database.
      expect(job.steps.slice(0, co).every((s) => !/psql|DATABASE_URL|pnpm/.test(String(s.run ?? ''))), key).toBe(true);
    }
  });

  it('a job without a service never starts the runner Postgres, and no public run does', () => {
    for (const { key, job } of jobs) {
      for (const s of job.steps.filter((x) => x.run?.includes('local-postgres.sh'))) {
        expect(job.services?.postgres, key).toBeDefined();
        expect(s.if, key).toBe('github.event.repository.private');
      }
    }
  });

  it('a team2 job calls docker only in the listed steps that tolerate its absence, and never sudo', () => {
    for (const { key, job } of jobs) {
      if (SKIPPED_ON_PRIVATE.has(key)) continue;
      for (const s of job.steps) {
        const run = String(s.run ?? '');
        expect(run, `${key}: ${s.name}`).not.toMatch(/\bsudo\b/);
        if (/\bdocker\b|stop-service-container\.sh/.test(run)) {
          expect(DOCKER_TOLERANT.has(`${key}/${s.name}`), `${key}: ${s.name}`).toBe(true);
          expect(s['continue-on-error'] === true || /\|\| true\s*$/.test(run), `${key}: ${s.name}`).toBe(true);
        }
      }
    }
  });

  it('on a private copy the pg16 floor lane runs no tests and says so; the PG17 lanes and this repository run as before', () => {
    const shard = jobs.find((j) => j.key === 'test/test-shard')!.job;
    const step = (name: RegExp) => shard.steps.find((s) => name.test(String(s.name)));
    expect(step(/^Run vitest suite/)?.if).toBe('${{ !(github.event.repository.private && matrix.pg == 16) }}');
    expect(step(/^PG16 floor/)?.if).toBe('matrix.pg == 16 && !github.event.repository.private');
    const notice = step(/^The pg16 floor lane runs no tests on a private copy/);
    expect(notice?.if).toBe('github.event.repository.private && matrix.pg == 16');
    expect(notice?.run).toMatch(/^echo "::warning::/);
    // It sits right after the runner's Postgres step, before any test step.
    const pg = shard.steps.findIndex((s) => s.run?.includes('local-postgres.sh'));
    expect(shard.steps[pg + 1]).toBe(notice);
  });

  it('a path-filtered workflow that runs the Postgres step lists the script, so a change to it runs the workflow', () => {
    for (const f of readdirSync(DIR).filter((x) => x.endsWith('.yml'))) {
      const text = readFileSync(join(DIR, f), 'utf8');
      if (!text.includes('scripts/ci/local-postgres.sh ')) continue;
      const doc = parse(text) as { on: Record<string, { paths?: string[] } | null> };
      for (const [trigger, cfg] of Object.entries(doc.on)) {
        if (cfg?.paths) expect(cfg.paths, `${f} ${trigger}`).toContain('scripts/ci/local-postgres.sh');
      }
    }
  });

  it('what the choice writes names only the runner label: no private repository, owner or host', () => {
    // (test.yml's comments already cite a private run by id, #5591 and later; that is history, not routing.)
    for (const { key, job } of jobs) {
      const written = [job['runs-on'], job.if, job.services?.postgres?.image, ...job.steps.filter((s) => s.run?.includes('local-postgres.sh')).map((s) => JSON.stringify(s))];
      for (const v of written.filter(Boolean).map(String)) {
        expect(v, key).not.toMatch(/private-repo|server-private|amalitlab|hadron-memory|\.baragaun|team2(?!-private)/);
      }
    }
  });
});
