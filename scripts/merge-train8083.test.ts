/**
 * amalit-server#8083: the P3 follow-ups from the #8021 seats on the merge train's execution boundary (#5976 item 4).
 * Items 1-3 are from the SECURITY seat and 4-6 from the BLIND seat at 10108db0; items 7-9 from the first BLIND delta at
 * aaa580d2. Item 3 is a note in scripts/merge-train.md and item 4 a moved docblock, so neither has a pin. Synthetic
 * sentinels only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { readBatchFile, testDatabaseUrl, runBuiltSuite, establishBoundary, testCommand, execSuiteCommand, PROBE } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';

const SENTINEL = 'SENTINEL-8083';
const REAL_HOME = homedir();
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mt8083-')));
  vi.stubEnv('COREPACK_HOME', process.env.COREPACK_HOME || join(REAL_HOME, '.cache', 'node', 'corepack'));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

/** A stand-in bwrap that drops its own arguments and runs the command here, HOME set to the sandbox's; stdin is passed on. */
const fakeBwrap = (name: string) => {
  const fake = join(root, name);
  writeFileSync(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do [ "$1" = --chdir ] && cd "$2" && unset OLDPWD; shift; done; shift; HOME=/home/sandbox exec "$@"\n');
  chmodSync(fake, 0o755);
  return fake;
};
/** A real linked worktree, as the train builds it. */
const linkedWorktree = (files: Record<string, string> = {}) => {
  const repo = join(root, 'repo'), worktree = join(root, 'wt');
  mkdirSync(repo);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  for (const args of [['-C', repo, 'init', '-q'], ['-C', repo, 'add', '.'], ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'],
    ['-C', repo, 'worktree', 'add', '-q', '--detach', worktree]]) {
    expect(spawnSync('git', args, { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).status).toBe(0);
  }
  const runDir = join(root, 'run');
  mkdirSync(runDir);
  return { repo, worktree, runDir };
};

describe('#8083 items 1 and 6: readBatchFile reads at most its cap, counted in the bytes it reads', () => {
  it('item 1: the cap is a parameter; a file over it is refused, one at it is read', () => {
    const file = join(root, 'report.json');
    writeFileSync(file, '0123456789abcdefghij'); // 20 bytes
    expect(readBatchFile(file, 10)).toBeUndefined();
    expect(readBatchFile(file, 20)).toBe('0123456789abcdefghij');
    expect(readBatchFile(file)).toBe('0123456789abcdefghij');
  });

  it('a cap that is not a non-negative integer is a caller error, thrown, not a quiet refusal', () => {
    for (const cap of [-1, 1.5, Number.NaN]) expect(() => readBatchFile(join(root, 'x'), cap)).toThrow(TypeError);
  });

  it('item 6: the read is bounded by what it reads, not by the size fstat reported (a file that grows, or reports 0)', (ctx) => {
    // A procfs file is a regular file whose fstat size is 0, whatever it holds: the same shape as a file the batch grows
    // between the fstat and the read. Read up to fstat's size, it is empty; read in chunks to the end, it is whole.
    const status = '/proc/self/status';
    if (!existsSync(status)) ctx.skip();
    expect(readBatchFile(status)).toMatch(/^Name:/);
    expect(readBatchFile(status, 10)).toBeUndefined();
  });
});

describe('#8083 item 2: testDatabaseUrl refuses every libpq way to name another host or a secret', () => {
  it.each([
    ['hostaddr', 'postgresql://t@localhost/x?hostaddr=10.0.0.8'],
    ['service', `postgresql://t@localhost/x?service=${SENTINEL}`],
    ['servicefile', `postgresql://t@localhost/x?servicefile=/etc/${SENTINEL}`],
  ])('%s is refused beside host', (_k, url) => {
    const r = testDatabaseUrl({ TEST_DATABASE_URL: url });
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/other than this one/) });
    expect(r.reason).not.toContain(SENTINEL);
  });

  // #8127 item 3 (the train owner's nod, on the issue): libpq parameters that name a file or pass server settings are refused too.
  it.each(['sslcert', 'sslrootcert', 'sslcrl', 'options'])('%s is refused (#8127 item 3)', (k) => {
    const r = testDatabaseUrl({ TEST_DATABASE_URL: `postgresql://t@localhost/x?${k}=${SENTINEL}` });
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/names a file or passes server settings/) });
    expect(r.reason).not.toContain(SENTINEL);
  });

  it.each(['password', 'sslpassword', 'passfile', 'sslkey'])('%s is refused as a secret', (k) => {
    const r = testDatabaseUrl({ TEST_DATABASE_URL: `postgresql://t@localhost/x?${k}=${SENTINEL}` });
    expect(r).toEqual({ ok: false, reason: expect.stringMatching(/carries a password or a key/) });
    expect(r.reason).not.toContain(SENTINEL);
  });
});

