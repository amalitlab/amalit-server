/** #6206: a `test` after the batch was pushed must leave the green result intact (record and push --verify-only need it). */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { testCommand } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import { PUSH_STATE_FILE as PUSH_FILE_VIA_PUSH, PUSH_ATTEMPT_FILE as ATTEMPT_FILE_VIA_PUSH, pushTrain } from './merge-train-push.mjs';
// @ts-expect-error plain .mjs module
import { PUSH_STATE_FILE, PUSH_ATTEMPT_FILE } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import { recordInputs } from './merge-train.mjs';

const repo = 'amalitlab/hadron-server';
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const merged = [1, 2].map((n) => ({ number: n, head: String(n).repeat(40), ref: `w/p${n}`, commit: 'c'.repeat(40) }));
const prs = merged.map(({ number, head: h }) => ({ number, head: h }));
const green = { version: 1, repo, baseMain: base, batchHead: head, historical: false, diagnostic: false, suite: 'PASS', failures: [], reason: null, wallSeconds: 12, maxWorkers: 12, testSlot: false, prs, dropped: [] };
const receipt = { version: 1, repo, baseMain: base, batchHead: head, pushedAt: '2026-01-01T00:00:00Z', verified: true, prs };

function fixture(opts: { receipt?: unknown } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mt6206-'));
  const worktree = join(root, 'worktree'), gitDir = join(root, 'git');
  mkdirSync(worktree); mkdirSync(gitDir);
  writeFileSync(join(gitDir, 'merge-train-build.json'), JSON.stringify({ repo, base, head, worktree, historical: false, diagnostic: false, merged, dropped: [] }));
  writeFileSync(join(gitDir, 'merge-train-test.json'), `${JSON.stringify(green, null, 2)}\n`);
  if (opts.receipt !== undefined) writeFileSync(join(gitDir, PUSH_STATE_FILE), JSON.stringify(opts.receipt));
  const git = vi.fn((_c: string, args: string[]) => ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDir}\n` : args.includes('HEAD') ? `${head}\n` : '' }));
  // After the push the PRs are merged: they no longer read ELIGIBLE.
  const train = { BUILD_STATE_FILE: 'merge-train-build.json', spawnRunner: git, checkTmpdir: vi.fn(),
    list: vi.fn(() => [{ status: 'MERGED', head: merged[0].head }]), build: vi.fn() };
  const commandRunner = vi.fn();
  const out = vi.fn(), err = vi.fn();
  const result = () => readFileSync(join(gitDir, 'merge-train-test.json'), 'utf8');
  return { root, worktree, gitDir, train, commandRunner, out, err, result, close: () => rmSync(root, { recursive: true, force: true }) };
}

describe('#6206 test after the push', () => {
  it('the receipt and marker file names are defined once: the push code re-exports the same values', () => {
    expect(PUSH_STATE_FILE).toBe('merge-train-push.json');
    expect(PUSH_FILE_VIA_PUSH).toBe(PUSH_STATE_FILE);
    expect(PUSH_ATTEMPT_FILE).toBe('merge-train-push-attempt.json');
    expect(ATTEMPT_FILE_VIA_PUSH).toBe(PUSH_ATTEMPT_FILE);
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
  it.each([
    ['a corrupt receipt', PUSH_STATE_FILE, '{not json'],
    ['a corrupt attempt marker', PUSH_ATTEMPT_FILE, '{not json'],
    ['a receipt that is not an object', PUSH_STATE_FILE, '42'],
    ['an attempt marker that is null', PUSH_ATTEMPT_FILE, 'null'],
    ['an array receipt', PUSH_STATE_FILE, '[]'],
    ['an empty object marker', PUSH_ATTEMPT_FILE, '{}'],
    ['a marker with a non-string head', PUSH_ATTEMPT_FILE, JSON.stringify({ repo, batchHead: 7 })],
    ['a receipt with no identity', PUSH_STATE_FILE, JSON.stringify({ verified: true })],
  ])('%s fails closed: the result is left untouched for an operator to inspect', async (_name, file, text) => {
    const f = fixture(); try {
      writeFileSync(join(f.gitDir, file), text);
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/merge-train-push.*cannot be used as a record \(.+\).*unknown whether this batch was pushed.*keep a copy.*verify-only/i));
      expect(f.err).not.toHaveBeenCalledWith(expect.stringMatching(/attempted or finished/i));
    } finally { f.close(); }
  });
  it('an unreadable receipt (a directory where the file should be) fails closed too', async () => {
    const f = fixture(); try {
      mkdirSync(join(f.gitDir, PUSH_STATE_FILE));
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/merge-train-push\.json in this git directory cannot be used as a record \(read error EISDIR/i));
    } finally { f.close(); }
  });
});

describe('#6206 a push attempted without a verified receipt', () => {
  const attempt = { version: 1, repo, batchHead: head, pushedAt: '2026-01-01T00:00:00Z' };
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
      // What the push command itself sees on disk: the attempt marker must already be there, the old receipt already gone.
      const readAt = () => ({ marker: existsSync(join(f.gitDir, PUSH_ATTEMPT_FILE)) ? JSON.parse(readFileSync(join(f.gitDir, PUSH_ATTEMPT_FILE), 'utf8')) : null, receipt: existsSync(join(f.gitDir, PUSH_STATE_FILE)), lock: existsSync(join(f.gitDir, 'merge-train-test.lock')) });
      let atPush: ReturnType<typeof readAt> | null = null;
      const run = vi.fn((cmd: string, args: string[]) => {
        const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
        if (cmd === 'git') {
          const a = args.slice(2);
          if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(f.gitDir);
          if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
          if (a[0] === 'rev-parse') return ok(main);
          if (a[0] === 'status' || a[0] === 'ls-tree') return ok('');
          if (a[0] === 'fetch') return ok();
          if (a[0] === 'remote' && a[1] === 'get-url') return ok('https://github.com/amalitlab/hadron-server.git\n'); // #6208
          if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
          if (a[0] === 'push') { atPush = readAt(); main = head; return ok(); }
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
      expect(atPush).toMatchObject({ marker: { version: 1, repo, batchHead: head }, receipt: false, lock: true });
      expect(existsSync(join(f.gitDir, PUSH_STATE_FILE))).toBe(false);
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/attempted or finished/i));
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
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/attempted or finished/i));
      expect(existsSync(join(f.gitDir, 'merge-train-test.lock'))).toBe(false);
    } finally { f.close(); }
  });
});

describe('#6206 the attempt marker is written at the push boundary and only there', () => {
  it('a dry run (no --push) writes no marker, so a never-pushed batch can still be retested', async () => {
    const f = fixture(); try {
      const one = [{ number: 1, head: merged[0].head, ref: 'w/p1', commit: head }];
      writeFileSync(join(f.gitDir, 'merge-train-build.json'), JSON.stringify({ repo, base, head, worktree: f.worktree, historical: false, diagnostic: false, merged: one, dropped: [] }));
      writeFileSync(join(f.gitDir, 'merge-train-test.json'), JSON.stringify({ ...green, failures: [], flaky: [], prs: [{ number: 1, head: merged[0].head }] }));
      const run = vi.fn((cmd: string, args: string[]) => {
        const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
        if (cmd === 'git') {
          const a = args.slice(2);
          if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(f.gitDir);
          if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
          if (a[0] === 'rev-parse') return ok(base);
          if (a[0] === 'status' || a[0] === 'ls-tree') return ok('');
          if (a[0] === 'fetch') return ok();
          if (a[0] === 'remote' && a[1] === 'get-url') return ok('https://github.com/amalitlab/hadron-server.git\n'); // #6208
          if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
        }
        if (cmd === 'gh' && args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
        throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
      });
      const record = await pushTrain({ worktree: f.worktree, operator: 'Operator', run, now: () => new Date('2026-12-03T08:28:00Z'), wait: vi.fn(async () => {}),
        checkReady: () => ({ number: 1, status: 'ELIGIBLE', head: merged[0].head, migration: false, receipt: null, reasons: [] }) });
      expect(record.status).toBe('DRY_RUN');
      expect(run.mock.calls.some(([c, a]) => c === 'git' && (a as string[])[2] === 'push')).toBe(false);
      expect(existsSync(join(f.gitDir, PUSH_ATTEMPT_FILE))).toBe(false);
    } finally { f.close(); }
  });
  it('a push that fails and is unconfirmed leaves the marker, and a test then keeps the green result', async () => {
    const f = fixture(); try {
      const one = [{ number: 1, head: merged[0].head, ref: 'w/p1', commit: head }];
      writeFileSync(join(f.gitDir, 'merge-train-build.json'), JSON.stringify({ repo, base, head, worktree: f.worktree, historical: false, diagnostic: false, merged: one, dropped: [] }));
      writeFileSync(join(f.gitDir, 'merge-train-test.json'), JSON.stringify({ ...green, failures: [], flaky: [], prs: [{ number: 1, head: merged[0].head }] }));
      const run = vi.fn((cmd: string, args: string[]) => {
        const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
        if (cmd === 'git') {
          const a = args.slice(2);
          if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(f.gitDir);
          if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(head);
          if (a[0] === 'rev-parse') return ok(base);
          if (a[0] === 'status' || a[0] === 'ls-tree') return ok('');
          if (a[0] === 'fetch') return ok();
          if (a[0] === 'remote' && a[1] === 'get-url') return ok('https://github.com/amalitlab/hadron-server.git\n'); // #6208
          if (a[0] === 'push') return { code: 1, stdout: '', stderr: 'rejected' };
          if (a[0] === 'merge-base') return a[2] === head && a[3] === base ? { code: 1, stdout: '', stderr: '' } : ok();
        }
        if (cmd === 'gh' && args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } } } } } }));
        throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
      });
      await expect(pushTrain({ worktree: f.worktree, operator: 'Operator', push: true, run, now: () => new Date('2026-12-03T08:28:00Z'), wait: vi.fn(async () => {}),
        checkReady: () => ({ number: 1, status: 'ELIGIBLE', head: merged[0].head, migration: false, receipt: null, reasons: [] }) })).rejects.toThrow(/PUSH NOT PUBLISHED/);
      expect(JSON.parse(readFileSync(join(f.gitDir, PUSH_ATTEMPT_FILE), 'utf8'))).toMatchObject({ repo, batchHead: head });
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/attempted or finished/i));
    } finally { f.close(); }
  });
});

describe('#6206 one damaged file and one naming this batch', () => {
  const run = async (damagedFile: string, goodFile: string, good: unknown) => {
    const f = fixture(); try {
      writeFileSync(join(f.gitDir, damagedFile), '{not json');
      writeFileSync(join(f.gitDir, goodFile), JSON.stringify(good));
      const before = f.result();
      expect(await testCommand({ worktree: f.worktree, operator: 'Maren', tmpdir: f.root, train: f.train, commandRunner: f.commandRunner, out: f.out, err: f.err })).toBe(1);
      expect(f.result()).toBe(before);
      return f.err.mock.calls.map((c) => String(c[0])).join(' ');
    } finally { f.close(); }
  };
  it('a damaged receipt and a marker naming this batch report the push, whichever file is damaged', async () => {
    const marker = { version: 1, repo, batchHead: head, pushedAt: '2026-01-01T00:00:00Z' };
    expect(await run(PUSH_STATE_FILE, PUSH_ATTEMPT_FILE, marker)).toMatch(/attempted or finished/i);
    expect(await run(PUSH_ATTEMPT_FILE, PUSH_STATE_FILE, receipt)).toMatch(/attempted or finished/i);
  });
});
