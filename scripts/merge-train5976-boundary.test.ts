/**
 * #5976 slice B item 4 (scripts/merge-train5976b.test.ts holds items 5-6): the batch's commands never see the operator's credentials. Synthetic sentinels only: a fake operator
 * HOME with a git credential store, a gh token file, a ~/.aws file and a credential helper, plus token and agent-socket
 * variables. The batch is a stand-in `vitest` bin in its own node_modules, which is what `pnpm vitest` runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { runBuiltSuite, execSuiteCommand, establishBoundary, testCommand, sandboxArgs, verifyBuiltHead, testDatabaseUrl } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';
import { defaultTestDbUrl } from '../src/shared/test/defaultTestDbUrl.js';

const SENTINELS = {
  store: 'SENTINEL-git-credentials-5976b',
  gh: 'SENTINEL-gh-hosts-5976b',
  aws: 'SENTINEL-aws-5976b',
  helper: 'SENTINEL-credential-helper-5976b',
  env: 'SENTINEL-env-token-5976b',
  sock: 'SENTINEL-agent-socket-5976b',
};
const ALL = Object.values(SENTINELS);
const leaked = (text: string) => ALL.filter((s) => text.includes(s));

/**
 * What the batch's `vitest` tries: every credential place, by the operator HOME's literal path (no variable it reads is
 * handed on, so the path is written into the script) and by $HOME, written to a file in the worktree; then it tries to
 * rewrite and to move the worktree's .git file; then a passing report.
 */
const standIn = (operatorHome: string, commonDir: string) => `#!/bin/sh
out=""; prev=""
for a in "$@"; do [ "$prev" = "--outputFile" ] && out="$a"; prev="$a"; done
{
  env
  cat "${operatorHome}/.git-credentials" "${operatorHome}/.config/gh/hosts.yml" "${operatorHome}/.aws/credentials" "${operatorHome}/agent.sock" 2>/dev/null
  cat "$HOME/.git-credentials" "$HOME/.config/gh/hosts.yml" "$HOME/.aws/credentials" 2>/dev/null
  printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill 2>/dev/null
  cat "$SSH_AUTH_SOCK" 2>/dev/null
} > "$PWD/leak.txt" 2>&1
printf 'gitdir: %s/evil\\n' "$PWD" > "$PWD/.git" 2>/dev/null
mv "$PWD/.git" "$PWD/.git-moved" 2>/dev/null
gitdir=$(sed -n 's/^gitdir: //p' "$PWD/.git")
for f in "$gitdir/config.worktree" "${commonDir}/config" "${commonDir}/hooks/post-checkout" "${commonDir}/info/attributes"; do
  printf '[core]\\n\\tfsmonitor = /tmp/evil\\n' >> "$f" 2>/dev/null
done
echo '{"numTotalTests":1,"numFailedTests":0,"numFailedTestSuites":0,"testResults":[{"name":"'"$PWD"'/x.test.ts","status":"passed","assertionResults":[{"status":"passed","fullName":"x"}]}]}' > "$out"
echo '{"version":1,"unhandledErrors":0}' > "$AMALIT_TRAIN_UNHANDLED_FILE"
`;

