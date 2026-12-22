/**
 * #5976 slice C: what the train prints of a failed command, the preparation failures, the worktree path, the untracked-file
 * refusal, and the host-setup facts scripts/merge-train.md states. Synthetic sentinels only: no real credential, no push.
 * Each pin names the mutant it kills.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error — plain .mjs module without declarations
import { DIAGNOSTIC_LIMIT, safeDiagnostic } from './merge-train-diagnostic.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { safeDiagnostic as pushSafeDiagnostic } from './merge-train-push.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { readBuildState, runBuiltSuite, verifyBuiltHead } from './merge-train-test.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { HELP } from './merge-train.mjs';

const GUIDE = readFileSync(new URL('./merge-train.md', import.meta.url), 'utf8');

describe('#5976 C safeDiagnostic: one definition for push and test', () => {
  it('is the same function in both places, so neither can drift', () => {
    expect(pushSafeDiagnostic).toBe(safeDiagnostic);
  });
  it('keeps an actionable message whole and answers an empty string for nothing', () => {
    const message = 'fatal: unable to access https://github.com/o/r.git/: Could not resolve host: github.com';
    expect(safeDiagnostic(message)).toBe(message);
    expect(safeDiagnostic(undefined)).toBe('');
    expect(safeDiagnostic(null)).toBe('');
  });
});

describe('#5976 C safeDiagnostic: control characters go before redaction (no token tail survives)', () => {
  // Kills: control characters removed AFTER redaction (the old order), which left `[REDACTED]cdEFGH`.
  it.each([
    ['a start-of-heading byte', 'ghp_ab\x01cdEFGH'],
    ['a NUL', 'ghp_ab\x00cdEFGH'],
    ['a bell', 'ghp_ab\x07cdEFGH'],
    ['a colour sequence', 'ghp_ab\x1b[31mcdEFGH'],
    ['a window-title sequence', 'ghp_ab\x1b]0;title\x07cdEFGH'],
    ['a carriage return', 'ghp_ab\rcdEFGH'],
  ])('a GitHub token interrupted by %s is redacted whole', (_label, text) => {
    const out = safeDiagnostic(`push failed: ${text} end`);
    expect(out).not.toContain('cdEFGH');
    expect(out).not.toMatch(/ghp_/);
    expect(out).toBe('push failed: [REDACTED] end');
  });
  it('does the same for the other token shapes', () => {
    expect(safeDiagnostic('key hdr_SY\x01NTHETIC end')).toBe('key [REDACTED] end');
    expect(safeDiagnostic('key sk-SYN\x1b[0mTHETIC end')).toBe('key [REDACTED] end');
    expect(safeDiagnostic('key github_pat_SYN\x02THETIC end')).toBe('key [REDACTED] end');
  });
  it('keeps a tab and a newline, which are text', () => {
    expect(safeDiagnostic('a\tb\nc')).toBe('a\tb\nc');
  });
});

describe('#5976 C safeDiagnostic: header and bearer forms', () => {
  // Kills: the Authorization rule limited to Basic and Bearer (the old rule); a rule that stops at the first word.
  it.each([
    ['Authorization: token 0123456789abcdef0123456789abcdef01234567', '0123456789abcdef0123456789abcdef01234567', 'Authorization: [REDACTED]'],
    ['Authorization: Basic c3ludGhldGljOnNlY3JldA==', 'c3ludGhldGljOnNlY3JldA==', 'Authorization: [REDACTED]'],
    ['Authorization: Bearer SYNTH-BEARER-1', 'SYNTH-BEARER-1', 'Authorization: [REDACTED]'],
    ['Authorization: SYNTH-RAW-VALUE', 'SYNTH-RAW-VALUE', 'Authorization: [REDACTED]'],
    ['authorization: token synthhex0123', 'synthhex0123', 'authorization: [REDACTED]'],
    ['Proxy-Authorization: Basic c3ludGhldGlj', 'c3ludGhldGlj', 'Proxy-Authorization: [REDACTED]'],
    ['> Authorization: token SYNTHCURL', 'SYNTHCURL', '> Authorization: [REDACTED]'],
  ])('redacts the value of %s', (header, secret, shown) => {
    const out = safeDiagnostic(`remote: denied\n${header}\nfatal: unable to push`);
    expect(out).not.toContain(secret);
    expect(out).toContain(shown);
    // The lines around the header are what makes the message useful; they stay.
    expect(out).toContain('remote: denied');
    expect(out).toContain('fatal: unable to push');
  });
  // Kills: no bare-Bearer rule.
  it('redacts a bare Bearer value that no Authorization header introduces', () => {
    const out = safeDiagnostic('request failed: Bearer SYNTH-BARE-TOKEN-1 was rejected by the server');
    expect(out).not.toContain('SYNTH-BARE-TOKEN-1');
    expect(out).toBe('request failed: Bearer [REDACTED] was rejected by the server');
  });
  // Kills: no Cookie rule; a Set-Cookie rule missing.
  it.each([
    ['Cookie: session=SYNTH-COOKIE-1; other=SYNTH-COOKIE-2', ['SYNTH-COOKIE-1', 'SYNTH-COOKIE-2'], 'Cookie: [REDACTED]'],
    ['Set-Cookie: sid=SYNTH-SET-1; HttpOnly; Secure', ['SYNTH-SET-1'], 'Set-Cookie: [REDACTED]'],
    ['cookie: sid=SYNTH-LOWER-1', ['SYNTH-LOWER-1'], 'cookie: [REDACTED]'],
  ])('redacts the value of %s', (header, secrets, shown) => {
    const out = safeDiagnostic(`status 403\n${header}\nnext line`);
    for (const secret of secrets) expect(out).not.toContain(secret);
    expect(out).toContain(shown);
    expect(out).toContain('status 403');
    expect(out).toContain('next line');
  });
  it('still redacts every form it redacted before', () => {
    const cases: [string, string, string][] = [
      ['https://user:SYNTHPASS@github.com/o/r.git', 'SYNTHPASS', 'https://[REDACTED]@github.com/o/r.git'],
      ['ssh://git:SYNTHKEY@github.com/o/r.git', 'SYNTHKEY', 'ssh://[REDACTED]@github.com/o/r.git'],
      ['token=SYNTHTOK&x=1', 'SYNTHTOK', 'token=[REDACTED]&x=1'],
      ['NPM_TOKEN=SYNTHNPM', 'SYNTHNPM', 'NPM_TOKEN=[REDACTED]'],
      ['export DB_PASSWORD: SYNTHDB', 'SYNTHDB', 'export DB_PASSWORD: [REDACTED]'],
      ['password: SYNTHPW', 'SYNTHPW', 'password: [REDACTED]'],
      ['api_key = SYNTHAPI', 'SYNTHAPI', 'api_key = [REDACTED]'],
      ['using hdr_SYNTHAPPKEY now', 'SYNTHAPPKEY', 'using [REDACTED] now'],
      ['using sk-SYNTH-ant-1 now', 'SYNTH-ant-1', 'using [REDACTED] now'],
      ['using github_pat_SYNTHPAT now', 'SYNTHPAT', 'using [REDACTED] now'],
      ['using gho_SYNTHOAUTH now', 'SYNTHOAUTH', 'using [REDACTED] now'],
    ];
    for (const [input, secret, expected] of cases) {
      const out = safeDiagnostic(input);
      expect(out, input).not.toContain(secret);
      expect(out, input).toBe(expected);
    }
  });
});

describe('#5976 C safeDiagnostic: the 1000-character bound', () => {
  it('is 1000', () => {
    expect(DIAGNOSTIC_LIMIT).toBe(1000);
  });
  // Kills: slice(0, 999), slice(0, 1001), no slice.
  it('keeps exactly 1000 characters of a longer text and all of a shorter one', () => {
    expect(safeDiagnostic('a'.repeat(999))).toHaveLength(999);
    expect(safeDiagnostic('a'.repeat(1000))).toHaveLength(1000);
    expect(safeDiagnostic('a'.repeat(1001))).toHaveLength(1000);
    expect(safeDiagnostic('a'.repeat(50_000))).toHaveLength(1000);
  });
  it('keeps the FIRST 1000 by default and the LAST 1000 with tail', () => {
    expect(safeDiagnostic(`HEAD${'a'.repeat(1000)}TAIL`)).toBe(`HEAD${'a'.repeat(996)}`);
    expect(safeDiagnostic(`HEAD${'a'.repeat(1000)}TAIL`, { tail: true })).toBe(`${'a'.repeat(996)}TAIL`);
    expect(safeDiagnostic('a'.repeat(1000), { tail: true })).toHaveLength(1000);
    expect(safeDiagnostic('a'.repeat(1001), { tail: true })).toHaveLength(1000);
    expect(safeDiagnostic('a'.repeat(999), { tail: true })).toHaveLength(999);
  });
  // Kills: the bound applied BEFORE redaction, which can leave the front of a token at the cut.
  it('redacts before it cuts, so a cut never leaves part of a secret', () => {
    const head = safeDiagnostic(`${'a'.repeat(994)} ghp_SYNTHSECRET0123456789`);
    expect(head).toHaveLength(1000);
    expect(head).not.toMatch(/ghp_/);
    const tail = safeDiagnostic(`ghp_SYNTHSECRET0123456789 ${'a'.repeat(994)}`, { tail: true });
    expect(tail).toHaveLength(1000);
    expect(tail).not.toMatch(/ECRET|0123/);
  });
  // Kills: trim removed (the cut would end or begin on a space).
  it('trims the result', () => {
    expect(safeDiagnostic('  \n x \n ')).toBe('x');
  });
});

describe('#5976 C a failed preparation step says why, without a secret', () => {
  const batch = { worktree: '/disk/train' };
  const STEPS = [
    ['pnpm', 'install', 'pnpm install failed', 0],
    ['pnpm', 'prisma', 'pnpm prisma failed', 1],
    ['tsc-slot', 'run', 'tsc-slot run failed', 2],
  ] as const;
  /** A runner that succeeds until step `failing`, where it answers `answer`. */
  const runnerFailingAt = (failing: number, answer: Record<string, unknown>) => {
    let step = 0;
    return vi.fn(async () => (step++ === failing ? answer : { code: 0 }));
  };
  const prepare = (failing: number, answer: Record<string, unknown>) => {
    const run = runnerFailingAt(failing, answer);
    return runBuiltSuite(batch, null, { run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' }).then((result: { status: string; reason: string }) => ({ result, run }));
  };

  // Kills: a reason that drops the diagnostic (the old `${command} ${args[0]} failed`); one that keeps the stderr's start; one that is unbounded.
  it.each(STEPS)('%s %s: the reason names the step, then the END of its stderr', async (_command, _arg, label, index) => {
    const stderr = `FIRST_LINE_MARKER\n${'filler line\n'.repeat(400)}ERR_PNPM_LAST_MARKER: it broke`;
    const { result, run } = await prepare(index, { code: 1, stderr });
    expect(result.status).toBe('ERROR');
    expect(result.reason.startsWith(`${label}: `)).toBe(true);
    expect(result.reason).toContain('ERR_PNPM_LAST_MARKER: it broke');
    expect(result.reason).not.toContain('FIRST_LINE_MARKER');
    expect(result.reason.length).toBeLessThanOrEqual(label.length + 2 + DIAGNOSTIC_LIMIT);
    expect(result.reason).not.toMatch(/\n/);
    // Nothing after the failed step runs.
    expect(run).toHaveBeenCalledTimes(index + 1);
  });
  // Kills: stderr used raw (no redaction) in the reason.
  it('never carries a credential, in any form the diagnostics redact', async () => {
    const stderr = [
      'ERR_PNPM_FETCH_401 GET https://user:SYNTHPASS@registry.example.test/pkg',
      'Authorization: token SYNTHAUTHTOKEN',
      'Cookie: sid=SYNTHCOOKIE',
      'using ghp_ab\x01SYNTHTAIL and Bearer SYNTHBEARER',
      'NPM_TOKEN=SYNTHNPM',
    ].join('\n');
    for (const [, , , index] of STEPS) {
      const { result } = await prepare(index, { code: 1, stderr });
      for (const secret of ['SYNTHPASS', 'SYNTHAUTHTOKEN', 'SYNTHCOOKIE', 'SYNTHTAIL', 'SYNTHBEARER', 'SYNTHNPM']) expect(result.reason).not.toContain(secret);
      expect(result.reason).toContain('ERR_PNPM_FETCH_401');
    }
  });
  it('drops terminal escapes from what it keeps', async () => {
    const { result } = await prepare(0, { code: 1, stderr: '\x1b[31mERR_PNPM_RED\x1b[0m\x07 done' });
    expect(result.reason).toBe('pnpm install failed: ERR_PNPM_RED done');
  });
  // Kills: error and signal left out, which is all a command that never started has.
  it('says why a command that never started failed', async () => {
    const missing = await prepare(2, { code: null, stderr: '', error: 'spawnSync tsc-slot ENOENT' });
    expect(missing.result.reason).toBe('tsc-slot run failed: spawnSync tsc-slot ENOENT');
    const killed = await prepare(0, { code: null, signal: 'SIGKILL', stderr: '' });
    expect(killed.result.reason).toBe('pnpm install failed: signal SIGKILL');
  });
  it('keeps the plain reason when the command said nothing', async () => {
    expect((await prepare(0, { code: 1 })).result.reason).toBe('pnpm install failed');
    expect((await prepare(1, { code: 1, stderr: '' })).result.reason).toBe('pnpm prisma failed');
  });
});

