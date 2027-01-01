/**
 * hadron-server#7883 — the advisory core-level lane (`.github/workflows/core-level-tests.yml`) printed vitest's SUITE
 * counts (describe blocks included) as "failed test files of N". This runs the step's own script over a JSON report
 * whose suite counts and file counts differ, with `pnpm` replaced by a stub that writes that report.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/core-level-tests.yml', 'utf8')) as {
  jobs: { 'core-level-tests': { steps: { name?: string; run?: string }[] } };
};
const script = workflow.jobs['core-level-tests'].steps.find((s) => s.name?.startsWith('Run auth, core and shared'))!.run!;

const dir = mkdtempSync(join(tmpdir(), 'core-level-7883-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, 'pnpm'), '#!/bin/sh\ncp "$FIXTURE" "$RUNNER_TEMP/core-level.json"\nexit "$VITEST_EXIT"\n');
chmodSync(join(dir, 'pnpm'), 0o755);

function runStep(report: object, exit: number): string {
  writeFileSync(join(dir, 'fixture.json'), JSON.stringify(report));
  // The shell GitHub uses for a `run:` step with no `shell:` key.
  const r = spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      FIXTURE: join(dir, 'fixture.json'),
      VITEST_EXIT: String(exit),
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
    },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

const file = (status: 'passed' | 'failed') => ({ status });

describe('core-level lane counts (#7883)', () => {
  it('counts failed test FILES, not failed suites', () => {
    const out = runStep(
      {
        numFailedTests: 0,
        numTotalTests: 4,
        numFailedTestSuites: 5,
        numTotalTestSuites: 9,
        testResults: [file('failed'), file('failed'), file('passed')],
      },
      1,
    );
    expect(out).toContain('0 failing of 4 tests; 2 failed test files of 3; vitest exit 1');
    expect(out).toContain('::warning::');
  });

  it('a clean report prints no warning', () => {
    const out = runStep(
      { numFailedTests: 0, numTotalTests: 1, numFailedTestSuites: 0, numTotalTestSuites: 2, testResults: [file('passed')] },
      0,
    );
    expect(out).toContain('0 failing of 1 tests; 0 failed test files of 1; vitest exit 0');
    expect(out).not.toContain('::warning::');
  });

  it('a failed file alone is not zero', () => {
    const out = runStep(
      { numFailedTests: 0, numTotalTests: 0, numFailedTestSuites: 1, numTotalTestSuites: 1, testResults: [file('failed')] },
      0,
    );
    expect(out).toContain('::warning::');
  });
});
