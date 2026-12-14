/** #6206: a `test` after the batch was pushed must leave the green result intact (record and push --verify-only need it). */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { testCommand } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import { PUSH_STATE_FILE, PUSH_ATTEMPT_FILE, pushTrain } from './merge-train-push.mjs';
// @ts-expect-error plain .mjs module
import { recordInputs } from './merge-train.mjs';

const repo = 'hadron-memory/hadron-server';
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const merged = [1, 2].map((n) => ({ number: n, head: String(n).repeat(40), ref: `w/p${n}`, commit: 'c'.repeat(40) }));
const prs = merged.map(({ number, head: h }) => ({ number, head: h }));
const green = { version: 1, repo, baseMain: base, batchHead: head, historical: false, diagnostic: false, suite: 'PASS', failures: [], reason: null, wallSeconds: 12, maxWorkers: 12, testSlot: false, prs, dropped: [] };
const receipt = { version: 1, repo, baseMain: base, batchHead: head, pushedAt: '2026-01-01T00:00:00Z', verified: true, prs };

function fixture(opts: { receipt?: unknown; listStatus?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mt6206-'));
  const worktree = join(root, 'worktree'), gitDir = join(root, 'git');
  mkdirSync(worktree); mkdirSync(gitDir);
  writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ repo, base, head, worktree, historical: false, diagnostic: false, merged, dropped: [] }));
  writeFileSync(join(gitDir, 'merge-train-test.json'), `${JSON.stringify(green, null, 2)}\n`);
  if (opts.receipt !== undefined) writeFileSync(join(gitDir, PUSH_STATE_FILE), JSON.stringify(opts.receipt));
  const git = vi.fn((_c: string, args: string[]) => ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDir}\n` : args.includes('HEAD') ? `${head}\n` : '' }));
  // After the push the PRs are merged: they no longer read ELIGIBLE.
  const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: git, checkTmpdir: vi.fn(),
    list: vi.fn(() => [{ status: opts.listStatus ?? 'MERGED', head: merged[0].head }]), build: vi.fn() };
  const commandRunner = vi.fn();
  const out = vi.fn(), err = vi.fn();
  const result = () => readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8');
  return { root, worktree, gitDir, train, commandRunner, out, err, result, close: () => rmSync(root, { recursive: true, force: true }) };
}

describe('#6206 test after the push', () => {
  it('the push receipt file name used by testCommand is the push code\'s own', () => {
    expect(PUSH_STATE_FILE).toBe('merge-train-push.json');
  });
  it('leaves the green result byte-identical, runs no suite, refuses with a reason, and record still accepts it', async () => {
    const f = fixture({ receipt }); try {
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.commandRunner).not.toHaveBeenCalled();
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/attempted or finished.*verify-only.*rejected.*rebuild/i));
      expect(f.err).not.toHaveBeenCalledWith(expect.stringMatching(/PRs are merged/i));
      expect(existsSync(join(f.gitDir, 'merge-train-test.lock'))).toBe(false);
      expect(recordInputs(JSON.parse(f.result()), receipt, 'sig').head).toBe(head);
    } finally { f.close(); }
  });
  it.each([
    ['an unverified receipt', { ...receipt, verified: false }],
    ['a receipt for another batch head', { ...receipt, batchHead: 'd'.repeat(40) }],
    ['a receipt for another repository', { ...receipt, repo: 'hadron-memory/other' }],
    ['no receipt', undefined],
  ])('%s is not a pushed batch: the older rule applies and the result is invalidated before any check', async (_name, r) => {
    const f = fixture({ receipt: r }); try {
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(JSON.parse(f.result()).suite).toBe('ERROR');
      expect(f.commandRunner).not.toHaveBeenCalled();
    } finally { f.close(); }
  });
  it('a corrupt receipt file is not a pushed batch either', async () => {
    const f = fixture({ receipt: undefined }); try {
      writeFileSync(join(f.gitDir, PUSH_STATE_FILE), '{not json');
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(JSON.parse(f.result()).suite).toBe('ERROR');
    } finally { f.close(); }
  });
});

describe('#6206 a push attempted without a verified receipt', () => {
  const attempt = { version: 1, repo, batchHead: head, pushedAt: '2026-01-01T00:00:00Z' };
  it('the attempt marker file name used by testCommand is the push code\'s own', () => {
    expect(PUSH_ATTEMPT_FILE).toBe('merge-train-push-attempt.json');
  });
  it('an attempt marker for this batch keeps the result untouched, like a verified receipt', async () => {
    const f = fixture(); try {
      writeFileSync(join(f.gitDir, PUSH_ATTEMPT_FILE), JSON.stringify(attempt));
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/attempted or finished.*rebuild/i));
    } finally { f.close(); }
  });
  it.each([
    ['another head', { ...attempt, batchHead: 'd'.repeat(40) }],
    ['another repository', { ...attempt, repo: 'hadron-memory/other' }],
  ])('an attempt marker for %s does not protect this batch', async (_name, marker) => {
    const f = fixture(); try {
      writeFileSync(join(f.gitDir, PUSH_ATTEMPT_FILE), JSON.stringify(marker));
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(JSON.parse(f.result()).suite).toBe('ERROR');
    } finally { f.close(); }
  });
  it('after a real push whose verification fails (no receipt), a test keeps the green result and --verify-only recovery still works', async () => {
    const f = fixture(); try {
      const prHead = merged[0].head;
      const one = [{ number: 1, head: prHead, ref: 'w/p1', commit: head }];
      writeFileSync(join(f.gitDir, 'merge-train-build.json'), JSON.stringify({ repo, base, head, worktree: f.worktree, historical: false, diagnostic: false, merged: one, dropped: [] }));
      writeFileSync(join(f.gitDir, 'merge-train-test.json'), JSON.stringify({ ...green, failures: [], flaky: [], prs: [{ number: 1, head: prHead }] }));
      let main = base, prMerged = false;
      const run = vi.fn((cmd: string, args: string[]) => {
        const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
        if (cmd === 'git') {
          const a = args.slice(2);
          if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(f.gitDir);
          if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
          if (a[0] === 'rev-parse') return ok(main);
          if (a[0] === 'status') return ok('');
          if (a[0] === 'fetch') return ok();
          if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
          if (a[0] === 'push') { main = head; return ok(); }
        }
        if (cmd === 'gh') {
          if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
          if (args[1]?.includes('/pulls/')) return ok(JSON.stringify({ number: 1, merged: prMerged, head: { sha: prHead }, merge_commit_sha: prMerged ? head : null, merged_at: '2026-12-03T08:28:00Z' }));
        }
        throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
      });
      const options = { worktree: f.worktree, operator: 'Operator', run, now: () => new Date('2026-12-03T08:28:00Z'), wait: vi.fn(async () => {}),
        checkReady: () => ({ number: 1, status: 'ELIGIBLE', head: prHead, migration: false, receipt: null, reasons: [] }) };
      await expect(pushTrain({ ...options, push: true })).rejects.toThrow(/PUSH SUCCEEDED but verification/);
      expect(existsSync(join(f.gitDir, PUSH_STATE_FILE))).toBe(false);
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      prMerged = true;
      const recovered = await pushTrain({ ...options, verifyOnly: true });
      expect(recovered.verified).toBe(true);
    } finally { f.close(); }
  });
});

describe('#6206 a push that finishes between the first read and the lock', () => {
  it('is seen under the lock: the result stays untouched (the marker appears as the lock is taken)', async () => {
    const f = fixture(); try {
      const before = f.result();
      const acquireLock = (dir: string) => {
        // The push ends here: its attempt marker lands after any earlier look, just as the lock is taken.
        writeFileSync(join(f.gitDir, PUSH_ATTEMPT_FILE), JSON.stringify({ version: 1, repo, batchHead: head, pushedAt: '2026-01-01T00:00:00Z' }));
        mkdirSync(dir, { mode: 0o700 });
      };
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err, acquireLock })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.commandRunner).not.toHaveBeenCalled();
      expect(existsSync(join(f.gitDir, 'merge-train-test.lock'))).toBe(false);
    } finally { f.close(); }
  });
});