describe('#5976 C the worktree path may be a symlink to the receipt\'s worktree', () => {
  const HEAD = 'c'.repeat(40);
  const receipt = (worktree: string) => ({ repo: 'amalitlab/amalit-server', base: 'a'.repeat(40), head: 'b'.repeat(40), worktree, historical: false, diagnostic: false, merged: [{ number: 1, head: HEAD }], dropped: [] });
  function world() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'train5976c-')));
    const real = join(root, 'real'); const other = join(root, 'other'); const gitDir = join(root, 'gitdir');
    for (const d of [real, other, gitDir]) mkdirSync(d);
    symlinkSync(real, join(root, 'link')); symlinkSync(other, join(root, 'wrong'));
    const write = (worktree: string) => writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify(receipt(worktree)));
    const run = vi.fn(() => ({ code: 0, stdout: `${gitDir}\n`, stderr: '' }));
    return { root, real, other, link: join(root, 'link'), wrong: join(root, 'wrong'), gitDir, write, run, close: () => rmSync(root, { recursive: true, force: true }) };
  }
  // Kills: a string comparison of the two paths instead of their real paths.
  it('accepts the real path, a symlink to it, and a dotted path, whichever way the receipt names it', () => {
    const w = world();
    try {
      for (const recorded of [w.real, w.link]) {
        w.write(recorded);
        for (const given of [w.real, w.link, `${w.real}/../real`, `${w.link}/.`]) {
          const { state, gitDir } = readBuildState(given, w.run);
          expect(state.worktree).toBe(recorded);
          expect(gitDir).toBe(w.gitDir);
        }
      }
    } finally { w.close(); }
  });
  // Kills: the comparison removed.
  it('refuses a symlink to another worktree, and another real path', () => {
    const w = world();
    try {
      w.write(w.real);
      expect(() => readBuildState(w.wrong, w.run)).toThrow('build receipt names another worktree');
      expect(() => readBuildState(w.other, w.run)).toThrow('build receipt names another worktree');
    } finally { w.close(); }
  });
  it('refuses a relative path before it runs anything', () => {
    const w = world();
    try {
      w.write(w.real);
      expect(() => readBuildState('real', w.run)).toThrow('test needs an absolute worktree path');
      expect(w.run).not.toHaveBeenCalled();
    } finally { w.close(); }
  });
});