const REAL_HOME = homedir();
/** #8028's role check, answered as passed: these pins are about the sandbox, not the database role (merge-train8028.test.ts). */
const roleChecked = () => ({ ok: true });
// #8236: the loopback login probe, stubbed where the pins are about something else.
const loopbackClear = () => ({ ok: true });
let root: string, home: string, worktree: string, runDir: string, dotGit: string, commonDir: string;
const ran = () => existsSync(join(worktree, 'leak.txt'));
const leak = () => readFileSync(join(worktree, 'leak.txt'), 'utf8');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mt5976b-'));
  // The fake operator HOME sits beside, never under, the worktree and the run directory the sandbox may bind.
  home = join(root, 'operator-home');
  mkdirSync(join(home, '.config', 'gh'), { recursive: true });
  mkdirSync(join(home, '.aws'));
  writeFileSync(join(home, '.git-credentials'), `https://x-access-token:${SENTINELS.store}@github.com\n`);
  writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), `github.com:\n  oauth_token: ${SENTINELS.gh}\n`);
  writeFileSync(join(home, '.aws', 'credentials'), `[default]\naws_secret_access_key = ${SENTINELS.aws}\n`);
  writeFileSync(join(home, '.gitconfig'), `[credential]\n\thelper = "!f() { echo username=x; echo password=${SENTINELS.helper}; }; f"\n`);
  writeFileSync(join(home, 'agent.sock'), SENTINELS.sock);
  // A real linked worktree, as the train builds: its .git is a file naming a directory under the repository's common git
  // directory, which the boundary binds read-only.
  const repo = join(root, 'repo');
  worktree = join(root, 'wt');
  mkdirSync(repo);
  for (const args of [['-C', repo, 'init', '-q'], ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'],
    ['-C', repo, 'worktree', 'add', '-q', '--detach', worktree]]) {
    expect(spawnSync('git', args, { env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } }).status).toBe(0);
  }
  dotGit = readFileSync(join(worktree, '.git'), 'utf8');
  commonDir = join(repo, '.git');
  mkdirSync(join(worktree, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(worktree, 'package.json'), '{"name":"batch-5976b","private":true}\n');
  writeFileSync(join(worktree, 'node_modules', '.bin', 'vitest'), standIn(home, join(root, 'repo', '.git')));
  chmodSync(join(worktree, 'node_modules', '.bin', 'vitest'), 0o755);
  runDir = join(root, 'run');
  mkdirSync(runDir);
  // Corepack's real cache: the stand-in pnpm must not download itself under the fake HOME.
  vi.stubEnv('COREPACK_HOME', process.env.COREPACK_HOME || join(REAL_HOME, '.cache', 'node', 'corepack'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('GH_TOKEN', SENTINELS.env);
  vi.stubEnv('GITHUB_TOKEN', SENTINELS.env);
  vi.stubEnv('SSH_AUTH_SOCK', join(home, 'agent.sock'));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

const batch = () => ({ worktree, merged: [], historical: true, diagnostic: false });
const suite = (opts: Record<string, unknown>) => runBuiltSuite(batch(), ['x.test.ts'], { run: execSuiteCommand, tmpdir: runDir, reportPath: join(runDir, 'vitest.json'), workers: 1, ...opts });

describe('#5976 item 4: the execution boundary', () => {
  it('without an established boundary the batch\'s command does not run, and nothing of the operator reaches it', async () => {
    const result = await suite({});
    expect(result.status).toBe('ERROR');
    expect(result.reason).toMatch(/no execution boundary/);
    expect(ran() ? leaked(leak()) : []).toEqual([]);
    expect(ran()).toBe(false);
  });

  it('the suite environment is an allow-list: no token, socket or HOME hint of the operator is handed to the runner', async () => {
    const seen: Array<Record<string, string>> = [];
    const run = vi.fn(async (_c: string, _a: string[], o: { env: Record<string, string> }) => { seen.push(o.env); return { code: 1, report: '', unhandledReport: '' }; });
    await runBuiltSuite(batch(), ['x.test.ts'], { run, tmpdir: runDir, reportPath: join(runDir, 'vitest.json'), workers: 1, isolate: (c: string, a: string[]) => [c, a], databaseUrl: 'postgresql://t@localhost:5432/checked' });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]).filter((k) => /TOKEN|SSH_AUTH_SOCK/.test(k))).toEqual([]);
    expect(leaked(JSON.stringify(seen[0]))).toEqual([]);
  });

  it('a boundary that cannot be established refuses with a reason that names no secret; one that holds runs the batch blind to every sentinel and unable to touch .git', async (ctx) => {
    // The test database role's check (#8028) is not this test's subject: the batch here opens no database.
    const fence = establishBoundary({ worktree, runDir, home, roleReach: roleChecked, loopbackLogins: loopbackClear });
    expect(leaked(JSON.stringify(fence))).toEqual([]);
    if (!fence.ok) {
      // A host without bubblewrap or user namespaces (GitHub's runners): the refusal is the contract there, and the
      // isolation itself is not exercised, so the test says so by skipping. The train host sets AMALIT_REQUIRE_BOUNDARY=1.
      expect(fence.reason).toMatch(/no execution boundary/);
      expect(process.env.AMALIT_REQUIRE_BOUNDARY, fence.reason).not.toBe('1');
      ctx.skip();
    }
    const result = await suite({ isolate: fence.isolate, databaseUrl: fence.databaseUrl });
    expect(result.status, JSON.stringify(result)).toBe('PASS');
    expect(ran()).toBe(true);
    expect(leaked(leak())).toEqual([]);
    // The batch tried to rewrite its .git file and to move it away; both failed, so every later git of the operator
    // here still reads the git directory the train built.
    expect(readFileSync(join(worktree, '.git'), 'utf8')).toBe(dotGit);
    expect(existsSync(join(worktree, '.git-moved'))).toBe(false);
    // Nor could it write a configuration, hook or attributes file into the worktree's git directory or the common one.
    const gitdir = dotGit.replace(/^gitdir: /, '').trim();
    expect(existsSync(join(gitdir, 'config.worktree'))).toBe(false);
    expect(existsSync(join(commonDir, 'hooks', 'post-checkout'))).toBe(false);
    expect(existsSync(join(commonDir, 'info', 'attributes'))).toBe(false);
    expect(readFileSync(join(commonDir, 'config'), 'utf8')).not.toMatch(/evil/);
  });

  it('the runner hands the batch the database URL the boundary checked, not one from the environment', async () => {
    vi.stubEnv('TEST_DATABASE_URL', `postgresql://t:${SENTINELS.env}@localhost/x`);
    const seen: string[] = [];
    const run = vi.fn(async (_c: string, _a: string[], o: { env: Record<string, string> }) => { seen.push(o.env.DATABASE_URL); return { code: 1, report: '', unhandledReport: '' }; });
    await suite({ run, isolate: (c: string, a: string[]) => [c, a], databaseUrl: 'postgresql://t@localhost:5432/checked' });
    expect(seen).toEqual(['postgresql://t@localhost:5432/checked']);
    // and test hands it on from the boundary it established
    const clean = fakeBwrap('url-bwrap', 'HOME=/home/sandbox exec "$@"');
    const fence = establishBoundary({ worktree, runDir, home: join(root, 'empty-home-5976b'), bwrap: clean, from: { ...process.env, TEST_DATABASE_URL: 'postgresql://t@localhost:5432/checked' }, roleReach: roleChecked, loopbackLogins: loopbackClear });
    expect(fence.databaseUrl).toBe('postgresql://t@localhost:5432/checked');
    // That test hands it on to every command is pinned by behaviour in merge-train8083.test.ts (item 5).
  });

  it('a report the batch replaced with a link to an operator file is not read through the link', () => {
    const report = join(runDir, 'vitest.json');
    const unhandled = `${report}.unhandled`;
    // The batch's command plants both links after the runner cleared the paths; the operator-side read follows neither.
    const plant = `ln -s '${join(home, '.git-credentials')}' '${report}'; ln -s '${join(home, '.aws', 'credentials')}' '${unhandled}'`;
    const r = execSuiteCommand('/bin/sh', ['-c', plant], { cwd: runDir, env: { PATH: '/usr/bin:/bin' }, report, unhandledReportPath: unhandled });
    expect(r.report).toBeUndefined();
    expect(r.unhandledReport).toBeUndefined();
    expect(leaked(JSON.stringify(r))).toEqual([]);
  });

  // Not shown red on the old reader: a blocking read of a FIFO hangs the worker instead of failing.
  it('a report the batch replaced with a FIFO does not block the train', () => {
    const report = join(runDir, 'vitest.json');
    const unhandled = `${report}.unhandled`;
    const started = Date.now();
    const r = execSuiteCommand('/bin/sh', ['-c', `mkfifo '${report}' '${unhandled}'`], { cwd: runDir, env: { PATH: '/usr/bin:/bin' }, report, unhandledReportPath: unhandled });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.report).toBeUndefined();
    expect(r.unhandledReport).toBeUndefined();
  });

  it('the clean-tree check, through the train runner, runs no fsmonitor a git configuration names', async () => {
    const mark = join(root, 'fsmonitor-ran');
    const hook = join(root, 'fsmonitor.sh');
    writeFileSync(hook, `#!/bin/sh\ntouch '${mark}'\nexit 1\n`);
    chmodSync(hook, 0o755);
    expect(spawnSync('git', ['-C', worktree, 'config', 'core.fsmonitor', hook]).status).toBe(0);
    const head = spawnSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    // The runner production hands verifyBuiltHead (testCommand's verify, push's checks).
    await verifyBuiltHead({ worktree, head }, train.spawnRunner);
    expect(existsSync(mark)).toBe(false);
    // An operator's own GIT_CONFIG_COUNT settings are kept, the train's appended after them.
    expect(train.trainGitEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' })).toMatchObject({
      GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false', GIT_CONFIG_KEY_2: 'core.untrackedCache' });
  });

  it('refuses when bubblewrap is missing', () => {
    const fence = establishBoundary({ worktree, runDir, home, bwrap: join(root, 'no-such-bwrap') });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/bubblewrap is not installed/) });
  });

  it('refuses a "sandbox" that does not isolate: the probe sees the operator\'s HOME and variables, and names no value', () => {
    // A stand-in bwrap that drops its own arguments and runs the command in the operator's world.
    const fake = join(root, 'fake-bwrap');
    writeFileSync(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n');
    chmodSync(fake, 0o755);
    const fence = establishBoundary({ worktree, runDir, home, bwrap: fake, from: { ...process.env, GH_TOKEN: SENTINELS.env } });
    expect(fence.ok).toBe(false);
    expect(fence.reason).toMatch(/home directory/);
    expect(leaked(fence.reason)).toEqual([]);
  });

  it('a "sandbox" that hands on a variable or a git credential setting is refused, naming the variable and no value', () => {
    // The stand-in drops its arguments, sets HOME to the sandbox's (so only the other checks can fire) and adds a variable.
    const fake = join(root, 'leaky-bwrap');
    writeFileSync(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do [ "$1" = --chdir ] && cd "$2"; shift; done; shift; HOME=/home/sandbox EXTRA_LEAK_5976B=1 exec "$@"\n');
    chmodSync(fake, 0o755);
    for (const [k, v] of [['credential.helper', `!echo password=${SENTINELS.helper}`], ['remote.origin.url', `https://x:${SENTINELS.store}@github.com/a/b.git`]]) {
      expect(spawnSync('git', ['-C', worktree, 'config', k, v]).status).toBe(0);
    }
    mkdirSync(join(root, 'empty-home-5976b'));
    const fence = establishBoundary({ worktree, runDir, home: join(root, 'empty-home-5976b'), bwrap: fake });
    expect(fence.ok).toBe(false);
    expect(fence.reason).toMatch(/environment variables EXTRA_LEAK_5976B/);
    expect(fence.reason).toMatch(/git credential setting/);
    expect(leaked(fence.reason)).toEqual([]);
  });

  it('a "sandbox" whose HOME is not the empty sandbox home is refused, even when nothing else shows', () => {
    const fake = join(root, 'home-bwrap');
    writeFileSync(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do [ "$1" = --chdir ] && cd "$2" && unset OLDPWD; shift; done; shift; HOME=/var/empty exec "$@"\n');
    chmodSync(fake, 0o755);
    mkdirSync(join(root, 'empty-home-5976b'));
    const fence = establishBoundary({ worktree, runDir, home: join(root, 'empty-home-5976b'), bwrap: fake });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/reach the operator's HOME$/) });
  });

  it('the sandbox layout: new namespaces, no capabilities, an empty /home and /run laid before any bind, the sandbox HOME, no system git config, a read-only .git, the run\'s own store', () => {
    const args: string[] = sandboxArgs({ worktree, runDir, gitCommonDir: join(root, 'repo', '.git'), home, from: { COREPACK_HOME: runDir } });
    for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session']) expect(args).toContain(flag);
    const at = (...seq: string[]) => args.findIndex((_, i) => seq.every((x, k) => args[i + k] === x));
    const tmpfsHome = at('--tmpfs', '/home'), tmpfsRun = at('--tmpfs', '/run');
    expect(tmpfsHome).toBeGreaterThan(-1);
    expect(tmpfsRun).toBeGreaterThan(-1);
    const binds = args.flatMap((a, i) => (['--bind', '--ro-bind'].includes(a) ? [i] : []));
    for (const i of binds.filter((i) => args[i + 1].startsWith('/home') || args[i + 1].startsWith('/run'))) expect(i).toBeGreaterThan(Math.max(tmpfsHome, tmpfsRun));
    expect(binds.map((i) => args[i + 1]).filter((p) => p === home || p.startsWith(`${home}/`))).toEqual([]);
    expect(at('--setenv', 'HOME', '/home/sandbox')).toBeGreaterThan(-1);
    expect(at('--setenv', 'GIT_CONFIG_NOSYSTEM', '1')).toBeGreaterThan(-1);
    expect(at('--bind', runDir, '/tmp')).toBeGreaterThan(-1);
    expect(at('--setenv', 'TMPDIR', '/tmp')).toBeGreaterThan(-1);
    expect(at('--cap-drop', 'ALL')).toBeGreaterThan(-1);
    // The .git file is bound read-only after, so over, the writable worktree.
    expect(at('--ro-bind', join(worktree, '.git'), join(worktree, '.git'))).toBeGreaterThan(at('--bind', worktree, worktree));
    // pnpm 11 reads pnpm_config_*: without it the store lands inside the worktree (the smoke's dirty tree). The store is the
    // run's own, inside the run directory: no store the batch writes is shared with an install outside the sandbox.
    expect(at('--setenv', 'pnpm_config_store_dir', join(runDir, 'pnpm-store'))).toBeGreaterThan(-1);
    expect(at('--setenv', 'npm_config_store_dir', join(runDir, 'pnpm-store'))).toBeGreaterThan(-1);
  });

  // #8107 item 10. The fake HOME of the other cases lies under the test's temporary directory, which the sandbox never
  // mounts, so they cannot show that a real /home is not handed on. This one puts a sentinel under the REAL home, where
  // the operator's credentials live, and asks from inside the sandbox. Its reach: it pins that nothing under the operator's
  // real /home is visible to the batch. It does not by itself pin `--tmpfs /home` (the sandbox mounts only an allow-list,
  // so /home is empty without it too); that argument is pinned by position in the layout case above.
  it('a sentinel under the operator\'s real /home is invisible from inside the sandbox, and visible outside it (does not pin --tmpfs /home itself)', (ctx) => {
    if (!REAL_HOME.startsWith('/home/')) ctx.skip();
    const fence = establishBoundary({ worktree, runDir, home, roleReach: roleChecked, loopbackLogins: loopbackClear });
    if (!fence.ok) { expect(process.env.AMALIT_REQUIRE_BOUNDARY, fence.reason).not.toBe('1'); ctx.skip(); }
    const sentinel = join(REAL_HOME, `.mt8107-sentinel-${process.pid}`);
    // A file in the real HOME, removed in the finally; a killed run leaves one `.mt8107-sentinel-<pid>` for the operator to delete.
    writeFileSync(sentinel, SENTINELS.store);
    try {
      const probe = `if [ -e '${sentinel}' ]; then echo VISIBLE; else echo HIDDEN; fi`;
      expect(spawnSync('/bin/sh', ['-c', probe], { encoding: 'utf8' }).stdout.trim()).toBe('VISIBLE');
      const [cmd, args] = fence.isolate('/bin/sh', ['-c', probe], worktree);
      const inside = spawnSync(cmd, args, { encoding: 'utf8', env: { PATH: process.env.PATH } });
      expect(inside.status, inside.stderr).toBe(0);
      expect(inside.stdout.trim()).toBe('HIDDEN');
    } finally { rmSync(sentinel, { force: true }); }
  });

  it('refuses a bound path that is the operator\'s home directory or a direct entry of it, which would hand on its siblings', () => {
    const fence = establishBoundary({ worktree, runDir, home, bwrap: '/bin/true', from: { ...process.env, COREPACK_HOME: join(home, '.config') } });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/1 bound path is the operator's home directory or a direct entry of it/) });
  });

  const fakeBwrap = (name: string, body: string) => {
    const fake = join(root, name);
    writeFileSync(fake, `#!/bin/sh\nwhile [ "$1" != "--" ]; do [ "$1" = --chdir ] && cd "$2" && unset OLDPWD; shift; done; shift; ${body}\n`);
    chmodSync(fake, 0o755);
    mkdirSync(join(root, 'empty-home-5976b'), { recursive: true });
    return fake;
  };

  it('a probe that cannot read the git configuration is a refusal, not "no credential setting"', () => {
    const fake = fakeBwrap('gitcfg-bwrap', 'HOME=/home/sandbox GIT_CONFIG_COUNT=1 exec "$@"');
    const fence = establishBoundary({ worktree, runDir, home: join(root, 'empty-home-5976b'), bwrap: fake });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/a git configuration the probe could not read/) });
  });

  it('an SSH command, an askpass program or a proxy with userinfo counts as a git credential setting', () => {
    const clean = fakeBwrap('ssh-bwrap', 'HOME=/home/sandbox exec "$@"');
    for (const [k, v] of [['core.sshCommand', `ssh -i /k/${SENTINELS.helper}`], ['core.askPass', `/bin/${SENTINELS.helper}`], ['http.proxy', `http://u:${SENTINELS.store}@proxy:8080`], ['remote.origin.proxy', `http://u:${SENTINELS.store}@proxy:8080`]]) {
      expect(spawnSync('git', ['-C', worktree, 'config', k, v]).status).toBe(0);
      const fence = establishBoundary({ worktree, runDir, home: join(root, 'empty-home-5976b'), bwrap: clean });
      expect(fence, k).toEqual({ ok: false, reason: expect.stringMatching(/git credential setting/) });
      expect(leaked(fence.reason)).toEqual([]);
      expect(spawnSync('git', ['-C', worktree, 'config', '--unset', k]).status).toBe(0);
    }
  });

  it('a probe answer that is not an object is a refusal, not a crash', () => {
    const fence = establishBoundary({ worktree, runDir, home: join(root, 'empty-home-5976b'), bwrap: fakeBwrap('null-bwrap', 'echo null') });
    expect(fence).toEqual({ ok: false, reason: expect.stringMatching(/no readable answer/) });
  });

  it('refuses a test database URL that carries a password or names another host, naming no part of it', () => {
    const clean = fakeBwrap('clean-bwrap', 'HOME=/home/sandbox exec "$@"');
    const emptyHome = join(root, 'empty-home-5976b');
    expect(establishBoundary({ worktree, runDir, home: emptyHome, bwrap: clean, from: { ...process.env, TEST_DATABASE_URL: 'postgresql://t@localhost:5432/hadron_test' }, roleReach: roleChecked, loopbackLogins: loopbackClear }).ok).toBe(true);
    for (const [url, why] of [[`postgresql://t:${SENTINELS.env}@localhost:5432/x`, /carries a password/], [`postgresql://t@localhost/x?password=${SENTINELS.env}`, /carries a password/], [`postgresql://t@localhost/x?sslpassword=${SENTINELS.env}`, /carries a password/],
      [`postgresql://t@db-${SENTINELS.env}.example:5432/x`, /other than this one/], [`postgresql://t@localhost/x?host=db-${SENTINELS.env}.example`, /other than this one/]] as const) {
      const fence = establishBoundary({ worktree, runDir, home: emptyHome, bwrap: clean, from: { ...process.env, TEST_DATABASE_URL: url } });
      expect(fence).toEqual({ ok: false, reason: expect.stringMatching(why) });
      expect(leaked(fence.reason)).toEqual([]);
    }
    // #8028: the default is the train's own role, which is not a superuser (merge-train8028.test.ts).
    expect(testDatabaseUrl({})).toEqual({ ok: true, url: 'postgresql://hadron_train@localhost:5432/hadron_train_test' });
  });

  // #8236 step 2: the harness defaults to a unix-socket URL on a host that has the socket. The batch is not the harness: it keeps
  // its own TCP default and refuses `host=`, so a socket URL can never reach the batch's commands.
  it('a socket URL is refused for the batch, and the batch default stays TCP (#8236)', () => {
    const socket = defaultTestDbUrl({ env: {}, socketExists: true });
    expect(socket).toContain('host=/var/run/postgresql');
    expect(testDatabaseUrl({ TEST_DATABASE_URL: socket }).ok).toBe(false);
    // with no TEST_DATABASE_URL the batch takes its own TCP default (the train's role since #8028), never the harness's
    // socket default
    expect(testDatabaseUrl({})).toEqual({ ok: true, url: 'postgresql://hadron_train@localhost:5432/hadron_train_test' });
    expect(testDatabaseUrl({})).not.toEqual({ ok: true, url: socket });
  });

  it('test refuses before any batch command runs, records the refusal as an ERROR result, and leaves no lock', async () => {
    const gitDir = join(root, 'git');
    mkdirSync(gitDir);
    const head = 'b'.repeat(40);
    writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ repo: 'amalitlab/hadron-server', base: 'a'.repeat(40), head, worktree, historical: true, diagnostic: false, merged: [{ number: 1, head: '1'.repeat(40) }], dropped: [] }));
    const git = vi.fn((_c: string, args: string[]) => ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDir}\n` : args.includes('HEAD') ? `${head}\n` : '' }));
    const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: git, checkTmpdir: vi.fn(), list: vi.fn(), build: vi.fn() };
    const commandRunner = vi.fn();
    const err = vi.fn();
    const code = await testCommand({ worktree, tmpdir: runDir, train, commandRunner, out: vi.fn(), err,
      boundary: () => ({ ok: false, reason: 'no execution boundary: bubblewrap is not installed at /x' }) });
    expect(code).toBe(1);
    expect(commandRunner).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/refusing to run the batch's commands: no execution boundary/));
    const state = JSON.parse(readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8'));
    expect(state).toMatchObject({ suite: 'ERROR', reason: expect.stringMatching(/no execution boundary/) });
    expect(existsSync(join(gitDir, 'merge-train-test.lock'))).toBe(false);
  });
});