describe('#8083 item 5: the runner never falls back to the environment for the batch\'s database URL', () => {
  it('runBuiltSuite with a boundary but no checked database URL runs nothing', async () => {
    vi.stubEnv('TEST_DATABASE_URL', 'postgresql://t@localhost:5432/from-env');
    const run = vi.fn(async () => ({ code: 0, report: '', unhandledReport: '' }));
    const result = await runBuiltSuite({ worktree: root, merged: [] }, ['x.test.ts'], { run, tmpdir: root, reportPath: join(root, 'vitest.json'), workers: 1, isolate: (c: string, a: string[]) => [c, a] });
    expect(result).toEqual({ status: 'ERROR', failures: [], reason: expect.stringMatching(/no checked test database URL/) });
    expect(run).not.toHaveBeenCalled();
  });

  /** testCommand on a historical build receipt in a real worktree; the boundary and the command runner are stand-ins. */
  const runTest = async (fence: Record<string, unknown>) => {
    const { worktree, runDir } = linkedWorktree();
    const gitDir = spawnSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
    const head = spawnSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ repo: 'amalitlab/amalit-server', base: head, head, worktree, historical: true, diagnostic: false, merged: [{ number: 1, head }], dropped: [] }));
    const seen: string[] = [];
    const commandRunner = vi.fn((_c: string, _a: string[], o: { env: Record<string, string> }) => { seen.push(o.env.DATABASE_URL); return { code: 1, stdout: '', stderr: '' }; });
    const err = vi.fn();
    const trainStub = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: train.spawnRunner, checkTmpdir: vi.fn(), list: vi.fn(), build: vi.fn() };
    const code = await testCommand({ worktree, tmpdir: runDir, train: trainStub, commandRunner, out: vi.fn(), err, boundary: () => fence });
    return { code, seen, commandRunner, err, state: JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8')) };
  };

  it('test hands the batch the URL its boundary checked, not TEST_DATABASE_URL', async () => {
    vi.stubEnv('TEST_DATABASE_URL', `postgresql://t:${SENTINEL}@localhost:5432/from-env`);
    const { seen } = await runTest({ ok: true, isolate: (c: string, a: string[]) => [c, a], databaseUrl: 'postgresql://t@localhost:5432/checked' });
    expect(seen).toEqual(['postgresql://t@localhost:5432/checked']);
  });

  it('a boundary that names no database URL runs none of the batch\'s commands', async () => {
    vi.stubEnv('TEST_DATABASE_URL', 'postgresql://t@localhost:5432/from-env');
    const { code, commandRunner, state } = await runTest({ ok: true, isolate: (c: string, a: string[]) => [c, a] });
    expect(code).toBe(1);
    expect(commandRunner).not.toHaveBeenCalled();
    expect(state).toMatchObject({ suite: 'ERROR', reason: expect.stringMatching(/no checked test database URL/) });
  });
});

