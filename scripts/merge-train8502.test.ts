/** #8502: `merge-train test --keep-failed-clone` is the only way AMALIT_TEST_KEEP_FAILED_CLONE reaches the train's suite. */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runBuiltSuite } from './merge-train-test.mjs';
import { main, parseArgs } from './merge-train.mjs';

const GUIDE = readFileSync(new URL('./merge-train.md', import.meta.url), 'utf8');
const passThrough = (command: string, args: string[]) => [command, args];
const CHECKED_DB = 'postgresql://t@localhost:5432/hadron_test';
const batch = { worktree: '/disk/train' };
const reportOpts = { tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' };
const passingReport = JSON.stringify({ numTotalTests: 1, numFailedTestSuites: 0, numFailedTests: 0, testResults: [] });
const quiet = '';
const okRun = () => vi.fn(async (_c: string, _a: string[], o: { report?: string }) => ({ code: 0, report: o.report ? passingReport : undefined, unhandledReport: o.report ? quiet : undefined }));
const envs = (run: ReturnType<typeof vi.fn>) => (run.mock.calls as unknown as [string, string[], { env: Record<string, string> }][]).map((c) => c[2].env);

describe('#8502 test --keep-failed-clone', () => {
  // Kills: the option not forwarded to the main suite step.
  it('sets AMALIT_TEST_KEEP_FAILED_CLONE=1 for the main suite when asked', async () => {
    const run = okRun();
    await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts, keepFailedClone: true });
    const calls = run.mock.calls as unknown as [string, string[], { env: Record<string, string> }][];
    const suite = calls.filter(([, args]) => args.includes('vitest'));
    expect(suite.length).toBe(1);
    expect(suite[0]![2].env.AMALIT_TEST_KEEP_FAILED_CLONE).toBe('1');
  });
  // Kills: the flag also set for a failing-file rerun, which could keep a second clone in one train run.
  it('does not set it for a failing-file rerun', async () => {
    const run = okRun();
    await runBuiltSuite(batch, ['src/a.test.ts'], { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts, keepFailedClone: true });
    expect(envs(run).length).toBeGreaterThan(0);
    for (const env of envs(run)) expect('AMALIT_TEST_KEEP_FAILED_CLONE' in env).toBe(false);
  });
  // Kills: the flag on by default, or passed through from the operator's own environment (the list is an allow-list).
  it('leaves it out by default, even when the operator\'s environment holds it', async () => {
    vi.stubEnv('AMALIT_TEST_KEEP_FAILED_CLONE', '1');
    try {
      const run = okRun();
      await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts });
      for (const env of envs(run)) expect('AMALIT_TEST_KEEP_FAILED_CLONE' in env).toBe(false);
      const truthy = okRun();
      await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run: truthy, ...reportOpts, keepFailedClone: 'yes' as unknown as boolean });
      for (const env of envs(truthy)) expect('AMALIT_TEST_KEEP_FAILED_CLONE' in env).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
  // Kills: the option not parsed for `test`, or parsed for another command.
  it('parses for test only', () => {
    expect(parseArgs(['test', '--worktree', '/w', '--keep-failed-clone']).keepFailedClone).toBe(true);
    expect(parseArgs(['test', '--worktree', '/w']).keepFailedClone).toBe(false);
    expect(() => parseArgs(['list', '--operator', 'x', '--keep-failed-clone'])).toThrow();
  });
  // Kills: the runbook not naming the option and the variable.
  it('the guide names the option, the variable, the drop command and the 24-hour retention', () => {
    const row = GUIDE.split('\n').find((l) => l.startsWith('| `--keep-failed-clone` |')) ?? '';
    expect(row).toContain('AMALIT_TEST_KEEP_FAILED_CLONE=1');
    expect(row).toContain('DROP DATABASE');
    expect(row).toContain('24 hours');
    expect(row).toContain('MAIN suite step only');
  });

  // The hops between the two ends (LOCAL review of #8503): each one, removed, makes `merge-train test --keep-failed-clone` do nothing.
  // Kills: merge-train.mjs `main` not forwarding the option to merge-train-test.mjs.
  it('main forwards it to the test script, and only when given', () => {
    // The call to the test script, found by its argument, never by position: a call made before it (a probe) must not stand in for it.
    const testScriptArgs = (run: ReturnType<typeof vi.fn>): string[] => {
      const call = (run.mock.calls as unknown as [string, string[]][]).find(([, args]) => args.some((a) => a.endsWith('merge-train-test.mjs')));
      expect(call, 'main made no call to merge-train-test.mjs').toBeDefined();
      return call![1];
    };
    const run = vi.fn(() => ({ code: 0, stdout: '', stderr: '' }));
    main(['test', '--worktree', '/w', '--operator', 'x', '--keep-failed-clone'], { run, out: vi.fn(), err: vi.fn() });
    expect(testScriptArgs(run)).toContain('--keep-failed-clone');
    const without = vi.fn(() => ({ code: 0, stdout: '', stderr: '' }));
    main(['test', '--worktree', '/w', '--operator', 'x'], { run: without, out: vi.fn(), err: vi.fn() });
    expect(testScriptArgs(without)).not.toContain('--keep-failed-clone');
  });
  // Kills: merge-train-test.mjs's own command line not accepting the option (it would answer "unknown or incomplete argument").
  it('the test script accepts it on its own command line', () => {
    const script = fileURLToPath(new URL('./merge-train-test.mjs', import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 60_000 });
    const withFlag = run('--keep-failed-clone');
    expect(withFlag.stderr).toContain('test requires --worktree');
    expect(withFlag.stderr).not.toContain('unknown or incomplete argument');
    expect(run('--no-such-option').stderr).toContain('unknown or incomplete argument: --no-such-option');
  });
  // Kills: testCommand not passing the option to runBuiltSuite. A source pin: driving testCommand needs the real boundary
  // (merge-train8083.test.ts), which a host without bwrap skips.
  it('testCommand hands it to runBuiltSuite', () => {
    const src = readFileSync(new URL('./merge-train-test.mjs', import.meta.url), 'utf8');
    expect(src).toMatch(/runSuite: \(b, files\) => runBuiltSuite\(b, files, \{[^}]*\bkeepFailedClone\b/);
    expect(src).toMatch(/testCommand\(\{ worktree, operator, workers, useTestSlot, keepFailedClone,/);
  });
});
