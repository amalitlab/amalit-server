/**
 * #7859 (QVX, Holger 2026-12-21: cut the private mirror's CI spend): `tsc.yml`, `restore-private-cluster.yml` and
 * `graphql-breaking-report.yml` skip a DRAFT pull request, as `test.yml` and `db-ops-budget.yml` already do (#5765). Reads
 * the real workflow files; no Actions run.
 *
 * The `if:` strings are pinned EXACTLY, not evaluated (the reasoning is in check-unit-tests-triggers5765.test.ts): on a
 * `merge_group` or a push the first term is already true, on a `pull_request` the job runs unless `draft` is true. A
 * skipped job reports as passing, so the required `tsc` check is never absent on a draft. Each workflow must also listen
 * to `ready_for_review`, or marking a draft ready would start nothing, and must keep the job name (the check context).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

type Job = { if?: unknown; name?: unknown };
type Workflow = { on: Record<string, { types?: string[] } | null>; jobs: Record<string, Job> };
const load = (f: string) => parse(readFileSync(join(process.cwd(), '.github', 'workflows', f), 'utf8')) as Workflow;

const NOT_A_DRAFT_PR = "github.event_name != 'pull_request' || github.event.pull_request.draft != true";
// hadron-internal#264: restore-private-cluster is also skipped on a private copy (its runner has no sudo for apt-get), so
// its guard is exactly the draft guard AND that skip, nothing else.
const SKIPPED_ON_PRIVATE = (guard: string) => `(${guard}) && !github.event.repository.private`;
const THREE: Record<string, { job: string; events: string[]; types: string[]; guard?: string }> = {
  'tsc.yml': { job: 'tsc', events: ['merge_group', 'pull_request', 'push'], types: ['opened', 'ready_for_review', 'reopened', 'synchronize'] },
  'restore-private-cluster.yml': { job: 'restore-private-cluster', events: ['pull_request', 'push'], types: ['opened', 'ready_for_review', 'reopened', 'synchronize'], guard: SKIPPED_ON_PRIVATE(NOT_A_DRAFT_PR) },
  'graphql-breaking-report.yml': { job: 'graphql-breaking-report', events: ['pull_request'], types: ['edited', 'opened', 'ready_for_review', 'reopened', 'synchronize'] },
};

describe.each(Object.entries(THREE))('%s skips a draft pull request (#7859)', (file, want) => {
  const wf = load(file);
  it('has exactly the one job, under its own name, with exactly the draft guard', () => {
    expect(Object.keys(wf.jobs)).toEqual([want.job]);
    expect(wf.jobs[want.job].name, 'the job name is the check context').toBeUndefined();
    expect(wf.jobs[want.job].if).toBe(want.guard ?? NOT_A_DRAFT_PR);
  });
  it('listens to ready_for_review with the default types kept, and to the same events as before', () => {
    expect(Object.keys(wf.on).sort()).toEqual(want.events);
    expect([...(wf.on.pull_request?.types ?? [])].sort()).toEqual(want.types);
  });
  it('has no paths filter on any trigger', () => {
    for (const [event, cfg] of Object.entries(wf.on)) {
      expect(cfg && ('paths' in cfg || 'paths-ignore' in cfg), `${file}: ${event} has a paths filter`).toBeFalsy();
    }
  });
});

describe('the two workflows that already skipped a draft (#5765) still do', () => {
  it('db-ops-budget.yml carries the same guard on its one job', () => {
    expect(load('db-ops-budget.yml').jobs['db-ops-budget'].if).toBe(NOT_A_DRAFT_PR);
  });
});