describe('#8083 item 7: the probe takes its lists on stdin, not argv', () => {
  it('a HOME with more entries than one argument can carry is still probed, and the reason says what it saw', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'home');
    mkdirSync(home);
    // One argv string is capped at 128 KiB on Linux (MAX_ARG_STRLEN): 1000 entries of 150 characters exceed it.
    for (let i = 0; i < 1000; i++) writeFileSync(join(home, `${String(i).padStart(4, '0')}-${'e'.repeat(145)}`), '');
    const fence = establishBoundary({ worktree, runDir, home, bwrap: fakeBwrap('argv-bwrap') });
    expect(fence.ok).toBe(false);
    // The stand-in does not hide HOME, so the probe sees every entry: the list reached it.
    expect(fence.reason).toMatch(/reach 1000 entries of the operator's home directory/);
  });
});

describe('#8083 item 8: HOME and the bound paths are compared as real paths', () => {
  it('the probe looks for each HOME entry under the real HOME and under the name HOME was given by (#8115 review comment 7977668402, finding 1)', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(home);
    writeFileSync(join(home, 'secret'), SENTINEL);
    const linkHome = join(root, 'home-link');
    symlinkSync(home, linkHome);
    let input: { paths: string[][] } | undefined;
    const run = vi.fn((command: string, args: string[], opts: { input?: string }) => {
      if (command === 'git') return { status: 0, stdout: `${join(root, 'repo', '.git')}\n` };
      input = JSON.parse(opts.input ?? 'null');
      return { status: 0, stdout: JSON.stringify({ visible: 0, env: [], helper: false, gitUnread: false, home: '/home/sandbox' }) };
    });
    establishBoundary({ worktree, runDir, home: linkHome, bwrap: '/bin/true', run });
    expect(input?.paths.map((forms) => [...forms].sort())).toContainEqual([join(home, 'secret'), join(linkHome, 'secret')].sort());
  });

  it('a HOME named through a link whose direct entry is itself a link: a bind of that entry is refused (#8115 review comment 7977668402, security finding 1)', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(home);
    mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(home, '.cfg'));
    const linkHome = join(root, 'home-link');
    symlinkSync(home, linkHome);
    const fence = establishBoundary({ worktree, runDir, home: linkHome, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: join(linkHome, '.cfg') } });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path is the operator's home directory or a direct entry of it/) });
  });

  it('a bound path that contains HOME is refused (#8115 review comment 7977668402, security finding 2)', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'outer', 'operator-home');
    mkdirSync(home, { recursive: true });
    // The setup the seat ran: the bound path is a link to HOME's parent, so only its real path shows that it contains HOME.
    const link = join(root, 'outer-link');
    symlinkSync(join(root, 'outer'), link);
    const fence = establishBoundary({ worktree, runDir, home, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: link } });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path is the operator's home directory or a direct entry of it, or contains it/) });
  });

  it('a HOME entry a bind passes through by its written path is not probed as hidden, even when it is a link (#8115 review comment 7977668402, security finding 3)', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(home);
    mkdirSync(join(root, 'cache-real', 'node', 'corepack'), { recursive: true });
    symlinkSync(join(root, 'cache-real'), join(home, '.cache'));
    writeFileSync(join(home, 'secret'), SENTINEL);
    let input: { paths: string[][] } | undefined;
    const run = vi.fn((command: string, _args: string[], opts: { input?: string }) => {
      if (command === 'git') return { status: 0, stdout: `${join(root, 'repo', '.git')}\n` };
      input = JSON.parse(opts.input ?? 'null');
      return { status: 0, stdout: JSON.stringify({ visible: 0, env: [], helper: false, gitUnread: false, home: '/home/sandbox' }) };
    });
    // A passwordless URL of its own: CI's TEST_DATABASE_URL carries a password, which the boundary refuses after the probe.
    // #8028's role check is answered as passed: this pin is about the probe's paths, not the database role.
    const fence = establishBoundary({ worktree, runDir, home, bwrap: '/bin/true', run, roleReach: () => ({ ok: true }), loopbackLogins: () => ({ ok: true }),
      from: { ...process.env, COREPACK_HOME: join(home, '.cache', 'node', 'corepack'), TEST_DATABASE_URL: 'postgresql://t@localhost:5432/x' } });
    expect(fence.ok, fence.reason).toBe(true);
    expect(input?.paths.flat()).not.toContain(join(home, '.cache'));
    expect(input?.paths.flat()).toContain(join(home, 'secret'));
  });

  it('a path beside HOME whose name starts with two dots is not taken for a path outside it', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(join(home, '..cache'), { recursive: true });
    const fence = establishBoundary({ worktree, runDir, home, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: join(home, '..cache') } });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path is the operator's home directory or a direct entry of it/) });
  });

  it('a HOME named through a symbolic link still refuses a bind of a direct entry of it', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(join(home, '.config'), { recursive: true });
    const linkHome = join(root, 'home-link');
    symlinkSync(home, linkHome);
    const fence = establishBoundary({ worktree, runDir, home: linkHome, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: join(home, '.config') } });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path is the operator's home directory or a direct entry of it/) });
  });

  it('a bound path that is a symbolic link into HOME is judged by where it leads', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(join(home, '.config'), { recursive: true });
    const link = join(root, 'corepack-link');
    symlinkSync(join(home, '.config'), link);
    const fence = establishBoundary({ worktree, runDir, home, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: link } });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path is the operator's home directory or a direct entry of it/) });
  });
});

