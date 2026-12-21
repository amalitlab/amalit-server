/**
 * hadron-server#6208 (hardening from #6041): `build` and `push` refuse unless the checkout's fetch URL and push URL
 * (`git remote get-url --all origin`, with and without `--push`) all name the batch repository.
 *
 * Refusals run REAL git against checkouts whose `origin` is set to the URL under test; nothing is fetched, because a
 * refusal comes before any fetch (an unreachable URL proves it: a fetch would fail differently, and the spy sees none).
 * Proceed cases fake only `remote get-url`, since a supported form is a github.com URL a test cannot fetch from.
 * The push cases use a fake runner like merge-train5906.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';
// @ts-expect-error plain .mjs module
import { pushTrain } from './merge-train-push.mjs';

const REPO = 'amalitlab/hadron-server';
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Merge Train Test', GIT_AUTHOR_EMAIL: 'train@example.invalid',
  GIT_COMMITTER_NAME: 'Merge Train Test', GIT_COMMITTER_EMAIL: 'train@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const saved: Record<string, string | undefined> = {};
beforeAll(() => { for (const [k, v] of Object.entries(GIT_ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterAll(() => { for (const k of Object.keys(GIT_ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

let root: string;
beforeEach(() => {
  for (const dir of [tmpdir(), homedir()]) {
    try {
      train.checkTmpdir(dir);
      if (Buffer.byteLength(dir) + 18 > train.TMPDIR_MAX_BYTES) continue;
      root = mkdtempSync(join(dir, 'mt6208-'));
      return;
    } catch { /* try the next scratch root */ }
  }
  throw new Error('test needs a short disk-backed temporary or home directory');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A real bare origin with main and refs/pull/1/head, and a clone whose origin the test then repoints. */
function fixture() {
  const origin = join(root, 'origin.git'), seed = join(root, 'seed'), clone = join(root, 'clone'), tmp = join(root, 't');
  mkdirSync(tmp);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  spawnSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'base');
  const base = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'switch', '-q', '-c', 'pr1', base); writeFileSync(join(seed, 'b.txt'), 'bee\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'pr 1');
  const head = git(seed, 'rev-parse', 'HEAD'); git(seed, 'push', '-q', 'origin', 'HEAD:refs/pull/1/head');
  spawnSync('git', ['clone', '-q', origin, clone]);
  return { origin, clone, tmp, head, base };
}

/** Real git, `gh` answers the PR head; `urls` (when given) answers `remote get-url` the way a github.com origin would. */
function runner(fx: ReturnType<typeof fixture>, urls?: { fetch: string[]; push?: string[] }) {
  const calls: { cmd: string; args: string[] }[] = [];
  const run = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd === 'gh') return { code: 0, stdout: JSON.stringify({ label: 'hadron-memory:topic/pr-1', head: fx.head }), stderr: '' };
    if (urls && cmd === 'git' && args[2] === 'remote' && args[3] === 'get-url') {
      const list = args.includes('--push') ? (urls.push ?? urls.fetch) : urls.fetch;
      return { code: 0, stdout: `${list.join('\n')}\n`, stderr: '' };
    }
    return train.spawnRunner(cmd, args);
  };
  return { run, calls };
}
const fetches = (r: { calls: { cmd: string; args: string[] }[] }) => r.calls.filter((c) => c.cmd === 'git' && c.args.includes('fetch'));
const buildOpts = (fx: ReturnType<typeof fixture>, extra: object = {}) => ({
  repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, prs: [{ number: 1, head: fx.head }], operator: 'test',
  checkReady: () => ({ status: 'ELIGIBLE', head: fx.head }), ...extra,
});

