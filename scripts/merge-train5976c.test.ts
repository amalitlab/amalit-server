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
import { DIAGNOSTIC_LIMIT, INPUT_LIMIT, safeDiagnostic } from './merge-train-diagnostic.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { safeDiagnostic as pushSafeDiagnostic } from './merge-train-push.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { execSuiteCommand, readBuildState, runBuiltSuite, testDatabaseUrl, verifyBuiltHead } from './merge-train-test.mjs';
// @ts-expect-error — plain .mjs module without declarations
import { HELP } from './merge-train.mjs';

const GUIDE = readFileSync(new URL('./merge-train.md', import.meta.url), 'utf8');
/** #5976 item 4: these pins test the runner and the guide, not the execution boundary, so each command runs as given. */
const passThrough = (command: string, args: string[]) => [command, args];
/** The test database URL a boundary checked (#8083 item 5: runBuiltSuite never falls back to the environment). */
const CHECKED_DB = 'postgresql://t@localhost:5432/hadron_test';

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
      // #8057: a bare value runs to whitespace, so `&x=1` goes with the secret (a secret kept is worse than a message lost).
      ['token=SYNTHTOK&x=1', 'SYNTHTOK', 'token=[REDACTED]'],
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

describe('#5976 C safeDiagnostic: the forms the first review found (a closed list, each one pinned)', () => {
  // Kills: the URL rule limited to http, https and ssh; the userinfo cut at the first `/`.
  it.each([
    ['postgresql://holger:SYNTHPW@localhost:5432/hadron_test', 'SYNTHPW', 'postgresql://[REDACTED]@localhost:5432/hadron_test'],
    ['redis://:SYNTHPW@cache:6379/0', 'SYNTHPW', 'redis://[REDACTED]@cache:6379/0'],
    ['mongodb+srv://u:SYNTHPW@cluster.example.test/db', 'SYNTHPW', 'mongodb+srv://[REDACTED]@cluster.example.test/db'],
    ['https://u:pa/ss-SYNTHPW@host.example.test/x', 'SYNTHPW', 'https://[REDACTED]@host.example.test/x'],
    ['https://u:p@ss-SYNTHPW@host.example.test/x', 'SYNTHPW', 'https://[REDACTED]@host.example.test/x'],
  ])('redacts the userinfo of %s', (input, secret, expected) => {
    const out = safeDiagnostic(input);
    expect(out).not.toContain(secret);
    expect(out).toBe(expected);
  });
  it('leaves a URL with no userinfo, and an scp-style remote, as they are', () => {
    for (const text of ['https://github.com/o/r.git: not found', 'git@github.com:o/r.git failed', 'fetch https://registry.example.test/pkg/-/pkg-1.0.0.tgz']) {
      expect(safeDiagnostic(text)).toBe(text);
    }
  });
  // Kills: the key-value rule without an optional quote on either side; the Authorization rule limited to `:`.
  it.each([
    ['{"token":"SYNTHJSON1","x":1}', 'SYNTHJSON1'],
    ['{"api_key": "SYNTHJSON2"}', 'SYNTHJSON2'],
    ['"Authorization": "token SYNTHJSON3"', 'SYNTHJSON3'],
    ['{"password":"SYNTHJSON4"}', 'SYNTHJSON4'],
    ['authorization=SYNTHEQ1', 'SYNTHEQ1'],
    ['Authorization="token SYNTHEQ2"', 'SYNTHEQ2'],
    ["cookie='sid=SYNTHEQ3'", 'SYNTHEQ3'],
  ])('redacts the value in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: no flag rule.
  it.each([
    ['pnpm --password SYNTHFLAG1 install', 'SYNTHFLAG1', 'pnpm --password [REDACTED] install'],
    ['cmd --token=SYNTHFLAG2 -v', 'SYNTHFLAG2', 'cmd --token=[REDACTED] -v'],
    // #8057: a flag-shaped word is no longer a reason to keep -p's value, except for the mysql family (below); the value of -p goes, and so does the key's.
    ['cmd -p --api-key SYNTHFLAG3', 'SYNTHFLAG3', 'cmd -p [REDACTED] [REDACTED]'],
    ['cmd --registry-token SYNTHFLAG4 x', 'SYNTHFLAG4', 'cmd --registry-token [REDACTED] x'],
  ])('redacts the value of the flag in %s', (input, secret, expected) => {
    const out = safeDiagnostic(input);
    expect(out).not.toContain(secret);
    expect(out).toBe(expected);
  });
  // Kills: a token prefix dropped from the list; a `\b` in place of the lookbehind (which fails after `_`).
  it.each([
    ['npm_SYNTH0123456789abcdef', 'SYNTH0123'],
    ['glpat-SYNTH_0123-abcdef', 'SYNTH_0123'],
    ['xoxb-111-222-SYNTHabc', 'SYNTHabc'],
    ['AKIASYNTHSYNTH012345', 'SYNTHSYNTH012345'],
    ['NPM_ghp_SYNTH0123456789', 'SYNTH0123456789'],
    ['GITHUB_hdr_SYNTH0123456789', 'SYNTH0123456789'],
  ])('redacts the token shape in %s', (input, secret) => {
    const out = safeDiagnostic(`value ${input} end`);
    expect(out).not.toContain(secret);
    expect(out).toContain('[REDACTED]');
    expect(out.startsWith('value ') && out.endsWith(' end')).toBe(true);
  });
  it('does not mistake a longer word for a token prefix', () => {
    for (const text of ['pnpm_install failed', 'the task-force sk-', 'npm_', 'a pnpm_lockfile error', 'unpacked-1.0.tgz']) {
      expect(safeDiagnostic(text)).toBe(text);
    }
  });
  // Kills: format characters and C1 controls left in, which split a token without a visible mark.
  it.each([
    ['a zero-width space', 'ghp_SEC\u200bRET0123'],
    ['a zero-width joiner', 'ghp_SEC\u200dRET0123'],
    ['a bidi mark', 'ghp_SEC\u202eRET0123'],
    ['a soft hyphen', 'ghp_SEC\u00adRET0123'],
    ['a word joiner', 'ghp_SEC\u2060RET0123'],
    ['a line separator', 'ghp_SEC\u2028RET0123'],
    ['an 8-bit CSI', 'ghp_SEC\u009bRET0123'],
  ])('a token interrupted by %s is redacted whole', (_label, text) => {
    const out = safeDiagnostic(`x ${text} y`);
    expect(out).toBe('x [REDACTED] y');
  });
  it('keeps ordinary non-ASCII text', () => {
    expect(safeDiagnostic('Fehler: Datei „größe.txt“ nicht gefunden ✓')).toBe('Fehler: Datei „größe.txt“ nicht gefunden ✓');
  });
});

describe('#5976 C safeDiagnostic: the forms the second review found', () => {
  // Kills: a value class that stops at the first space; no quoted alternative.
  it.each([
    ['{"password": "two words SYNTHQ1"}', 'SYNTHQ1'],
    ["password = 'it is SYNTHQ2'", 'SYNTHQ2'],
    ['{"token": "SYNTHQ3 and more"}', 'SYNTHQ3'],
    ['"token": "unterminated SYNTHQ4', 'SYNTHQ4'],
    ['secret: "a b c SYNTHQ5" next', 'SYNTHQ5'],
  ])('redacts a quoted value with spaces in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('keeps what follows a closed quoted value', () => {
    expect(safeDiagnostic('{"password": "two words SYNTHQ1", "user": "bob"}')).toContain('"user": "bob"');
    expect(safeDiagnostic('token="a b" next=1')).toBe('token=[REDACTED] next=1');
  });
  // Kills: the name list anchored at a separator (the old `(?:prefix[_-])*word`); a word missing from the list.
  it.each([
    ['PGPASSWORD=SYNTHN1 psql', 'SYNTHN1'],
    ['accessToken: SYNTHN2', 'SYNTHN2'],
    ['secretKey=SYNTHN3', 'SYNTHN3'],
    ['clientSecret = SYNTHN4', 'SYNTHN4'],
    ['passphrase: SYNTHN5', 'SYNTHN5'],
    ['private_key=SYNTHN6', 'SYNTHN6'],
    ['privateKey: SYNTHN7', 'SYNTHN7'],
    ['aws_secret_access_key = SYNTHN8', 'SYNTHN8'],
    ['AWS_ACCESS_KEY_ID_SECRET=SYNTHN9', 'SYNTHN9'],
    ['db_credentials: SYNTHN10', 'SYNTHN10'],
    ['token_value=SYNTHN11', 'SYNTHN11'],
    ['--registry-passphrase SYNTHN12', 'SYNTHN12'],
  ])('redacts the value of the name in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: the flag rule limited to the name list; no -u rule.
  it.each([
    ['curl -u user:SYNTHU1 https://x.example.test', 'SYNTHU1'],
    ['curl --user admin:SYNTHU2 https://x.example.test', 'SYNTHU2'],
    ['curl --proxy-user p:SYNTHU3 x', 'SYNTHU3'],
  ])('redacts the credential of the flag in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: no JWT, PEM, dckr_pat_, signed-URL or Authorization-without-colon rule.
  it.each([
    ['t eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkw.SYNTHJWTsig ok', 'SYNTHJWTsig'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\nSYNTHPEM\n-----END RSA PRIVATE KEY----- after', 'SYNTHPEM'],
    ['-----BEGIN PRIVATE KEY-----\nSYNTHPEM2 and no end line', 'SYNTHPEM2'],
    ['https://blob.example.test/x?sv=1&sig=SYNTHSIG1&se=2', 'SYNTHSIG1'],
    ['https://s3.example.test/x?X-Amz-Signature=SYNTHSIG2', 'SYNTHSIG2'],
    ['dckr_pat_SYNTHDOCKER0123', 'SYNTHDOCKER'],
    ['Authorization Basic SYNTHAUTH1', 'SYNTHAUTH1'],
    ['Authorization Bearer SYNTHAUTH2', 'SYNTHAUTH2'],
    ['Authorization Token SYNTHAUTH3', 'SYNTHAUTH3'],
    ['Authorization Digest SYNTHAUTH4', 'SYNTHAUTH4'],
    ['Authorization Negotiate SYNTHAUTH5', 'SYNTHAUTH5'],
    ['sent Basic c3ludGhldGljOlNZTlRIQkFTSUM= back', 'c3ludGhldGljOlNZTlRIQkFTSUM'],
    ['AWS_SECRET_ACCESS_KEY=SYNTHAWS1', 'SYNTHAWS1'],
    ['access_key: SYNTHAWS2', 'SYNTHAWS2'],
  ])('redacts the form in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('keeps the text around a private key, and ordinary text with these words in it', () => {
    expect(safeDiagnostic('before -----BEGIN PRIVATE KEY-----\nX\n-----END PRIVATE KEY----- after')).toBe('before [REDACTED] after');
    for (const text of ['pnpm_install failed', "Property 'name' is missing in type", 'error TS2322: string is not number', 'git@github.com:o/r.git failed', 'tokenizer ok', 'Authorization failed for the request', 'Basic installation finished', 'See the Basic usage notes']) {
      expect(safeDiagnostic(text), text).toBe(text);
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
    return runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/report.json' }).then((result: { status: string; reason: string }) => ({ result, run }));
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
  // Kills: stdout not read (tsc writes its diagnostics there); stderr before stdout.
  it('reads stdout too, since tsc writes its errors there, and ends on stderr', async () => {
    const tsc = await prepare(2, { code: 2, stdout: "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.", stderr: '' });
    expect(tsc.result.reason).toBe("tsc-slot run failed: src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.");
    const both = await prepare(0, { code: 1, stdout: 'STDOUT_MARK', stderr: 'STDERR_MARK' });
    expect(both.result.reason).toBe('pnpm install failed: STDOUT_MARK STDERR_MARK');
    const long = await prepare(0, { code: 1, stdout: `${'o'.repeat(900)}STDOUT_END`, stderr: `${'e'.repeat(1100)}STDERR_END` });
    expect(long.result.reason).toContain('STDERR_END');
    expect(long.result.reason).not.toContain('STDOUT_END');
  });
  it('never carries a credential printed on stdout either', async () => {
    const { result } = await prepare(1, { code: 1, stdout: 'DATABASE_URL=postgresql://holger:SYNTHPW@localhost/db\n{"token":"SYNTHJSON"}', stderr: '' });
    expect(result.reason).not.toMatch(/SYNTHPW|SYNTHJSON/);
    expect(result.reason).toContain('pnpm prisma failed');
  });
  // Kills: execSuiteCommand dropping stdout (the runner is what makes it reach the reason).
  it('the real command runner returns stdout and stderr both', () => {
    const r = execSuiteCommand(process.execPath, ['-e', "console.log('TO_STDOUT'); console.error('TO_STDERR'); process.exit(3)"], { cwd: process.cwd(), env: process.env });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('TO_STDOUT\n');
    expect(r.stderr).toBe('TO_STDERR\n');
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
    // #5976 item 4 adds --ignore-submodules=all: the check never enters a submodule a batch could have planted.
    expect(run).toHaveBeenCalledWith('git', ['-C', '/disk/train', 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=all']);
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
  const row = (name: string) => GUIDE.split('\n').find((l) => l.startsWith(`| ${name} |`)) ?? '';

  // Kills: a changed default (user, port, database) with the guide left as it was, and the reverse. Since #8083 item 5 the
  // default and the override live in testDatabaseUrl (the boundary's check), and every command gets the URL it returned.
  it('the guide states the default test database the code uses, and TEST_DATABASE_URL overrides it', async () => {
    const stated = /`(postgresql:\/\/[^`]+)`/.exec(row('Test database'))?.[1];
    expect(stated).toBeTruthy();
    expect(testDatabaseUrl({})).toEqual({ ok: true, url: stated });
    const override = 'postgresql://synthetic@localhost:5999/other';
    expect(testDatabaseUrl({ TEST_DATABASE_URL: override })).toEqual({ ok: true, url: override });
    const run = okRun();
    await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: override, run, ...reportOpts });
    expect(calls(run).length).toBeGreaterThan(0);
    for (const [, , options] of calls(run)) expect(options.env.DATABASE_URL).toBe(override);
    expect(row('Test database')).toContain('TEST_DATABASE_URL');
  });
  // Kills: the typecheck moved under `--test-slot`, or run outside tsc-slot.
  it('a full run typechecks under tsc-slot with and without --test-slot; a rerun does not typecheck', async () => {
    const stated = 'tsc-slot run -- pnpm tsc --noEmit';
    expect(row('`tsc-slot`')).toContain(stated);
    for (const useTestSlot of [false, true]) {
      const run = okRun();
      await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts, useTestSlot, workers: useTestSlot ? 4 : 12 });
      const names = calls(run).map(([command]) => command);
      expect(names).toEqual(['pnpm', 'pnpm', 'tsc-slot', useTestSlot ? 'test-slot' : 'pnpm']);
      expect(calls(run)[2][1].join(' ')).toBe('run -- pnpm tsc --noEmit');
      expect(calls(run)[2][2].env.NODE_OPTIONS).toContain('--max-old-space-size=8192');
    }
    const rerun = okRun();
    await runBuiltSuite(batch, ['src/a.test.ts'], { isolate: passThrough, databaseUrl: CHECKED_DB, run: rerun, ...reportOpts });
    expect(calls(rerun).map(([command]) => command)).toEqual(['pnpm']);
  });
  // Kills: the 4-fork cap under --test-slot or the 12-fork cap removed; a changed message.
  it('--workers is 1 to 12, or 1 to 4 with --test-slot, with the message the guide quotes', async () => {
    const message = 'workers must be 1–12, or 1–4 with test-slot';
    expect(row('`--test-slot`')).toContain(message);
    for (const [workers, useTestSlot, ok] of [[12, false, true], [13, false, false], [0, false, false], [4, true, true], [5, true, false]] as const) {
      const run = okRun();
      const result = await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts, workers, useTestSlot });
      expect(result.status === 'ERROR' && result.reason === message, `${workers} ${useTestSlot}`).toBe(!ok);
      expect(run.mock.calls.length > 0, `${workers} ${useTestSlot}`).toBe(ok);
    }
  });
  // Kills: AMALIT_TEST_MAX_WORKERS, AMALIT_TEST_PARALLEL or AMALIT_TEST_SLOW not set.
  it('sets the fork count, parallel mode and the slow tests for every step', async () => {
    const run = okRun();
    await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts, workers: 7 });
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
    const result = await runBuiltSuite(batch, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, ...reportOpts, useTestSlot: true, workers: 4 });
    expect(result).toEqual({ status: 'ERROR', failures: [], reason: 'test-slot timed out; no suite ran' });
    expect(row('`--test-slot`')).toContain('test-slot timed out; no suite ran');
  });
  it('the guide states the grant honestly: the 12-fork default is the operator\'s, and nothing checks it', () => {
    expect(row('`--workers <1-12>`')).toMatch(/merge-train operator's explicit grant for a train, not a host-wide grant/);
    expect(row('`--workers <1-12>`')).toMatch(/Nothing in the script checks the grant/);
    expect(GUIDE).toMatch(/`push` accepts only a result with `maxWorkers: 12` and `testSlot: false`/);
  });
});

describe('#5976 C the recovery text in scripts/merge-train.md names what the code leaves behind', () => {
  const source = readFileSync(new URL('./merge-train-test.mjs', import.meta.url), 'utf8');
  // Kills: the report directory renamed or given another file without the guide. Since #5976 item 4 it is also the
  // sandbox's /tmp and holds the run's own pnpm store, so the guide removes it by ownership, not by its contents.
  it('the report directory holds vitest.json, vitest.json.unhandled and the run\'s pnpm store, and the guide says rmdir alone refuses it', async () => {
    expect(source).toContain("join(runDir, 'pnpm-store')");
    expect(source).toContain("join(reportDir, 'vitest.json')");
    expect(source).toContain("mkdtempSync(join(tmpdir, 'mtr-'))");
    const run = vi.fn(async () => ({ code: 0 }));
    await runBuiltSuite({ worktree: '/disk/train' }, null, { isolate: passThrough, databaseUrl: CHECKED_DB, run, tmpdir: '/disk/tmp', reportPath: '/disk/tmp/mtr-X/vitest.json' });
    const options = run.mock.calls.at(-1)?.[2] as { report?: string; unhandledReportPath?: string };
    expect(options.unhandledReportPath).toBe(`${options.report}.unhandled`);
    expect(GUIDE).toMatch(/holds `vitest\.json`, `vitest\.json\.unhandled`, the run's own `pnpm-store\/` and whatever the batch\s+left in its `\/tmp`, so `rmdir` refuses it/);
    expect(GUIDE).toMatch(/a directory that fails any of these is not\s+the train's, so leave it/);
  });
  // Kills: the quiescence rule reverting to "skipped must be 0", which a shared host can never meet, or losing its second part.
  it('states one quiescence rule: what you can see is empty, and the worktree is closed to other users', () => {
    expect(GUIDE).toMatch(/One rule, in two parts/);
    expect(GUIDE).toContain('echo "unreadable processes: $n"');
    expect(GUIDE).toMatch(/ps -eo pid,user,args \| grep -E 'merge-train/);
    expect(GUIDE).toMatch(/is normally not zero on a shared host: it is not part of the rule/);
    expect(GUIDE).toContain("stat -c '%U %a' <worktree>");
    expect(GUIDE).toMatch(/hidepid/);
    expect(GUIDE).not.toMatch(/skipped: 0|`skipped: 0`|counts as running/);
  });
  it('removes the report directory only when it is the train\'s: under your own TMPDIR, named mtr-, yours, from your run', () => {
    expect(GUIDE).toMatch(/direct child of your own `TMPDIR`, named `mtr-` and six characters, owned by you \(`stat -c %U`\)/);
    expect(GUIDE).toContain('rm -rf -- <dir>');
  });
  it('gives the birth-time command for both stat flavours and says what to do when it prints 0 or -', () => {
    expect(GUIDE).toContain("stat -c '%U %w' <lock>");
    expect(GUIDE).toContain("stat -f '%Su %SB' <lock>");
    expect(GUIDE).toMatch(/prints `0` or `-`, use the modification time/);
  });
});

describe('#8025 the four pin gaps the reviews of #7998 found', () => {
  // Kills: the bare Basic rule's length bound moved from 8 to 9 (or 7).
  it('a bare Basic value of exactly eight base64 characters is redacted, seven are not', () => {
    expect(safeDiagnostic('sent Basic abcd1234 back')).toBe('sent Basic [REDACTED] back');
    expect(safeDiagnostic('sent Basic abcd123 back')).toBe('sent Basic abcd123 back');
  });
  // Kills: the JWT's third segment required to be non-empty (`*` turned into `+`).
  it('a JWT with an empty signature (an unsigned token) is redacted whole', () => {
    const out = safeDiagnostic('t eyJhbGciOiJub25lIn0.eyJzdWIiOiJTWU5USEpXVCJ9. ok');
    expect(out).not.toContain('SYNTHJWT');
    expect(out).not.toContain('eyJzdWIi');
    expect(out).toBe('t [REDACTED] ok');
  });
  // Kills: `passwd` taken out of the word list.
  it.each([['passwd=SYNTHPASSWD1', 'SYNTHPASSWD1'], ['DB_PASSWD: SYNTHPASSWD2', 'SYNTHPASSWD2'], ['--passwd SYNTHPASSWD3', 'SYNTHPASSWD3']])('redacts the value of %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: `x-amz-credential` taken out of the signed-URL list.
  it('redacts an X-Amz-Credential value as well as the signature', () => {
    const out = safeDiagnostic('https://s3.example.test/x?X-Amz-Credential=SYNTHCRED1%2F20261222&X-Amz-Date=20261222');
    expect(out).not.toContain('SYNTHCRED1');
    // #8057: the value runs to whitespace, so the parameters after it go too (a secret kept is worse than a message lost).
    expect(out).toBe('https://s3.example.test/x?X-Amz-Credential=[REDACTED]');
  });
});

describe('#8025 the further forms named in the issue', () => {
  // Kills: a quoted value that ends at an escaped quote.
  it.each([
    ['{"secret":"a\\"SYNTHESC1 b c"}', 'SYNTHESC1'],
    ['{"password": "x\\\\\\"SYNTHESC2 tail"}', 'SYNTHESC2'],
    ["token='it\\'s SYNTHESC3 x'", 'SYNTHESC3'],
    ['--password "two \\"SYNTHESC4 words"', 'SYNTHESC4'],
  ])('redacts a quoted value with an escaped quote in %s', (input, secret) => {
    const out = safeDiagnostic(input);
    expect(out).not.toContain(secret);
    expect(out).not.toMatch(/b c"|tail"|words"|x b/);
  });
  it('still stops a quoted value at its closing quote', () => {
    expect(safeDiagnostic('password="a b" user=bob')).toBe('password=[REDACTED] user=bob');
    expect(safeDiagnostic('{"password":"a\\"b","user":"bob"}')).toContain('"user":"bob"');
  });
  // Kills: no pass/pwd/_auth names; a name test that matches inside a longer word.
  it.each([
    ['pass=SYNTHPASS1 next', 'SYNTHPASS1'],
    ['PWD: SYNTHPASS2', 'SYNTHPASS2'],
    ['pwd=SYNTHPASS3', 'SYNTHPASS3'],
    ['_auth=SYNTHPASS4', 'SYNTHPASS4'],
    ['npm_config__auth: SYNTHPASS5', 'SYNTHPASS5'],
    ['db_pass = "SYNTHPASS6 x"', 'SYNTHPASS6'],
    ['{"pass":"SYNTHPASS7"}', 'SYNTHPASS7'],
  ])('redacts the value of the name in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('does not mistake a longer word for pass, pwd or _auth', () => {
    for (const text of ['passed=3 failed=0', 'bypass: enabled', 'compass=north', 'cwd=/home/x', 'author: Ann', 'pass the test']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
  // Kills: no -p rule; the port exemption removed; a quoted value cut at its first space.
  it.each([
    ['mysql -p SYNTHDASHP1 db', 'SYNTHDASHP1'],
    ['cmd -p "two SYNTHDASHP2 words" x', 'SYNTHDASHP2'],
  ])('redacts the value of -p in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('leaves -p with a port (ssh, docker run), or a bare mysql -p before another flag, alone', () => {
    expect(safeDiagnostic('ssh -p 2222 host')).toBe('ssh -p 2222 host');
    expect(safeDiagnostic('mkdir -p --verbose dir')).toBe('mkdir -p --verbose dir');
    expect(safeDiagnostic('mysql -p --host db.example.test')).toBe('mysql -p --host db.example.test');
    expect(safeDiagnostic('docker exec db mysql -pSYNTHEXEC1')).toBe('docker exec db mysql -p[REDACTED]');
  });
  // Kills: a flag value read as one word (a quote does not hide the rest); no `=` form for --user.
  it.each([
    ['curl --user=admin:SYNTHUSER1 x', 'SYNTHUSER1'],
    ['curl --proxy-user=p:SYNTHUSER2 x', 'SYNTHUSER2'],
    ['curl -u "admin:SYNTHUSER3 two" x', 'SYNTHUSER3'],
    ['curl --user "a b:SYNTHUSER4" x', 'SYNTHUSER4'],
    ["cmd --token 'SYNTHUSER5 and more' x", 'SYNTHUSER5'],
    ['cmd --registry-password "SYNTHUSER6 and more"', 'SYNTHUSER6'],
  ])('redacts the credential of the flag in %s', (input, secret) => {
    const out = safeDiagnostic(input);
    expect(out).not.toContain(secret);
    expect(out).not.toMatch(/two"|more|b:/);
  });
  // Kills: a signed-URL parameter redacted only after `?` or `&`.
  it.each([
    ['X-Amz-Signature=SYNTHSIGN1 in a header', 'SYNTHSIGN1'],
    ['{"sig":"x","signature=SYNTHSIGN2"}', 'SYNTHSIGN2'],
    ['param x-amz-security-token=SYNTHSIGN3', 'SYNTHSIGN3'],
  ])('redacts a signed-URL parameter outside a query string in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('does not touch a word that ends in sig or signature', () => {
    for (const text of ['design=flat', 'unsigned=true', 'assignature=none']) expect(safeDiagnostic(text), text).toBe(text);
  });
  // Kills: the PEM rule limited to `PRIVATE KEY-----` (a PGP block says `PRIVATE KEY BLOCK-----`).
  it('redacts a PGP private key block, to its end line or to the end of the text', () => {
    const block = safeDiagnostic('a -----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGBF\nSYNTHPGP1\n-----END PGP PRIVATE KEY BLOCK----- b');
    expect(block).toBe('a [REDACTED] b');
    expect(safeDiagnostic('-----BEGIN PGP PRIVATE KEY BLOCK-----\nSYNTHPGP2 and no end')).toBe('[REDACTED]');
    expect(safeDiagnostic('-----BEGIN PGP PUBLIC KEY BLOCK-----\nkeep\n-----END PGP PUBLIC KEY BLOCK-----')).toContain('keep');
  });
  // Kills: Bearer followed only by whitespace.
  it.each([
    ['Bearer: SYNTHBEAR1 x', 'SYNTHBEAR1'],
    ['bearer = SYNTHBEAR2', 'SYNTHBEAR2'],
    ['Bearer:SYNTHBEAR3', 'SYNTHBEAR3'],
  ])('redacts the value after a colon or equals in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: no digit-less base64 rule; a bound that redacts ordinary prose.
  it('redacts a digit-less base64 value after Basic when it is mixed-case and long, and keeps prose', () => {
    expect(safeDiagnostic('sent Basic dXNlcjptamFsbmZlaWNranQ back')).toBe('sent Basic [REDACTED] back');
    expect(safeDiagnostic('sent Basic dXNlcjpwaWpwbWVkbXJmdXA= back')).not.toContain('dXNlcjpwaWpwbWVkbXJmdXA');
    expect(safeDiagnostic('sent Basic AbcDefGhijklmnop back')).toBe('sent Basic [REDACTED] back');
    for (const text of ['Basic installation finished', 'Basic usage notes', 'See Basic Installation', 'a Basic configuration here', 'Basic abcdefghijklmnopqrst', 'Basic Configuration', 'Basic Configurationfinished', 'Basic InstallationNotes', 'Basic HTTPServer', 'Basic AbcDefGhijklmno']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
  // Kills: any one of the six prefixes dropped from the token list.
  it.each([
    ['sk_live_SYNTHSTRIPE0123456789', 'SYNTHSTRIPE'],
    ['sk_test_SYNTHSTRIPE0123456789', 'SYNTHSTRIPE'],
    ['shpat_SYNTHSHOP0123456789abcdef', 'SYNTHSHOP'],
    ['shpss_SYNTHSHOP0123456789abcdef', 'SYNTHSHOP'],
    ['sq0atp-SYNTHSQUARE0123456789', 'SYNTHSQUARE'],
    ['AIzaSyNTHETICKEY0123456789abcdef', 'NTHETICKEY'],
    ['SG.SYNTHSENDGRID0123456.SYNTHSENDGRID0123456', 'SYNTHSENDGRID'],
    ['ya29.SYNTHGOOGLE0123456789', 'SYNTHGOOGLE'],
  ])('redacts the token shape in %s', (input, secret) => {
    const out = safeDiagnostic(`value ${input} end`);
    expect(out).not.toContain(secret);
    expect(out.startsWith('value ') && out.endsWith(' end')).toBe(true);
  });
  it('does not mistake a longer word for one of these prefixes', () => {
    for (const text of ['task_live_run ok', 'esk_test_x', 'MySG.thing is fine', 'NYAIza tag', 'riya29.5 version']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8025 bypass probes: quoting, case and ordering', () => {
  it.each([
    ['PASSWORD=SYNTHBYP1', 'SYNTHBYP1'],
    ['PaSsWoRd: SYNTHBYP2', 'SYNTHBYP2'],
    ['"PASSWORD" : "SYNTHBYP3"', 'SYNTHBYP3'],
    ["'api_key'='SYNTHBYP4'", 'SYNTHBYP4'],
    ['AUTHORIZATION: token SYNTHBYP5', 'SYNTHBYP5'],
    ['--PASSWORD SYNTHBYP6', 'SYNTHBYP6'],
    ['  \t  token\t=\tSYNTHBYP7', 'SYNTHBYP7'],
    ['ghp_SYN\x1b[0mTHBYP8abc', 'THBYP8'],
    ['BEARER SYNTHBYP9', 'SYNTHBYP9'],
    ['x=1;password=SYNTHBYP10;y=2', 'SYNTHBYP10'],
    ['{"a":{"b":{"password":"SYNTHBYP11 z"}}}', 'SYNTHBYP11'],
  ])('redacts %s whatever the case, spacing or nesting', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
});

describe('#8025 the cost of a long line is linear in its length', () => {
  // The input is a tool's whole output (up to a 128 MB buffer) and the bound is applied after redaction, so a rule that rescans
  // a long run from every position costs the square of its length: 200k characters of `a-` took half a minute. Each shape below
  // was quadratic; the bound is generous (linear is a few milliseconds) so a slow host does not flake it. A synchronous regex cannot be
  // interrupted, so a regression fails these only after the call returns (a slow run, not a hang); that is the cost of a timing pin.
  const N = 200_000;
  const shapes: Array<[string, string]> = [
    ['name pairs with a hyphen', 'a-'.repeat(N / 2)],
    ['name pairs with an underscore', 'x_'.repeat(N / 2)],
    ['a run of hyphens', '-'.repeat(N)],
    ['a run of underscores', '_'.repeat(N)],
    ['pass- repeated', 'pass-'.repeat(N / 5)],
    ['scheme-like pairs with a plus', 'a+'.repeat(N / 2)],
    ['scheme-like pairs with a dot', 'a.'.repeat(N / 2)],
    ['scheme:// repeated and no at sign', 'x://'.repeat(N / 4)],
    ['flag-like words', '-p '.repeat(N / 3)],
    ['a secret word repeated with a hyphen', 'token-'.repeat(N / 6)],
    ['a flag of repeated secret words', `--${'token-'.repeat(N / 6)}`],
    ['a secret word repeated with no separator', 'password'.repeat(N / 8)],
    ['a secret word repeated with an underscore', 'secret_'.repeat(N / 7)],
    ['a secret name and colon repeated', 'token: '.repeat(N / 7)],
    ['a pass flag and its value repeated', '--pass x '.repeat(N / 9)],
    ['a private key header with no body repeated', '-----BEGIN A '.repeat(N / 13)],
    // #8057: the two shapes the #8048 reads measured (a flag followed by a run alternating `_` and `-`: 14 s at 200k; whitespace after a key marker: 4.9 s at 100k).
    ['a flag then a run alternating underscore and hyphen', `--${'_-'.repeat(N / 2)}`],
    ['a word, a flag, then a run alternating hyphen and underscore', `x -${'-_'.repeat(N / 2)}`],
    ['whitespace after -----BEGIN', `-----BEGIN${' '.repeat(N)}`],
    ['whitespace after -----END inside a key', `-----BEGIN PRIVATE KEY-----\n-----END${' '.repeat(N)}`],
    // #8057: the shapes of the rules it adds.
    ['-u repeated', '-u '.repeat(N / 3)],
    ['mysql with attached -p repeated', `mysql ${'-pX '.repeat(N / 4)}`],
    ['short flags between semicolons', 'a;-p x;'.repeat(N / 7)],
    ['short flags between newlines', 'git\n-p x '.repeat(N / 9)],
    ['user:pw@host words', 'a:b@c '.repeat(N / 6)],
    ['one word of colons ending in an at sign', `${'a:'.repeat(N / 2)}@h`],
    ['one word of at signs', 'a@'.repeat(N / 2)],
    ['Digest repeated', 'Digest a=1 '.repeat(N / 11)],
    ['response= repeated', 'response='.repeat(N / 9)],
    ['response= then hex digits', `response=${'a'.repeat(N)}`],
    ['token prefixes repeated', `${'hf_'.repeat(N / 6)} ${'SK'.repeat(N / 4)} ${'pypi-'.repeat(N / 10)}`],
    ['fullwidth letters', 'ｐ'.repeat(N)],
    ['a short secret name repeated', 'my_auth '.repeat(N / 8)],
    ['secret flags repeated', '--token '.repeat(N / 8)],
    ['a bare value with delimiters repeated', 'password=a,b&'.repeat(N / 13)],
  ];
  it.each(shapes)('%s', (_name, text) => {
    const started = Date.now();
    safeDiagnostic(text);
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it('still redacts a credential on a long line (the end of it, with the tail kept)', () => {
    const out = safeDiagnostic(`${'a-'.repeat(50_000)} password=SYNTHLONG1`, { tail: true });
    expect(out).not.toContain('SYNTHLONG1');
    expect(out).toContain('password=[REDACTED]');
  });
  it('still redacts the userinfo of a URL before a long run and keeps the host', () => {
    const out = safeDiagnostic(`https://u:SYNTHLONG2@host/x ${'a+'.repeat(20_000)}`);
    expect(out).not.toContain('SYNTHLONG2');
    expect(out).toContain('https://[REDACTED]@host/x');
  });
});

describe('#8025 the forms the security read found', () => {
  // Kills: FLAG_VALUE without its unterminated branch (a quote that never closes hid everything after the first space).
  it.each([
    ['--password "two SYNTHUQ1 words never closed', 'SYNTHUQ1'],
    ['curl -u "admin:SYNTHUQ2 never closed', 'SYNTHUQ2'],
    ["cmd --token 'SYNTHUQ3 and more", 'SYNTHUQ3'],
    ['mysql -p "SYNTHUQ4 and more', 'SYNTHUQ4'],
    ['curl --user "a b:SYNTHUQ5 and more', 'SYNTHUQ5'],
  ])('redacts a flag value whose quote never closes in %s', (input, secret) => {
    const out = safeDiagnostic(input);
    expect(out).not.toContain(secret);
    expect(out).not.toMatch(/more|never closed|words/);
  });
  it('still stops a closed quote at its closing quote', () => {
    expect(safeDiagnostic('--password "a b" --verbose')).toBe('--password [REDACTED] --verbose');
  });
  // Kills: the private key rule moved after the name and flag rules (the key then keeps its body past the first word).
  it.each([
    ['password=-----BEGIN PRIVATE KEY-----\nSYNTHKEY1 body\n-----END PRIVATE KEY----- tail', 'SYNTHKEY1'],
    ['--password -----BEGIN RSA PRIVATE KEY-----\nSYNTHKEY2 body\n-----END RSA PRIVATE KEY-----', 'SYNTHKEY2'],
    ['token: "-----BEGIN OPENSSH PRIVATE KEY-----\nSYNTHKEY3 body\n-----END OPENSSH PRIVATE KEY-----"', 'SYNTHKEY3'],
    ['-u -----BEGIN PGP PRIVATE KEY BLOCK-----\nSYNTHKEY4 body\n-----END PGP PRIVATE KEY BLOCK-----', 'SYNTHKEY4'],
    ['api_key=\'-----BEGIN PRIVATE KEY-----\nSYNTHKEY5 body', 'SYNTHKEY5'],
  ])('redacts a private key given as the value of a name or flag in %s', (input, secret) => {
    const out = safeDiagnostic(input);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('body');
  });
  // Kills: no --pass/--pwd flag rule; the whole-flag boundary removed.
  it.each([
    ['--pass SYNTHPF1', 'SYNTHPF1'],
    ['--db-pwd SYNTHPF2', 'SYNTHPF2'],
    ['--PASS "a SYNTHPF3 b"', 'SYNTHPF3'],
    ['--admin-db-pass SYNTHPF4 next', 'SYNTHPF4'],
  ])('redacts the value of the flag in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('does not mistake --bypass, --compass or --parents for a pass flag', () => {
    for (const text of ['--bypass dir', '--compass north', 'mkdir --parents x', '--pass-through value']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
  // The signed-URL list names x-amz-security-token no more: the `token` name rule covers it, in a query string or not.
  it('redacts an X-Amz-Security-Token value through the name rule', () => {
    expect(safeDiagnostic('https://s3.example.test/x?x-amz-security-token=SYNTHTOK1&a=1')).not.toContain('SYNTHTOK1');
    expect(safeDiagnostic('header x-amz-security-token: SYNTHTOK2')).not.toContain('SYNTHTOK2');
  });
});

describe('#8025 the forms the second reads found', () => {
  // Kills: a name test that needs whitespace (the `=` forms of --pass, --pwd and -pass were a regression of the lookbehind).
  it.each([
    ['--pass=SYNTHEQ1', 'SYNTHEQ1'],
    ['--pwd=SYNTHEQ2', 'SYNTHEQ2'],
    ['-pass=SYNTHEQ3', 'SYNTHEQ3'],
    ['--db-pass=SYNTHEQ4 next', 'SYNTHEQ4'],
    ['--db_pass SYNTHEQ5', 'SYNTHEQ5'],
    ['--db_pwd=SYNTHEQ6', 'SYNTHEQ6'],
    ['--db--pass SYNTHEQ7', 'SYNTHEQ7'],
    ['my--pass=SYNTHEQ8', 'SYNTHEQ8'],
    ['a__pwd=SYNTHEQ9', 'SYNTHEQ9'],
    ['x__y--pass: SYNTHEQ10', 'SYNTHEQ10'],
  ])('redacts the value of the pass flag in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: no `]` allowed after a name.
  it.each([
    ['env[password]=SYNTHBR1', 'SYNTHBR1'],
    ['x["api_key"]: SYNTHBR2', 'SYNTHBR2'],
    ["cfg['token'] = 'SYNTHBR3 b'", 'SYNTHBR3'],
  ])('redacts the value of a name closed by a bracket in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: a private key header that must sit on one line.
  it.each([
    ['-----BEGIN\nPRIVATE KEY-----\nSYNTHSPLIT1\n-----END PRIVATE KEY-----', 'SYNTHSPLIT1'],
    ['-----BEGIN PRIVATE\nKEY-----\nSYNTHSPLIT2\n-----END PRIVATE\nKEY-----', 'SYNTHSPLIT2'],
    ['-----BEGIN RSA\n PRIVATE KEY-----\nSYNTHSPLIT3', 'SYNTHSPLIT3'],
  ])('redacts a private key whose header is split by a newline in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: a footer that must sit on one line (an unmatched footer redacts to the end of the text, so only text AFTER the key shows it).
  it('stops a split private key at its split footer and keeps the text after it', () => {
    const out = safeDiagnostic('a -----BEGIN PRIVATE\nKEY-----\nSYNTHSPLIT4\n-----END PRIVATE\nKEY----- after');
    expect(out).toBe('a [REDACTED] after');
  });
  // Kills: a name that is not a secret's swallowing its value (a secret inside it must still be found).
  it.each([
    ['foo=bar password=SYNTHIN1', 'SYNTHIN1'],
    ['a=b=password=SYNTHIN2', 'SYNTHIN2'],
    ['{"x":"y","token":"SYNTHIN3"}', 'SYNTHIN3'],
    ['name: item token: SYNTHIN4', 'SYNTHIN4'],
  ])('finds a secret after a name that is not one in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('keeps what a non-secret name says', () => {
    expect(safeDiagnostic('user=bob host=db1 mode=fast')).toBe('user=bob host=db1 mode=fast');
    // #8057: `x_auth=ok` is no longer here: a name ending in `_auth` is redacted (`my_auth=X` was a leak; a secret kept is worse than a message lost).
    expect(safeDiagnostic('author=ann oauth=on')).toBe('author=ann oauth=on');
  });
});

// #8057: the gaps found at #8048's head and the follow-ups of its reads. Every input is synthetic. Where two rules conflict, the secret
// wins over the message (the header of scripts/merge-train-diagnostic.mjs): what a rule keeps is a short closed list, pinned below.
const parts = (...pieces: string[]) => pieces.join('');

describe('#8057 a secret that holds a delimiter loses its whole value', () => {
  // Kills: a bare value that stops at `,` `&` `<` `>` or `}`.
  it.each([
    ['password=SYNTH,COMMA1', 'password=[REDACTED]'],
    ['password=SYNTH&AMP1', 'password=[REDACTED]'],
    ['password=SYNTH}BRACE1', 'password=[REDACTED]'],
    ['password=SYNTH<LT1', 'password=[REDACTED]'],
    ['token: SYNTH>GT1 next', 'token: [REDACTED] next'],
    ['--password SYNTH,FLAGC1 next', '--password [REDACTED] next'],
    ['{token:SYNTH}BRACE2}', '{token:[REDACTED]'],
  ])('%s', (input, expected) => {
    expect(safeDiagnostic(input)).toBe(expected);
  });
  it('still stops at whitespace and at a closing quote', () => {
    expect(safeDiagnostic('password=a,b user=bob')).toBe('password=[REDACTED] user=bob');
    expect(safeDiagnostic('{"password":"a,b","user":"bob"}')).toContain('"user":"bob"');
  });
  // The trade, pinned: what follows the secret in the same word goes with it.
  it('takes the rest of the word with it', () => {
    expect(safeDiagnostic('https://h.test/p?password=SYNTH&AMP2&user=bob ok')).toBe('https://h.test/p?password=[REDACTED] ok');
  });
});

describe('#8057 -p attached to its value (the mysql family only)', () => {
  // Kills: no attached rule; the rule not reading a quoted value; a command list without mysqldump or mariadb.
  it.each([
    ['mysql -pSYNTHATT1 db', 'SYNTHATT1'],
    ["mysql -p'SYNTHATT2 x' db", 'SYNTHATT2'],
    ['mysqldump --opt -pSYNTHATT3 db', 'SYNTHATT3'],
    ['mariadb-dump -pSYNTHATT4 db', 'SYNTHATT4'],
    ['Command failed: mysqladmin -u root -pSYNTHATT5 status', 'SYNTHATT5'],
    ['mysql -p12345 db', '12345'],
  ])('redacts the value in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: an attached rule that does not look at the command; one that reads past a `;` or `&&`.
  it('leaves an attached -p of another command alone', () => {
    for (const text of ['gcc -pthread x.c', 'find . -print', 'cc -pipe -pedantic x.c', 'mysql db; gcc -pthread x.c', 'mysql db && gcc -pthread x.c']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
  it('keeps what else the line says', () => {
    expect(safeDiagnostic('mysql -pSYNTHATT6 db')).toBe('mysql -p[REDACTED] db');
  });
});

describe('#8057 the token shapes named in the issue', () => {
  // Built from parts, so no source line holds a whole token; each carries SYNTH.
  const shapes: Array<[string, string]> = [
    ['an AWS STS key id', parts('ASIA', 'SYNTH'.padEnd(16, '0'))],
    ['a Stripe restricted key', parts('rk_', 'live_', 'SYNTH0123456789')],
    ['a Stripe webhook secret', parts('whsec_', 'SYNTH0123456789ab')],
    ['a Slack app-level token', parts('xapp-', '1-SYNTHA01-123-abcdef0123')],
    ['a HuggingFace token', parts('hf_', 'SYNTH'.padEnd(34, '0'))],
    ['a PyPI token', parts('pypi-', 'SYNTH'.padEnd(48, '0'))],
    ['a DigitalOcean token', parts('dop_', 'v1_', 'SYNTH0123456789ab')],
    ['a Twilio key', parts('SK', 'ab12'.repeat(8))],
    ['a GitLab service account token', parts('glsa_', 'SYNTH_0123456789')],
    ['a Linear key', parts('lin_', 'api_', 'SYNTH0123456789ab')],
  ];
  // Kills: the shape missing from the token list.
  it.each(shapes)('redacts %s', (_name, token) => {
    expect(safeDiagnostic(`failed with ${token} in the header`)).toBe('failed with [REDACTED] in the header');
  });
  // Kills: a prefix matched without its length or its boundary.
  it('leaves words that start like one alone', () => {
    for (const text of ['hf_hub_download failed', 'pypi-mirror failed', 'SKIP_CI=1', 'ASIA-PACIFIC', 'whsec_ok', 'lin_api_v2', 'glsa_ok', 'dop_v1_x', 'xapp-ok', parts('SK', 'ab12'.repeat(8), 'ff')]) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8057 names without a listed secret word', () => {
  // Kills: no `auth`, `cred`, `dsn`, `sessionid` or whole-name `key` rule; one that needs `_auth` to start with an underscore.
  it.each([
    ['auth=SYNTHN1', 'SYNTHN1'],
    ['key=SYNTHN2', 'SYNTHN2'],
    ['cred=SYNTHN3', 'SYNTHN3'],
    ['creds: SYNTHN4', 'SYNTHN4'],
    ['sessionid=SYNTHN5', 'SYNTHN5'],
    ['session_id: SYNTHN6', 'SYNTHN6'],
    ['dsn=SYNTHN7', 'SYNTHN7'],
    ['SENTRY_DSN=SYNTHN8', 'SYNTHN8'],
    ['X-Auth: SYNTHN9', 'SYNTHN9'],
    ['my_auth=SYNTHN10', 'SYNTHN10'],
    ['{"key":"SYNTHN11"}', 'SYNTHN11'],
    ['--key SYNTHN12', 'SYNTHN12'],
  ])('redacts the value in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: a name test by prefix or by substring.
  it('leaves names that only contain them alone', () => {
    for (const text of ['author=ann', 'oauth=on', 'primary_key=id', 'keyboard=us', 'monkey=1', 'creditor=x', 'session=abc', 'dsnet=1']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8057 a Digest response', () => {
  // Kills: no Digest rule; one that stops at the first word; no response rule.
  it.each([
    ['Digest username="u", realm="r", response="SYNTHDIG1abc"', 'SYNTHDIG1abc'],
    ['Authorization Digest username="u", nonce="n", response="SYNTHDIG2"', 'SYNTHDIG2'],
    ['response=0123456789abcdef0123456789abcdef', '0123456789abcdef'],
    ['response: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"', '0123456789abcdef'],
  ])('redacts it in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('leaves a response that is not a digest alone', () => {
    for (const text of ['response=200', 'response: ok', 'Digest mismatch: sha256 differs', 'response=0123abc']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8057 userinfo without a scheme', () => {
  // Kills: no rule for a word with a colon before its at sign.
  it.each([
    ['user:SYNTHNOSCH1@db.example.test:5432', '[REDACTED]@db.example.test:5432'],
    ['connect to "user:SYNTHNOSCH2@db.example.test" failed', 'connect to "[REDACTED]@db.example.test" failed'],
    ['user:SYNTHNOSCH3@db.example.test/path?x=1', '[REDACTED]@db.example.test/path?x=1'],
  ])('%s', (input, expected) => {
    expect(safeDiagnostic(input)).toBe(expected);
  });
  // Kills: a rule that takes any word with an at sign, or does not look at what follows it.
  it('leaves an address, an scp path, an image digest and a path alone', () => {
    for (const text of ['a@b.com', 'git@github.com:org/repo.git', 'nginx:1.25@sha256:abcdef0123456789', 'registry.test:5000/img:1.2@sha256:abc', 'src/a:b@c.d', 'user@host:22']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8057 fullwidth and compatibility letters are read as the letters they stand for', () => {
  // Kills: no NFKC step.
  it.each([
    ['ｐａｓｓｗｏｒｄ＝SYNTHFW1', 'SYNTHFW1'],
    [parts('ｇｈｐ', '_SYNTHFW2abcdef'), 'SYNTHFW2'],
    ['Ａｕｔｈｏｒｉｚａｔｉｏｎ: Bearer SYNTHFW3', 'SYNTHFW3'],
  ])('redacts %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('keeps the text of a coloured line: a colour code is not a line break', () => {
    expect(safeDiagnostic('\u001b[31mmkdir -p x\u001b[0m failed')).toBe('mkdir -p x failed');
  });
  it('writes a compatibility form as its letters in what it keeps (the one change to a message)', () => {
    expect(safeDiagnostic('ﬁle not found')).toBe('file not found');
  });
});

describe('#8057 what a short flag or a name keeps, and what it still redacts', () => {
  // Kills: a -p or -u rule that does not look at the command.
  it.each([
    'mkdir -p build/out failed',
    'docker run -p 8080:80 img',
    'docker run --rm --name web -p 80:80 img',
    'docker container create -p 80:80 img',
    'podman run -p 8080:80 img',
    'nerdctl run -p 8080:80 img',
    'docker run -p 127.0.0.1:8080:80 img',
    'docker run -p 5000-5010:5000-5010 img',
    'docker run -p 53:53/udp img',
    'CI=1 git push -u origin main',
    'sudo -E mkdir -p x',
    'env -i git push -u origin main',
    'sudo -n git push -u origin main',
    'env mkdir -p x',
    // Inside single quotes a backslash is a plain character: this one ends at the second quote, so the flag after it is the command's own.
    "git add 'a\\' -p src",
    'git -c "x=it\'s" push -u origin main',
    'git -c core.pager="less -R" push -u origin main',
    'Command failed: git push -u origin main',
    'mkdir --parents -p build/out',
    'mkdir my-p -p build/out',
    'sort --unique -u names',
    'time mkdir -p x',
    'nohup mkdir -p x',
    'exec mkdir -p x',
    'command mkdir -p x',
    'nice mkdir -p x',
    'docker run -p 8080:80 -p 8443:443 img',
    '(git status) mkdir -p x',
    'mkdir -m 755 -p build/out failed',
    'cp -p a b',
    'install -p a b',
    'rsync -p a b',
    'ls -p dir',
    'git push -u origin main',
    'git add -p src',
    'sort -u names',
    'uniq -u names',
    'ls -u dir',
    '+ mkdir -p x/y',
    'sudo mkdir -p /opt/x',
    'Command failed: mkdir -p build/out',
    'mkdir -v -p build/out failed',
    '/usr/bin/mkdir -p build/out',
    '(mkdir -p build/out)',
  ])('keeps %s', (text) => {
    expect(safeDiagnostic(text)).toBe(text);
  });
  // Kills: a carve-out that reads past `;`, `|`, `&&` or a newline, one for the whole docker family, or one for a name that looks harmless.
  it.each([
    ['docker login -u user -p SYNTHKEEP1', 'SYNTHKEEP1'],
    ['sshpass -p SYNTHKEEP2 ssh h', 'SYNTHKEEP2'],
    ['docker login -p SYNTHKEEP3 -u u', 'SYNTHKEEP3'],
    ['git status; docker login -p SYNTHKEEP4', 'SYNTHKEEP4'],
    ['git log | sshpass -p SYNTHKEEP5 ssh h', 'SYNTHKEEP5'],
    ['git log\ndocker login -p SYNTHKEEP6', 'SYNTHKEEP6'],
    ['git log && mongo -u u -p SYNTHKEEP7', 'SYNTHKEEP7'],
    ['mkdir x; curl -u user:SYNTHKEEP8 https://h.test', 'SYNTHKEEP8'],
    ['cmd -p SYNTHKEEP9', 'SYNTHKEEP9'],
    // #8057 BLIND read: the command a flag belongs to is the one that runs it, not a word that merely stands in the same line.
    ['git clone "$(curl -u admin:SYNTHKEEP10 https://h.example.test/x)"', 'SYNTHKEEP10'],
    ['git clone `curl -u admin:SYNTHKEEP11 https://h.example.test/x`', 'SYNTHKEEP11'],
    ['docker run --rm img sshpass -p SYNTHKEEP12 ssh host', 'SYNTHKEEP12'],
    ['docker run --rm img curl -u admin:SYNTHKEEP13 https://h.example.test', 'SYNTHKEEP13'],
    ['docker run -u SYNTHKEEP14 -p 8080:80 img', 'SYNTHKEEP14'],
    ['git log && (sshpass -p SYNTHKEEP15 ssh host)', 'SYNTHKEEP15'],
    // The value's shape keeps nothing: a number or a flag-shaped word is a secret after any command that is not on the list.
    ['sshpass -p 12345678 ssh host', '12345678'],
    ['docker login -u user -p 12345678', '12345678'],
    ['sshpass -p -SYNTHKEEP16 ssh host', 'SYNTHKEEP16'],
    ['MySQL -pSYNTHKEEP31 db', 'SYNTHKEEP31'],
    ['gitsecrets -p SYNTHKEEP32', 'SYNTHKEEP32'],
    ['docker run -p 12345678 img', '12345678'],
    ['docker login -p 8080:80', '8080:80'],
    ['ssh -p SYNTHKEEP17 host', 'SYNTHKEEP17'],
    ['ssh -p 12345678 host', '12345678'],
    // The three readers' forms (#8057): a command is the first word of its own segment, a lone `&`, a backtick, `$(` and a carriage return start a new one, and a flag inside a quote is not an option.
    ['git status & docker login -p SYNTHKEEP18', 'SYNTHKEEP18'],
    ['git status\rdocker login -p SYNTHKEEP19', 'SYNTHKEEP19'],
    ["git -c core.sshCommand='sshpass -p SYNTHKEEP20 ssh' fetch", 'SYNTHKEEP20'],
    ["git -c alias.x='!curl -u u:SYNTHKEEP21 https://h.test' x", 'SYNTHKEEP21'],
    ['git -c core.sshCommand="sshpass -p SYNTHKEEP34 ssh" fetch', 'SYNTHKEEP34'],
    ['docker run img mongo -u u -p SYNTHKEEP22', 'SYNTHKEEP22'],
    // QA delta read: the first -p of a command is its own; a second belongs to what is nested in its arguments, and a closed group ends a command.
    ['mkdir -p x docker login -p SYNTHKEEP44', 'SYNTHKEEP44'],
    ['ls -p docker login -p SYNTHKEEP45', 'SYNTHKEEP45'],
    ['mkdir -p "a b" docker login -p SYNTHKEEP46', 'SYNTHKEEP46'],
    ['(git status) docker login -p SYNTHKEEP47', 'SYNTHKEEP47'],
    ['sort -u a docker login -u SYNTHKEEP48', 'SYNTHKEEP48'],
    // BLIND delta read: a value of a wrapper's option is not the command.
    ['sudo -g git curl -u admin:SYNTHKEEP35 https://h.test', 'SYNTHKEEP35'],
    ['sudo -h git sshpass -p SYNTHKEEP36 ssh h', 'SYNTHKEEP36'],
    ['sudo -C ls docker login -p SYNTHKEEP37', 'SYNTHKEEP37'],
    ['sudo -g mkdir sshpass -p SYNTHKEEP38 ssh h', 'SYNTHKEEP38'],
    ['nice -n 5 git push -p SYNTHKEEP39', 'SYNTHKEEP39'],
    // The text the control strip joins is not read as one command: a vertical tab, a form feed, a line separator.
    ['git status\vdocker login -p SYNTHKEEP40', 'SYNTHKEEP40'],
    ['git status\fdocker login -p SYNTHKEEP41', 'SYNTHKEEP41'],
    ['git status\u2028docker login -p SYNTHKEEP42', 'SYNTHKEEP42'],
    ['git status\u2029docker login -p SYNTHKEEP43', 'SYNTHKEEP43'],
    // SECURITY delta read: every separator and erase the strips remove joins two lines; a wrapper option's value is not the command; quotes are read as a shell reads them.
    ['git status\u001cdocker login -p SYNTHKEEP49', 'SYNTHKEEP49'],
    ['git status\u001ddocker login -p SYNTHKEEP50', 'SYNTHKEEP50'],
    ['git status\u001edocker login -p SYNTHKEEP51', 'SYNTHKEEP51'],
    ['git status\u001fdocker login -p SYNTHKEEP52', 'SYNTHKEEP52'],
    ['git status\u0085docker login -p SYNTHKEEP53', 'SYNTHKEEP53'],
    ['git status\u001b[2Kdocker login -p SYNTHKEEP54', 'SYNTHKEEP54'],
    ['git status\u001b[1Adocker login -p SYNTHKEEP55', 'SYNTHKEEP55'],
    ['sudo -u git sshpass -p SYNTHKEEP56 ssh h', 'SYNTHKEEP56'],
    ['exec -a git sshpass -p SYNTHKEEP57 ssh h', 'SYNTHKEEP57'],
    ['env -u git docker login -p SYNTHKEEP58', 'SYNTHKEEP58'],
    ['sudo -u mkdir sshpass -p SYNTHKEEP59 ssh h', 'SYNTHKEEP59'],
    ['git -c core.sshCommand="sshpass \\" -p SYNTHKEEP60 ssh" fetch', 'SYNTHKEEP60'],
    ["curl -d 'kind: git push' -u admin:SYNTHKEEP61 https://h.test", 'SYNTHKEEP61'],
    ['curl -d "kind: git push" -u admin:SYNTHKEEP62 https://h.test', 'SYNTHKEEP62'],
    ['docker login run -u u -p SYNTHKEEP23', 'SYNTHKEEP23'],
    ['docker login -u git -p SYNTHKEEP24', 'SYNTHKEEP24'],
    ['git diff $(sshpass -p SYNTHKEEP25 ssh h)', 'SYNTHKEEP25'],
    ['podman create img sshpass -p SYNTHKEEP26 ssh h', 'SYNTHKEEP26'],
    ['gitleaks -p SYNTHKEEP27', 'SYNTHKEEP27'],
    ['git status $(docker login -p SYNTHKEEP28)', 'SYNTHKEEP28'],
    ['npm run docker login -p SYNTHKEEP29', 'SYNTHKEEP29'],
    ['docker run img mysql -u u -p SYNTHKEEP30', 'SYNTHKEEP30'],
    ['curl -u 12345678 https://h.example.test', '12345678'],
  ])('still redacts %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // `pass: 12` (a count of one to three digits) and `pwd: /home/x/work` (a directory under a well-known root), for those exact names only.
  it.each(['pwd: /home/x/work', 'PWD=/home/runner/work/r', 'pass: 12', 'pass=3 fail=0', 'pass: 123'])('keeps %s', (text) => {
    expect(safeDiagnostic(text)).toBe(text);
  });
  // Kills: the count or the directory kept for any name, or without its bound.
  it.each([
    ['pass: 1234', 'pass: [REDACTED]'],
    ['pass: 123456', 'pass: [REDACTED]'],
    ['password: 12', 'password: [REDACTED]'],
    ['db_pass=12', 'db_pass=[REDACTED]'],
    ['--pass 12', '--pass [REDACTED]'],
    ['pwd=/AbCdEf', 'pwd=[REDACTED]'],
    ['pwd: /home/x and more', 'pwd: /home/x and more'],
    ['mysql_pwd=/home/x', 'mysql_pwd=[REDACTED]'],
    ['pwd: /home/x/work+SYNTHKEEP10', 'pwd: [REDACTED]'],
  ])('%s', (input, expected) => {
    expect(safeDiagnostic(input)).toBe(expected);
  });
});

describe('#8057 a secret flag followed by a flag, and the pins the #8048 reads asked for', () => {
  // Kills: a flag that takes the next flag as its value, so the secret after it stays.
  it('reads the next flag on its own', () => {
    expect(safeDiagnostic('x --token --password SYNTHFF1')).toBe('x --token --password [REDACTED]');
    expect(safeDiagnostic('x --api-key --db_pass SYNTHFF2 y')).toBe('x --api-key --db_pass [REDACTED] y');
    expect(safeDiagnostic('x --password -123')).toBe('x --password [REDACTED]');
    // A single-dash flag next is a flag too.
    expect(safeDiagnostic('x --api-key -password SYNTHFF3 y')).toBe('x --api-key -password [REDACTED] y');
  });
  // Kills: a flag rule that needs two hyphens.
  it('redacts the value of a single-dash secret flag', () => {
    expect(safeDiagnostic('-password SYNTHSD1')).toBe('-password [REDACTED]');
    expect(safeDiagnostic('x -token SYNTHSD2 y')).toBe('x -token [REDACTED] y');
  });
  // Kills: a pass that scans a redacted value again and finds a name inside it.
  it('does not read inside a value it redacted', () => {
    expect(safeDiagnostic('--password "a --db_pass b" next')).toBe('--password [REDACTED] next');
    expect(safeDiagnostic('password="x token=y" next')).toBe('password=[REDACTED] next');
  });
  // Kills: a name with no value taking the next word, or the text after it.
  it('leaves a secret name with no value as it is', () => {
    expect(safeDiagnostic('password=')).toBe('password=');
    expect(safeDiagnostic('error: token:')).toBe('error: token:');
    expect(safeDiagnostic('x password= ')).toBe('x password=');
  });
  // Kills: the footer, the `[A-Z]` words of the header, and the BLOCK suffix each missing from the key pattern.
  it.each([
    ['-----BEGIN ENCRYPTED PRIVATE KEY-----\nSYNTHKP1\n-----END ENCRYPTED PRIVATE KEY----- after', '[REDACTED] after'],
    ['-----BEGIN PGP PRIVATE KEY BLOCK-----\nSYNTHKP2\n-----END PGP PRIVATE KEY BLOCK----- after', '[REDACTED] after'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nSYNTHKP3\n-----END OPENSSH PRIVATE KEY----- after', '[REDACTED] after'],
    ['-----BEGIN PRIVATE KEY-----\nSYNTHKP4\n-----END\nPRIVATE KEY-----\ntail', '[REDACTED]\ntail'],
    ['-----BEGIN RSA EC DSA PRIVATE KEY-----\nSYNTHKP5\n-----END RSA EC DSA PRIVATE KEY----- after', '[REDACTED] after'],
    ['-----BEGIN PRIVATE KEY-----\nSYNTHKP6\n-----END   \n  PRIVATE  \n KEY-----   after', '[REDACTED]   after'],
  ])('redacts the key in %s', (input, expected) => {
    expect(safeDiagnostic(input)).toBe(expected);
  });
  it('leaves a certificate alone', () => {
    const text = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----';
    expect(safeDiagnostic(text)).toBe(text);
  });
});

// #8173: the follow-ups of #8162's reads. Every input is synthetic. The items left out are named in the header of
// scripts/merge-train-diagnostic.mjs.
describe('#8173 userinfo before a later scheme in one word (item 1)', () => {
  // Kills: the part before the first scheme never read for userinfo.
  it.each([
    ['u:SYNTHLS1@db.example.test:5432?next=https://x.test', '[REDACTED]@db.example.test:5432?next=https://x.test'],
    ['u:SYNTHLS2@h.test?next=https://a:SYNTHLS3@x.test', '[REDACTED]@h.test?next=https://[REDACTED]@x.test'],
  ])('%s', (input, expected) => {
    expect(safeDiagnostic(input)).toBe(expected);
  });
  it('keeps an address before a scheme', () => {
    for (const text of ['a@b.test?next=https://x.test', 'git@github.test:org/repo?u=https://x.test']) expect(safeDiagnostic(text), text).toBe(text);
  });
});

describe('#8173 the secret flags of other clients (item 2)', () => {
  // Kills: no rule for the client's flag; a value read as one word only.
  it.each([
    ['psql -h db -W SYNTHCL1', 'SYNTHCL1'],
    ['pg_dump -W "SYNTHCL2 b"', 'SYNTHCL2'],
    ['redis-cli -h h -a SYNTHCL3 ping', 'SYNTHCL3'],
    ['docker exec db /usr/bin/redis-cli -a -SYNTHCL4', 'SYNTHCL4'],
    ['mycli -pSYNTHCL5 db', 'SYNTHCL5'],
    ['htpasswd -b .htpasswd bob SYNTHCL6', 'SYNTHCL6'],
    ['htpasswd -cbB .htpasswd bob "x y SYNTHCL7"', 'SYNTHCL7'],
    ['Command failed: htpasswd -nb bob SYNTHCL8;tail', 'SYNTHCL8'],
    ['docker login -u u --password-stdin <<< SYNTHCL9', 'SYNTHCL9'],
    ['docker login --password-stdin <<<"two SYNTHCL10"', 'SYNTHCL10'],
    ['docker login -u u --password-stdin reg.test <<<SYNTHCL11', 'SYNTHCL11'],
    ["docker login <<< $'a SYNTHCL12' --password-stdin", 'SYNTHCL12'],
  ])('redacts the secret in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: a flag rule that does not look for its client; psql's `-W` taking the next flag.
  it('leaves the same flags of other commands alone', () => {
    for (const text of ['ls -a dir', 'git commit -a -m x', 'psql -W -h db', 'gcc -W all x.c', 'htpasswd -D .htpasswd bob', 'cat <<< hello', 'htpasswd-like -b a b c']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8173 the _key names of signing and login keys (item 3)', () => {
  // Kills: any one of the five prefixes missing.
  it.each([
    ['ssh_key=SYNTHKY1', 'SYNTHKY1'],
    ['deploy_key: SYNTHKY2', 'SYNTHKY2'],
    ['SIGNING_KEY=SYNTHKY3', 'SYNTHKY3'],
    ['encryption-key=SYNTHKY4', 'SYNTHKY4'],
    ['masterKey: SYNTHKY5', 'SYNTHKY5'],
    ['--ssh-key SYNTHKY6', 'SYNTHKY6'],
  ])('redacts the value in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: the OpenSSH tool names read as key names.
  it('leaves the OpenSSH tools and the database keys alone', () => {
    for (const text of ['ssh-keygen: command not found', 'ssh-keyscan: connect refused', 'primary_key=id', 'sort_key: name', 'my-key: x']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8173 a letters-only Basic credential (item 4)', () => {
  // Kills: no decoded-pair rule.
  it.each(['user:pass', 'synth:pw', 'a:b'])('redacts Basic base64(%s)', (pair) => {
    const encoded = Buffer.from(pair).toString('base64').replace(/=+$/, '');
    expect(safeDiagnostic(`sent Basic ${encoded} to the host`)).toBe('sent Basic [REDACTED] to the host');
  });
  // Kills: a rule that stops before the padding a real header keeps.
  it.each(['u:pw', 'u:p!', 'user:pass!', 'a:bc'])('redacts the padded Basic base64(%s)', (pair) => {
    const encoded = Buffer.from(pair).toString('base64');
    expect(safeDiagnostic(`sent Basic ${encoded} to the host`)).toBe('sent Basic [REDACTED] to the host');
  });
  // Kills: any word after `Basic` redacted.
  it('keeps prose', () => {
    for (const text of ['Basic installation failed', 'Basic auth is not set', 'Basic authentication failed', 'Basic configuration', 'Basic usage']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8173 the input is bounded before it is normalised (item 6)', () => {
  // Kills: no guard; a guard that prints a cut of the input.
  it('prints nothing of an input over the bound', () => {
    const out = safeDiagnostic(`password=SYNTHBIG1 ${'x'.repeat(INPUT_LIMIT)}`);
    expect(out).toBe(`[not printed: the input is over ${INPUT_LIMIT} characters]`);
    expect(safeDiagnostic(`${'x'.repeat(INPUT_LIMIT)} password=SYNTHBIG2`, { tail: true })).toBe(out);
  });
  // Kills: an off-by-one that refuses the bound itself.
  it('still reads an input at the bound', () => {
    expect(safeDiagnostic(`${'x '.repeat(INPUT_LIMIT / 2 - 5)}the end   `, { tail: true })).toContain('the end');
  });
});

describe('#8173 a short flag of a command nested in another (items 8, 9, 12, 13, 15)', () => {
  // Kills: an exception applied although the text before the flag names a command that takes a password; a lead-in that hides it.
  it.each([
    ['ssh host sshpass -p 12345 x', '12345'],
    ['git x sshpass -p SYNTHNE1', 'SYNTHNE1'],
    ['git x curl -u a:SYNTHNE2 https://h.test', 'SYNTHNE2'],
    ['git x mongosh -u u -p SYNTHNE3', 'SYNTHNE3'],
    ['ssh h docker login -p 12345', '12345'],
    ['docker login: git -u u -p SYNTHNE4', 'SYNTHNE4'],
    ['command -v git docker login -p SYNTHNE5', 'SYNTHNE5'],
    ['command -v git -p SYNTHNE6', 'SYNTHNE6'],
    ['docker run -p 80:80 img sshpass -p 12:34 ssh h', '12:34'],
    ['ls -p -p SYNTHNE7', 'SYNTHNE7'],
    ['mkdir -p -p SYNTHNE8', 'SYNTHNE8'],
    ['sort -u -u SYNTHNE9', 'SYNTHNE9'],
  ])('redacts it in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: an exception kept when the 240-character window is cut, so an open quote before it reads as closed.
  it('keeps nothing when the text before the flag was cut', () => {
    expect(safeDiagnostic(`x -c a="${'git '.repeat(100)}-p SYNTHCUT1" y`)).not.toContain('SYNTHCUT1');
  });
});

describe('#8173 whatever the strips remove joins two lines (item 11)', () => {
  // Kills: any of these missing from what counts as a line join.
  it.each([
    ['ESC E', '\u001bE'],
    ['ESC D', '\u001bD'],
    ['ESC M', '\u001bM'],
    ['ESC 8', '\u001b8'],
    ['CSI d', '\u001b[4d'],
    ['CSI L', '\u001b[L'],
    ['CSI P', '\u001b[P'],
    ['CSI X', '\u001b[X'],
    ['backspace', '\b'],
    ['C1 IND', '\u0084'],
    ['C1 RI', '\u008d'],
    ['an OSC', '\u001b]0;t\u0007'],
    ['a BEL', '\u0007'],
    ['a NUL', '\u0000'],
  ])('%s', (_name, move) => {
    expect(safeDiagnostic(`git status${move}plink -p SYNTHLJ1`)).not.toContain('SYNTHLJ1');
  });
  // Kills: a colour code or an invisible format character counted as a join.
  it.each(['\u001b[m', '\u001b[1;32m', '\u001b[38:5:1m', '\u200b'])('keeps the exception after %j', (mark) => {
    expect(safeDiagnostic(`${mark}mkdir -p x`)).toBe('mkdir -p x');
  });
});

// Item 14: the guards #8162 added without a pin. These pass on main; each kills a mutant.
describe('#8173 the wrapper options and the quote-aware lead-in (item 14)', () => {
  // Kills: an option missing from the wrapper list.
  it.each(['-H', '-S', '-b', '-k', '-P', '-v'])('keeps mkdir -p after sudo %s', (option) => {
    expect(safeDiagnostic(`sudo ${option} mkdir -p x`)).toBe(`sudo ${option} mkdir -p x`);
  });
  // Kills: a lead-in taken from inside a quote.
  it('does not take a lead-in inside a quote', () => {
    expect(safeDiagnostic("git commit -m 'note: x' -p src")).toBe("git commit -m 'note: x' -p src");
  });
});