describe('#8083 item 9: test, its boundary and the suite composed, through the real sandbox', () => {
  // A stand-in for each tool the batch runs; pnpm itself is the real one, inside the sandbox. Each records that it ran,
  // in the run directory (the sandbox's /tmp), never in the worktree, whose clean tree `test` checks after the run.
  const standIn = (tool: string, body = '') => `#!/bin/sh\necho "${tool} $*" >> /tmp/ran.txt\n${body}\n`;
  const vitest = standIn('vitest', `out=""; prev=""
for a in "$@"; do [ "$prev" = "--outputFile" ] && out="$a"; prev="$a"; done
echo '{"numTotalTests":1,"numFailedTests":0,"numFailedTestSuites":0,"testResults":[{"name":"'"$PWD"'/x.test.ts","status":"passed","assertionResults":[{"status":"passed","fullName":"x"}]}]}' > "$out"
echo '{"version":1,"unhandledErrors":0}' > "$AMALIT_TRAIN_UNHANDLED_FILE"`);

  it('a batch whose install, generate, typecheck and suite pass gives a PASS result for its head', async (ctx) => {
    const { worktree, runDir } = linkedWorktree({
      'package.json': '{"name":"batch-8083","private":true}\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
      '.gitignore': 'node_modules\n',
    });
    // #8028's role check is answered as passed here and in `test` below: this pin is about the sandboxed commands, not the
    // database role, and the batch opens no database.
    const roleReach = () => ({ ok: true });
    const fence = establishBoundary({ worktree, runDir, roleReach, loopbackLogins: roleReach });
    const slot = spawnSync('sh', ['-c', 'command -v tsc-slot']).status === 0;
    if (!fence.ok || !slot) {
      // As in merge-train5976-boundary.test.ts: a host without the boundary (or the typecheck slot) skips visibly; a train
      // host sets AMALIT_REQUIRE_BOUNDARY=1 so that it fails there instead.
      expect(process.env.AMALIT_REQUIRE_BOUNDARY, fence.reason ?? 'tsc-slot is not on PATH').not.toBe('1');
      ctx.skip();
    }
    const bin = join(worktree, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    for (const [tool, text] of [['prisma', standIn('prisma')], ['tsc', standIn('tsc')], ['vitest', vitest]]) {
      writeFileSync(join(bin, tool), text);
      chmodSync(join(bin, tool), 0o755);
    }
    const gitDir = spawnSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
    const head = spawnSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ repo: 'amalitlab/amalit-server', base: head, head, worktree, historical: true, diagnostic: false, merged: [{ number: 1, head }], dropped: [] }));
    // The run directory test makes lives under tmpdir; record what ran there before it is removed.
    const ran: string[] = [];
    const urls: string[] = []; // #8127 item 2: the DATABASE_URL each command of the batch was handed
    const commandRunner = (command: string, args: string[], opts: Record<string, unknown>) => {
      urls.push((opts.env as Record<string, string>).DATABASE_URL);
      const r = execSuiteCommand(command, args, opts);
      const log = join(String((opts.env as Record<string, string>).TMPDIR), 'ran.txt');
      if (existsSync(log)) ran.splice(0, ran.length, ...readFileSync(log, 'utf8').trim().split('\n'));
      return r;
    };
    const out = vi.fn(), err = vi.fn();
    const trainStub = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: train.spawnRunner, checkTmpdir: vi.fn(), list: vi.fn(), build: vi.fn() };
    const boundary = (o: Record<string, unknown>) => establishBoundary({ ...o, roleReach, loopbackLogins: roleReach });
    const code = await testCommand({ worktree, tmpdir: runDir, train: trainStub, workers: 1, commandRunner, out, err, boundary });
    const state = JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8'));
    expect({ code, suite: state.suite, reason: state.reason, err: err.mock.calls }).toEqual({ code: 0, suite: 'PASS', reason: null, err: [] });
    expect(state).toMatchObject({ batchHead: head, failures: [], flaky: [] });
    expect(ran).toEqual(['prisma generate', 'tsc --noEmit', expect.stringMatching(/^vitest run --reporter=json /)]);
    // #8127 item 2: install, generate, typecheck and the suite, in this one full run, all got the URL the boundary checked.
    expect(urls.length).toBeGreaterThanOrEqual(4);
    expect(new Set(urls)).toEqual(new Set([fence.databaseUrl]));
  }, 600_000);
});

