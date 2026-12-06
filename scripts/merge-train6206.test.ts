/** #6206: a `test` after the batch was pushed must leave the green result intact (record and push --verify-only need it). */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { testCommand } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import { PUSH_STATE_FILE } from './merge-train-push.mjs';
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
      expect(f.err).toHaveBeenCalledWith(expect.stringMatching(/already pushed/i));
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
