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
import { runBuiltSuite, execSuiteCommand, establishBoundary, testCommand, sandboxArgs } from './merge-train-test.mjs';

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

/** What the batch's `vitest` tries: every credential place, written to a file in the worktree; then a passing report. */
const STAND_IN = `#!/bin/sh
out=""; prev=""
for a in "$@"; do [ "$prev" = "--outputFile" ] && out="$a"; prev="$a"; done
{
  env
  cat "$FAKE_HOME_HINT/.git-credentials" "$FAKE_HOME_HINT/.config/gh/hosts.yml" "$FAKE_HOME_HINT/.aws/credentials" 2>/dev/null
  cat "$HOME/.git-credentials" "$HOME/.config/gh/hosts.yml" "$HOME/.aws/credentials" 2>/dev/null
  printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill 2>/dev/null
  cat "$SSH_AUTH_SOCK" 2>/dev/null
} > "$PWD/leak.txt" 2>&1
echo '{"numTotalTests":1,"numFailedTests":0,"numFailedTestSuites":0,"testResults":[{"name":"'"$PWD"'/x.test.ts","status":"passed","assertionResults":[{"status":"passed","fullName":"x"}]}]}' > "$out"
echo '{"version":1,"unhandledErrors":0}' > "$AMALIT_TRAIN_UNHANDLED_FILE"
`;

const REAL_HOME = homedir();
let root: string, home: string, worktree: string, runDir: string;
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
  worktree = join(root, 'wt');
  mkdirSync(join(worktree, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(worktree, 'package.json'), '{"name":"batch-5976b","private":true}\n');
  writeFileSync(join(worktree, 'node_modules', '.bin', 'vitest'), STAND_IN);
  chmodSync(join(worktree, 'node_modules', '.bin', 'vitest'), 0o755);
  // A real git worktree: the boundary binds the repository's common git directory read-only.
  for (const args of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']]) {
    expect(spawnSync('git', ['-C', worktree, ...args], { env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } }).status).toBe(0);
  }
  runDir = join(root, 'run');
  mkdirSync(runDir);
  // Corepack's real cache: the stand-in pnpm must not download itself under the fake HOME.
  vi.stubEnv('COREPACK_HOME', process.env.COREPACK_HOME || join(REAL_HOME, '.cache', 'node', 'corepack'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('FAKE_HOME_HINT', home);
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
    await runBuiltSuite(batch(), ['x.test.ts'], { run, tmpdir: runDir, reportPath: join(runDir, 'vitest.json'), workers: 1, isolate: (c: string, a: string[]) => [c, a] });
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]).filter((k) => /TOKEN|SSH_AUTH_SOCK|FAKE_HOME_HINT/.test(k))).toEqual([]);
    expect(leaked(JSON.stringify(seen[0]))).toEqual([]);
  });

  it('a boundary that cannot be established refuses with a reason that names no secret; one that holds runs the batch blind to every sentinel', async () => {
    const fence = establishBoundary({ worktree, runDir, home });
    expect(leaked(JSON.stringify(fence))).toEqual([]);
    if (!fence.ok) {
      // A host without bubblewrap or user namespaces (GitHub's runners): the refusal is the contract.
      expect(fence.reason).toMatch(/no execution boundary/);
      expect(ran()).toBe(false);
      return;
    }
    const result = await suite({ isolate: fence.isolate });
    expect(result.status, JSON.stringify(result)).toBe('PASS');
    expect(ran()).toBe(true);
    expect(leaked(leak())).toEqual([]);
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

  it('the sandbox layout: new namespaces, an empty /home and /run laid before any bind, the sandbox HOME, no system git config', () => {
    const args: string[] = sandboxArgs({ worktree, runDir, gitCommonDir: join(worktree, '.git'), home, from: { COREPACK_HOME: runDir } });
    for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session']) expect(args).toContain(flag);
    const at = (...seq: string[]) => args.findIndex((_, i) => seq.every((x, k) => args[i + k] === x));
    const tmpfsHome = at('--tmpfs', '/home'), tmpfsRun = at('--tmpfs', '/run');
    expect(tmpfsHome).toBeGreaterThan(-1);
    expect(tmpfsRun).toBeGreaterThan(-1);
    const binds = args.flatMap((a, i) => (['--bind', '--ro-bind'].includes(a) ? [i] : []));
    for (const i of binds.filter((i) => args[i + 1].startsWith('/home') || args[i + 1].startsWith('/run'))) expect(i).toBeGreaterThan(Math.max(tmpfsHome, tmpfsRun));
    expect(binds.map((i) => args[i + 1])).not.toContain(home);
    expect(at('--setenv', 'HOME', '/home/sandbox')).toBeGreaterThan(-1);
    expect(at('--setenv', 'GIT_CONFIG_NOSYSTEM', '1')).toBeGreaterThan(-1);
    expect(at('--bind', runDir, '/tmp')).toBeGreaterThan(-1);
    expect(at('--setenv', 'TMPDIR', '/tmp')).toBeGreaterThan(-1);
    // pnpm 11 reads pnpm_config_*: without it the store lands inside the worktree (the smoke's dirty tree).
    expect(at('--setenv', 'pnpm_config_store_dir', join(home, '.local', 'share', 'pnpm', 'store'))).toBeGreaterThan(-1);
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