describe('#8127: the boundary pins the #8115 seats left open', () => {
  it('item 1: a HOME of over 128 KiB of entry names passes through the real sandbox that hides it', (ctx) => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'big-home');
    mkdirSync(home);
    for (let i = 0; i < 1000; i++) writeFileSync(join(home, `${String(i).padStart(4, '0')}-${'e'.repeat(145)}`), '');
    const boundaryAt = (h: string) => establishBoundary({ worktree, runDir, home: h, roleReach: () => ({ ok: true }), loopbackLogins: () => ({ ok: true }) });
    // #8280 item 1: `probe did not run` is the very failure this pins (the probe could not start with the long list), so a host is judged
    // by a control first: the same boundary with a small HOME. Only when the control fails too does the host lack the sandbox and the test skip.
    const small = join(root, 'small-home');
    mkdirSync(small);
    writeFileSync(join(small, 'entry'), '');
    const control = boundaryAt(small);
    // Any other refusal of the control is a setup regression and fails here, as it did before the control.
    if (!control.ok && !/probe did not run|bubblewrap is not installed|worktree is under \/tmp/.test(control.reason)) throw new Error(control.reason);
    if (!control.ok) {
      // As in the item 9 test below: a host without the sandbox skips visibly; a train host sets AMALIT_REQUIRE_BOUNDARY=1.
      expect(process.env.AMALIT_REQUIRE_BOUNDARY, control.reason).not.toBe('1');
      ctx.skip();
    }
    const fence = boundaryAt(home);
    // With the list too long for one argument the probe would not start (E2BIG) and the boundary would refuse: ok is the proof.
    expect(fence.ok, fence.ok ? '' : `the control passed but the big HOME did not: ${fence.reason}`).toBe(true);
  });

  it('item 5: the probe counts an entry visible when either spelling of it is, through the probe itself', () => {
    const present = join(root, 'present');
    writeFileSync(present, '');
    const out = spawnSync(process.execPath, ['-e', PROBE], { input: JSON.stringify({ paths: [[join(root, 'missing'), present], [join(root, 'absent-1'), join(root, 'absent-2')]], allowed: [] }), encoding: 'utf8' });
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout).visible).toBe(1);
  });

  it('item 7: HOME named through a link, a bind under the REAL home passes through; neither spelling of that entry is probed as hidden (#8115 review comment 7977668402, local finding 2)', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(join(home, '.cache', 'node', 'corepack'), { recursive: true });
    writeFileSync(join(home, 'secret'), SENTINEL);
    const linkHome = join(root, 'home-link');
    symlinkSync(home, linkHome);
    let input: { paths: string[][] } | undefined;
    const run = vi.fn((command: string, _args: string[], opts: { input?: string }) => {
      if (command === 'git') return { status: 0, stdout: `${join(root, 'repo', '.git')}\n` };
      input = JSON.parse(opts.input ?? 'null');
      return { status: 0, stdout: JSON.stringify({ visible: 0, env: [], helper: false, gitUnread: false, home: '/home/sandbox' }) };
    });
    const fence = establishBoundary({ worktree, runDir, home: linkHome, bwrap: '/bin/true', run, roleReach: () => ({ ok: true }), loopbackLogins: () => ({ ok: true }),
      from: { ...process.env, COREPACK_HOME: join(home, '.cache', 'node', 'corepack'), TEST_DATABASE_URL: 'postgresql://t@localhost:5432/x' } });
    expect(fence.ok, fence.reason).toBe(true);
    expect(input?.paths.flat()).not.toContain(join(home, '.cache'));
    expect(input?.paths.flat()).not.toContain(join(linkHome, '.cache'));
    expect(input?.paths.flat()).toContain(join(home, 'secret'));
  });

  it('item 8: a bound path whose real path is the real path of a direct entry of HOME is refused (HOME is a link to a link, #8115 security finding 4)', () => {
    const { worktree, runDir } = linkedWorktree();
    const home = join(root, 'operator-home');
    mkdirSync(home);
    mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(home, '.cfg'));
    // The bind is outside HOME and named through another link, so only its real path shows it is what `.cfg` leads to.
    const middle = join(root, 'middle');
    symlinkSync(join(root, 'elsewhere'), middle);
    const fence = establishBoundary({ worktree, runDir, home, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: middle }, roleReach: () => ({ ok: true }), loopbackLogins: () => ({ ok: true }) });
    // #8280 item 4: the bound path is not itself a direct entry of HOME; a HOME entry (a link out) resolves to the same real path, and the reason says so.
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path resolves to the same real path as a direct entry of the operator's home directory/) });
    expect(fence.reason).not.toMatch(/is the operator's home directory/);
  });

  it('item 9: a worktree under /tmp is refused with its own reason, not the user-namespace one', () => {
    const under = mkdtempSync('/tmp/mt8127-');
    try {
      const fence = establishBoundary({ worktree: under, runDir: join(under, 'run') });
      expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/the worktree is under \/tmp/) });
      expect(fence.reason).not.toMatch(/user namespaces/);
      // A stand-in sandbox mounts nothing over /tmp, so it is not refused for it.
      expect(establishBoundary({ worktree: under, runDir: join(under, 'run'), bwrap: join(under, 'none') }).reason).toMatch(/bubblewrap is not installed/);
    } finally { rmSync(under, { recursive: true, force: true }); }
  });

  // #8280 item 2: the /tmp check judges the worktree in both spellings, as written and as its real path; each spelling alone must refuse.
  it('#8280 item 2: a worktree that is a link into /tmp, and one that is a link out of /tmp, are both refused with the /tmp reason', () => {
    const outside = mkdtempSync('/var/tmp/mt8280-');
    const inside = mkdtempSync('/tmp/mt8280-');
    try {
      // The two spellings only differ if /var/tmp is not itself under /tmp on this host.
      expect(realpathSync(outside).startsWith('/tmp/'), 'the outside directory must not resolve under /tmp').toBe(false);
      const intoTmp = join(outside, 'into-tmp');   // written outside /tmp, its real path is under /tmp
      symlinkSync(inside, intoTmp);
      const outOfTmp = join(inside, 'out-of-tmp'); // written under /tmp, its real path is outside it
      symlinkSync(outside, outOfTmp);
      for (const worktree of [intoTmp, outOfTmp]) {
        expect(establishBoundary({ worktree, runDir: join(outside, 'run') }), worktree).toEqual({ ok: false, reason: expect.stringMatching(/the worktree is under \/tmp/) });
      }
    } finally { rmSync(outside, { recursive: true, force: true }); rmSync(inside, { recursive: true, force: true }); }
  });
});