describe('#6208 build: origin must name the batch repository', () => {
  it.each([
    ['https', 'https://github.com/amalitlab/hadron-server'],
    ['https with .git', 'https://github.com/amalitlab/hadron-server.git'],
    ['https with trailing slash', 'https://github.com/amalitlab/hadron-server/'],
    ['https with userinfo', 'https://x-access-token:s3cret@github.com/amalitlab/hadron-server.git'],
    ['scp-style ssh', 'git@github.com:amalitlab/hadron-server.git'],
    ['ssh URL', 'ssh://git@github.com/amalitlab/hadron-server.git'],
    ['other letter case', 'https://GitHub.com/AmalitLab/Hadron-Server.git'],
  ])('proceeds when every URL is the repository: %s', (_n, url) => {
    const fx = fixture();
    const r = runner(fx, { fetch: [url], push: [url] });
    // The real fetch is from the local bare origin the clone really has; only get-url is faked.
    const out = train.build(r.run, buildOpts(fx));
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1]);
    expect(r.calls.some((c) => c.cmd === 'git' && c.args.includes('get-url') && c.args.includes('--push'))).toBe(true);
  });

  const REFUSED: [string, string, string?][] = [
    ['a fork with another owner', 'https://github.com/someone/hadron-server.git'],
    ['another repository name', 'https://github.com/amalitlab/hadron-server-fork.git'],
    ['another host', 'https://gitlab.com/amalitlab/hadron-server.git'],
    ['a look-alike host', 'https://github.com.evil.example/amalitlab/hadron-server.git'],
    ['a longer path', 'https://github.com/amalitlab/hadron-server/extra.git'],
    ['a local path', '/srv/mirror/hadron-server.git'],
    ['a file URL', 'file:///srv/mirror/hadron-server.git'],
    ['an unparsable URL', 'not a url'],
    ['a remote helper wrapping an https URL', 'foo::https://github.com/amalitlab/hadron-server.git'],
    ['a remote helper wrapping an scp URL', 'foo::git@github.com:amalitlab/hadron-server.git'],
    ['a remote helper wrapping an ssh URL', 'foo::ssh://git@github.com/amalitlab/hadron-server.git'],
  ];
  it.each(REFUSED)('refuses before any fetch or worktree: origin is %s', (_n, url) => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', url);
    const r = runner(fx);
    expect(() => train.build(r.run, buildOpts(fx))).toThrow(/origin .*does not name/i);
    expect(fetches(r)).toHaveLength(0);
    expect(readdirSync(fx.tmp)).toEqual([]);
  });

  it('refuses a historical build too: it still fetches PR heads from origin', () => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', 'https://github.com/someone/hadron-server.git');
    const r = runner(fx);
    expect(() => train.build(r.run, buildOpts(fx, { historical: true, base: fx.base, operator: null }))).toThrow(/origin .*does not name/i);
    expect(fetches(r)).toHaveLength(0);
  });

  it('refuses when only the push URL names another repository', () => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', 'https://github.com/amalitlab/hadron-server.git');
    git(fx.clone, 'remote', 'set-url', '--push', 'origin', 'https://github.com/someone/hadron-server.git');
    const r = runner(fx);
    expect(() => train.build(r.run, buildOpts(fx))).toThrow(/origin push URL .*does not name/i);
    expect(fetches(r)).toHaveLength(0);
  });

  it('refuses when a second push URL names another repository', () => {
    const fx = fixture();
    const good = 'https://github.com/amalitlab/hadron-server.git';
    git(fx.clone, 'remote', 'set-url', 'origin', good);
    git(fx.clone, 'remote', 'set-url', '--push', 'origin', good);
    git(fx.clone, 'remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/someone/hadron-server.git');
    const r = runner(fx);
    expect(() => train.build(r.run, buildOpts(fx))).toThrow(/origin push URL .*does not name/i);
    expect(fetches(r)).toHaveLength(0);
  });

  it('refuses an origin that does not exist or answers nothing', () => {
    const fx = fixture();
    git(fx.clone, 'remote', 'remove', 'origin');
    const r = runner(fx);
    expect(() => train.build(r.run, buildOpts(fx))).toThrow(/origin .*does not name/i);
    expect(fetches(r)).toHaveLength(0);
  });

  it('never prints userinfo from a refused URL', () => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', 'https://alice:s3cret-token@github.com/someone/hadron-server.git');
    const r = runner(fx);
    let message = '';
    try { train.build(r.run, buildOpts(fx)); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/origin .*does not name/i);
    expect(message).not.toMatch(/s3cret|alice/);
    // And for a form the check does not parse at all.
    git(fx.clone, 'remote', 'set-url', 'origin', 'weird://bob:hunter2@host/x');
    try { train.build(r.run, buildOpts(fx)); message = ''; } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/origin .*does not name/i);
    expect(message).not.toContain('hunter2');
    expect(message).not.toMatch(/\bbob\b/);
  });

  it.each([
    ['no scheme', 'x-access-token:hunter2@github.com/amalitlab/hadron-server.git'],
    ['one slash after the scheme', 'https:/bob:hunter2@github.com/amalitlab/hadron-server.git'],
    ['a slash in the password', 'https://bob:hun/hunter2@github.com/someone/hadron-server.git'],
    ['scp-style user', 'hunter2@github.com:someone/hadron-server.git'],
    ['a token in the query', 'https://github.com/someone/hadron-server.git?token=hunter2'],
    ['an @ inside the query', 'https://github.com/someone/hadron-server.git?token=x@hunter2'],
    ['a token in the fragment of a github.com URL', 'https://github.com/someone/hadron-server.git#hunter2'],
    ['a token in the fragment of a plain URL', 'https://mirror.example/x.git#hunter2'],
    ['a ? inside the password', 'https://bob:hunter2?x@github.com/someone/hadron-server.git'],
    ['an @ inside the password', 'https://bob:x@hunter2@github.com/someone/hadron-server.git'],
    ['an incomplete authority', 'https://alice:hunter2'],
    ['a colon inside a local path', '/srv/alice:hunter2/mirror.git'],
    ['a credential pair with no scheme or @', 'alice:hunter2'],
    ['a credential pair as host and path', 'https://alice:hunter2/someone/hadron-server.git'],
  ])('never prints a credential from a malformed URL: %s', (_n, url) => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', url);
    let message = '';
    try { train.build(runner(fx).run, buildOpts(fx)); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/origin .*does not name/i);
    expect(message).not.toMatch(/hunter2/);
  });

  it('shows a refused github.com URL by its normalized repository, and a local path as it is', () => {
    const fx = fixture();
    const say = (url: string) => {
      git(fx.clone, 'remote', 'set-url', 'origin', url);
      try { train.build(runner(fx).run, buildOpts(fx)); } catch (e) {
        if ((e as Error).constructor.name !== 'DataError') throw e; // only the refusal is an answer; anything else is a failure of the test
        return (e as Error).message;
      }
      return '';
    };
    const github = say('https://bob:hunter2@github.com/Someone/Hadron-Server.git');
    expect(github).toContain('github.com/someone/hadron-server');
    expect(github).not.toContain('hunter2');
    expect(github).not.toMatch(/\bbob\b/);
    expect(say('/srv/mirror/hadron-server.git')).toContain('/srv/mirror/hadron-server.git');
  });

  // The documented limit of `describeUrl` (merge-train.mjs): the plain shape is shown as written, so a secret in a path segment
  // or a host label is shown. This pins the limit, so tightening or loosening the shape is a visible change.
  it('shows a plain scheme://host/path URL as written, a secret path segment included (the documented limit)', () => {
    const fx = fixture();
    const say = (url: string) => {
      git(fx.clone, 'remote', 'set-url', 'origin', url);
      try { train.build(runner(fx).run, buildOpts(fx)); } catch (e) {
        if ((e as Error).constructor.name !== 'DataError') throw e;
        return (e as Error).message;
      }
      return '';
    };
    expect(say('https://mirror.example/path-t0ken/x.git')).toContain('https://mirror.example/path-t0ken/x.git');
  });

  it('applies insteadOf and pushInsteadOf rewrites: the rewritten URL is judged', () => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', 'gh:amalitlab/hadron-server.git');
    git(fx.clone, 'config', 'url.https://github.com/.insteadOf', 'gh:');
    git(fx.clone, 'config', 'url.https://github.com/someone/.pushInsteadOf', 'gh:amalitlab/');
    expect(() => train.assertOriginIsRepo(train.spawnRunner, fx.clone, REPO)).toThrow(/origin push URL .*does not name/i);
    git(fx.clone, 'config', '--unset', 'url.https://github.com/someone/.pushInsteadOf');
    expect(() => train.assertOriginIsRepo(train.spawnRunner, fx.clone, REPO)).not.toThrow();
  });

  it('refuses a URL with trailing whitespace instead of trimming it', () => {
    const run = () => ({ code: 0, stdout: 'https://github.com/amalitlab/hadron-server.git \n', stderr: '' });
    expect(() => train.assertOriginIsRepo(run, '.', REPO)).toThrow(/does not name/);
  });

  it('answers a missing repository with a DataError, not a TypeError', () => {
    const run = () => ({ code: 0, stdout: 'https://github.com/amalitlab/hadron-server.git\n', stderr: '' });
    let error: unknown;
    try { train.assertOriginIsRepo(run, '.', undefined); } catch (e) { error = e; }
    expect((error as Error).constructor.name).toBe('DataError'); // `DataError` is private to the script, so its name is the class pin
    expect((error as Error).message).toBe('the batch repository is not set; cannot check that origin names it');
  });

  it('says which forms are accepted', () => {
    const run = () => ({ code: 0, stdout: 'https://gitlab.com/amalitlab/hadron-server.git\n', stderr: '' });
    expect(() => train.assertOriginIsRepo(run, '.', REPO)).toThrow(/https:\/\/github\.com.*git@github\.com.*ssh:\/\/git@github\.com/s);
  });

  it('compares --repo without case too', () => {
    const run = () => ({ code: 0, stdout: 'https://github.com/amalitlab/hadron-server.git\n', stderr: '' });
    expect(() => train.assertOriginIsRepo(run, '.', 'AmalitLab/Hadron-Server')).not.toThrow();
  });

  it('refuses a failed get-url even when it printed the right URL', () => {
    const run = () => ({ code: 128, stdout: 'https://github.com/amalitlab/hadron-server.git\n', stderr: 'fatal' });
    expect(() => train.assertOriginIsRepo(run, '.', REPO)).toThrow(/could not be read .*exited 128/);
  });

  it('main() reports the refusal as exit 1 and prints no secret', () => {
    const fx = fixture();
    git(fx.clone, 'remote', 'set-url', 'origin', 'https://u:s3cret@github.com/someone/hadron-server.git');
    const r = runner(fx); const lines: string[] = [];
    const code = train.main(['build', '1', '--repo', REPO, '--operator', 'test', '--no-push'], { run: r.run, out: (s: string) => lines.push(s), err: (s: string) => lines.push(s), cwd: fx.clone, env: { TMPDIR: fx.tmp }, checkReady: () => ({ status: 'ELIGIBLE', head: fx.head }) });
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/origin .*does not name/i);
    expect(lines.join('\n')).not.toMatch(/s3cret/);
  });
});