describe('#5976 C the untracked-file integrity guard', () => {
  const head = 'b'.repeat(40);
  const batch = { worktree: '/disk/train', head };
  const runner = (status: { code: number; stdout: string }, headOut = `${head}\n`) => vi.fn(async (_cmd: string, args: string[]) =>
    args.includes('rev-parse') ? { code: 0, stdout: headOut } : status);
  it('accepts the built head with a clean tree', async () => {
    expect(await verifyBuiltHead(batch, runner({ code: 0, stdout: '' }))).toBe(true);
  });
  // Kills: the status check removed or loosened.
  it.each([
    ['an unexpected untracked file', '?? stray-from-a-hook.txt\n'],
    ['an untracked directory', '?? generated/\n'],
    ['a modified tracked file', ' M src/a.ts\n'],
    ['a staged file', 'A  src/b.ts\n'],
  ])('refuses %s', async (_label, stdout) => {
    expect(await verifyBuiltHead(batch, runner({ code: 0, stdout }))).toBe(false);
  });
  it('refuses a status command that failed, and a head that moved', async () => {
    expect(await verifyBuiltHead(batch, runner({ code: 128, stdout: '' }))).toBe(false);
    expect(await verifyBuiltHead(batch, runner({ code: 0, stdout: '' }, `${'d'.repeat(40)}\n`))).toBe(false);
  });
  // Kills: `--untracked-files=normal` dropped or changed to `no`, which hides untracked files.
  it('asks git for untracked files, in porcelain form', async () => {
    const run = runner({ code: 0, stdout: '' });
    await verifyBuiltHead(batch, run);
    expect(run).toHaveBeenCalledWith('git', ['-C', '/disk/train', 'status', '--porcelain', '--untracked-files=normal']);
  });
});

describe('#5976 C HELP: how push judges readiness', () => {
  it('says push consumes the shared list verdict and names the checks that are separate', () => {
    expect(HELP).toMatch(/push judges a PR's readiness by that same list verdict, not by a rule of its own/);
    expect(HELP).toMatch(/ELIGIBLE at the head that was tested, twice/);
    expect(HELP).toMatch(/migration receipts, fresh main, the clock window/);
  });
});

describe('#5976 C the host-setup facts in scripts/merge-train.md are what the code does', () => {
  const batch = { worktree: '/disk/train' };
  const reportOpts = { tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' };
  const passingReport = JSON.stringify({ numTotalTests: 1, numFailedTestSuites: 0, numFailedTests: 0, testResults: [] });
  const quiet = JSON.stringify({ version: 1, unhandledErrors: 0 });
  const calls = (run: ReturnType<typeof vi.fn>) => run.mock.calls as unknown as [string, string[], { env: Record<string, string> }][];
  const okRun = () => vi.fn(async (_c: string, _a: string[], o: { report?: string }) => ({ code: 0, report: o.report ? passingReport : undefined, unhandledReport: o.report ? quiet : undefined }));
  const withTestDatabase = async (value: string | undefined, body: () => Promise<void>) => {
    const saved = process.env.TEST_DATABASE_URL;
    if (value === undefined) delete process.env.TEST_DATABASE_URL; else process.env.TEST_DATABASE_URL = value;
    try { await body(); } finally { if (saved === undefined) delete process.env.TEST_DATABASE_URL; else process.env.TEST_DATABASE_URL = saved; }
  };
  const row = (name: string) => GUIDE.split('\n').find((l) => l.startsWith(`| ${name} |`)) ?? '';

  // Kills: a changed default (user, port, database) with the guide left as it was, and the reverse.
  it('the guide states the default test database the code uses, and TEST_DATABASE_URL overrides it', async () => {
    const stated = /`(postgresql:\/\/[^`]+)`/.exec(row('Test database'))?.[1];
    expect(stated).toBeTruthy();
    await withTestDatabase(undefined, async () => {
      const run = okRun();
      await runBuiltSuite(batch, null, { run, ...reportOpts });
      for (const [, , options] of calls(run)) expect(options.env.DATABASE_URL).toBe(stated);
    });
    await withTestDatabase('postgresql://synthetic@example.test:5999/other', async () => {
      const run = okRun();
      await runBuiltSuite(batch, null, { run, ...reportOpts });
      for (const [, , options] of calls(run)) expect(options.env.DATABASE_URL).toBe('postgresql://synthetic@example.test:5999/other');
    });
    expect(row('Test database')).toContain('TEST_DATABASE_URL');
  });
  // Kills: the typecheck moved under `--test-slot`, or run outside tsc-slot.
  it('a full run typechecks under tsc-slot with and without --test-slot; a rerun does not typecheck', async () => {
    const stated = 'tsc-slot run -- pnpm tsc --noEmit';
    expect(row('`tsc-slot`')).toContain(stated);
    for (const useTestSlot of [false, true]) {
      const run = okRun();
      await runBuiltSuite(batch, null, { run, ...reportOpts, useTestSlot, workers: useTestSlot ? 4 : 12 });
      const names = calls(run).map(([command]) => command);
      expect(names).toEqual(['pnpm', 'pnpm', 'tsc-slot', useTestSlot ? 'test-slot' : 'pnpm']);
      expect(calls(run)[2][1].join(' ')).toBe('run -- pnpm tsc --noEmit');
      expect(calls(run)[2][2].env.NODE_OPTIONS).toContain('--max-old-space-size=8192');
    }
    const rerun = okRun();
    await runBuiltSuite(batch, ['src/a.test.ts'], { run: rerun, ...reportOpts });
    expect(calls(rerun).map(([command]) => command)).toEqual(['pnpm']);
  });
  // Kills: the 4-fork cap under --test-slot or the 12-fork cap removed; a changed message.
  it('--workers is 1 to 12, or 1 to 4 with --test-slot, with the message the guide quotes', async () => {
    const message = 'workers must be 1–12, or 1–4 with test-slot';
    expect(row('`--test-slot`')).toContain(message);
    for (const [workers, useTestSlot, ok] of [[12, false, true], [13, false, false], [0, false, false], [4, true, true], [5, true, false]] as const) {
      const run = okRun();
      const result = await runBuiltSuite(batch, null, { run, ...reportOpts, workers, useTestSlot });
      expect(result.status === 'ERROR' && result.reason === message, `${workers} ${useTestSlot}`).toBe(!ok);
      expect(run.mock.calls.length > 0, `${workers} ${useTestSlot}`).toBe(ok);
    }
  });
  // Kills: AMALIT_TEST_MAX_WORKERS, AMALIT_TEST_PARALLEL or AMALIT_TEST_SLOW not set.
  it('sets the fork count, parallel mode and the slow tests for every step', async () => {
    const run = okRun();
    await runBuiltSuite(batch, null, { run, ...reportOpts, workers: 7 });
    for (const [, , options] of calls(run)) {
      expect(options.env.AMALIT_TEST_MAX_WORKERS).toBe('7');
      expect(options.env.AMALIT_TEST_PARALLEL).toBe('1');
      expect(options.env.AMALIT_TEST_SLOW).toBe('1');
    }
    expect(row('`--workers <1-12>`')).toContain('AMALIT_TEST_MAX_WORKERS');
    expect(row('`--workers <1-12>`')).toContain('AMALIT_TEST_SLOW=1');
  });
  // Kills: the timeout message changed without the guide.
  it('test-slot exit 75 with no report is "test-slot timed out; no suite ran", as the guide says', async () => {
    const run = vi.fn(async (command: string) => (command === 'test-slot' ? { code: 75 } : { code: 0 }));
    const result = await runBuiltSuite(batch, null, { run, ...reportOpts, useTestSlot: true, workers: 4 });
    expect(result).toEqual({ status: 'ERROR', failures: [], reason: 'test-slot timed out; no suite ran' });
    expect(row('`--test-slot`')).toContain('test-slot timed out; no suite ran');
  });
  it('the guide states the grant honestly: the 12-fork default is the operator\'s, and nothing checks it', () => {
    expect(row('`--workers <1-12>`')).toMatch(/merge-train operator's explicit grant for a train, not a host-wide grant/);
    expect(row('`--workers <1-12>`')).toMatch(/Nothing in the script checks the grant/);
    expect(GUIDE).toMatch(/`push` accepts only a result with `maxWorkers: 12` and `testSlot: false`/);
  });
});