describe('#6208 push: origin must name the batch repository before the push', () => {
  const base = 'a'.repeat(40), head = 'b'.repeat(40), prHead = 'c'.repeat(40);
  const good = 'https://github.com/amalitlab/hadron-server.git';
  function pushFixture(urls: { fetch: string[]; push: string[] }) {
    const dir = mkdtempSync(join(root, 'p-'));
    const state = { repo: REPO, base, head, worktree: dir, historical: false, diagnostic: false, merged: [{ number: 42, head: prHead, ref: 'worker/feature', commit: head }], dropped: [] };
    const result = { version: 1, repo: REPO, baseMain: base, batchHead: head, historical: false, diagnostic: false, suite: 'PASS', wallSeconds: 10, failures: [], flaky: [], reason: null, maxWorkers: 12, testSlot: false, prs: [{ number: 42, head: prHead }], dropped: [] };
    writeFileSync(join(dir, 'merge-train-build.json'), JSON.stringify(state));
    writeFileSync(join(dir, 'merge-train-test.json'), JSON.stringify(result));
    let main = base;
    const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
    const run = vi.fn((cmd: string, args: string[]) => {
      if (cmd === 'git') {
        const a = args.slice(2);
        if (a[0] === 'remote' && a[1] === 'get-url') return ok(`${(a.includes('--push') ? urls.push : urls.fetch).join('\n')}\n`);
        if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(dir);
        if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
        if (a[0] === 'rev-parse') return ok(main);
        if (a[0] === 'status') return ok('');
        if (a[0] === 'fetch') return ok();
        if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
        if (a[0] === 'push') { main = head; return ok(); }
      }
      if (cmd === 'gh') {
        if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
        if (args[1]?.includes('/pulls/')) return ok(JSON.stringify({ number: 42, merged: true, head: { sha: prHead }, merge_commit_sha: head, merged_at: '2026-12-03T08:28:00Z' }));
      }
      throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
    });
    const row = { number: 42, status: 'ELIGIBLE', head: prHead, migration: false, receipt: null, reasons: [] };
    const options = { worktree: dir, operator: 'Operator', run, checkReady: () => row, now: () => new Date('2026-12-03T08:28:00Z'), wait: async () => {} };
    const sees = (word: string) => run.mock.calls.filter(([c, a]) => c === 'git' && (a as string[])[2] === word);
    return { options, sees };
  }

  it('pushes when the fetch and push URLs name the repository', async () => {
    const f = pushFixture({ fetch: [good], push: [good] });
    await expect(pushTrain({ ...f.options, push: true })).resolves.toMatchObject({ status: 'PUSHED' });
    expect(f.sees('push')).toHaveLength(1);
  });
  it.each([
    ['fetch URL is a fork', { fetch: ['https://github.com/someone/hadron-server.git'], push: [good] }],
    ['push URL is a fork', { fetch: [good], push: ['https://github.com/someone/hadron-server.git'] }],
    ['one of two push URLs is a fork', { fetch: [good], push: [good, 'https://github.com/someone/hadron-server.git'] }],
    ['origin is a local mirror', { fetch: ['/srv/mirror/hadron-server.git'], push: ['/srv/mirror/hadron-server.git'] }],
  ])('refuses before fetching main or pushing: %s', async (_n, urls) => {
    const f = pushFixture(urls);
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/origin .*does not name/i);
    expect(f.sees('push')).toHaveLength(0);
    expect(f.sees('fetch')).toHaveLength(0);
  });
  it('checks again before the push: origin repointed after the first check', async () => {
    const urls = { fetch: [good], push: [good] };
    const f = pushFixture(urls);
    const checkReady = f.options.checkReady;
    let reads = 0;
    // The readiness read follows the origin check in each pass; repoint origin during the first one.
    f.options.checkReady = () => { if (reads++ === 0) urls.push = ['https://github.com/someone/hadron-server.git']; return checkReady(); };
    await expect(pushTrain({ ...f.options, push: true })).rejects.toThrow(/origin push URL .*does not name/i);
    expect(reads).toBe(1);
    expect(f.sees('push')).toHaveLength(0);
  });
  it('refuses a dry run too, without printing userinfo', async () => {
    const f = pushFixture({ fetch: ['https://u:s3cret@github.com/someone/hadron-server.git'], push: [good] });
    const e = await pushTrain({ ...f.options }).catch((x: Error) => x);
    expect(String((e as Error).message)).toMatch(/origin .*does not name/i);
    expect(String((e as Error).message)).not.toMatch(/s3cret/);
  });
});
