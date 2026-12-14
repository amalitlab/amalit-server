/**
 * #6044: scripts/merge-train.md states the merge-train operator contract. The facts it quotes from the code (the
 * command lines, the scratch limits, the receipt files, the blocked window, the DROP reasons) are pinned here, so a
 * change to the code that leaves the document behind fails.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';
// @ts-expect-error plain .mjs module
import { TEST_STATE_FILE } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import { PUSH_STATE_FILE, pushTrain } from './merge-train-push.mjs';

const doc = readFileSync(new URL('./merge-train.md', import.meta.url), 'utf8');
const commandBlock = (() => {
  const m = /## The commands\n\n```\n([\s\S]*?)\n```/.exec(doc);
  if (!m) throw new Error('scripts/merge-train.md has no command block under "## The commands"');
  return m[1].split('\n');
})();
/** A usage line, with the TMPDIR prefix and optional parts removed, as a sequence of words. */
const words = (line: string) => line.replace(/^\s*(historical:\s*)?/, '').replace(/^TMPDIR=<[^>]*> /, '').trim().split(/\s+/);

describe('#6044 merge-train operator document', () => {
  it('lists every command USAGE lists, with exactly its arguments', () => {
    const usage = (train.USAGE as string).replace(/^usage: /, '').split('\n').map((l) => l.trim());
    const expected = usage.map((l) => (l.startsWith('historical: build') ? l.replace('historical: build', 'node scripts/merge-train.mjs build') : l));
    // The one word the document adds: USAGE folds [--json] into the live build line above the historical one, and the
    // parser (`if (a === '--json') opts.json = true`, any command) accepts it on the historical form too.
    const documentedExtras: Record<string, string[]> = { 'node scripts/merge-train.mjs build <n>... --historical --base <commit> --no-push': ['[--json]'] };
    const docLines = commandBlock.map(words).map((w) => w.join(' '));
    for (const line of expected) {
      const want = [...words(line), ...(documentedExtras[line] ?? [])].join(' ');
      expect(docLines, `no command line in scripts/merge-train.md is exactly: ${want}`).toContain(want);
    }
    expect(commandBlock.length).toBe(expected.length);
  });

  it('states the scratch limits the code enforces', () => {
    expect(doc).toContain(`longer than ${train.TMPDIR_MAX_BYTES} bytes`);
    expect(doc).toContain(`at most ${train.SOCKET_PATH_MAX_BYTES} bytes`);
    expect(doc).toContain(`The ${train.TMPDIR_MAX_BYTES} leaves room for`);
  });

  it('names the receipt files and the lock the scripts write', () => {
    for (const f of [train.BUILD_STATE_FILE, TEST_STATE_FILE, PUSH_STATE_FILE, 'merge-train-test.lock']) expect(doc).toContain(`\`${f}\``);
  });

  it('states the blocked push window and the train cap', () => {
    expect(doc).toContain(`UTC :${train.BLOCKED_WINDOW.fromMinute} to :${train.BLOCKED_WINDOW.toMinute}`);
    expect(doc).toContain(`at most ${train.TRAIN_CAP})`);
  });

  it('documents every DROP reason at its definition', () => {
    const src = readFileSync(new URL('./merge-train.mjs', import.meta.url), 'utf8');
    const block = /export const DROP = Object\.freeze\(\{\n([\s\S]*?)\n\}\);/.exec(src)?.[1] ?? '';
    for (const key of Object.keys(train.DROP)) {
      expect(new RegExp(`\\*/\\n\\s*${key}: '${key}',`).test(block), `DROP.${key} has no JSDoc`).toBe(true);
    }
  });
});

describe('#6044: push refuses a historical or diagnostic build receipt before anything else', () => {
  const roots: string[] = [];
  afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
  const base = 'a'.repeat(40), head = 'b'.repeat(40), prHead = 'c'.repeat(40);

  // With the result present and green, and with it absent: either way the build receipt's flag is the refusal, so the
  // flag check precedes the result read (a result read first would say 'test result missing or unreadable').
  it.each([
    ['historical', 'no-push', true], ['historical', 'push', true], ['historical', 'verify-only', true],
    ['diagnostic', 'no-push', true], ['diagnostic', 'push', true], ['diagnostic', 'verify-only', true],
    ['historical', 'push', false], ['diagnostic', 'verify-only', false],
  ])('%s: true in the build receipt is refused under --%s (result present: %s)', async (flag, mode, withResult) => {
    const dir = mkdtempSync(join(tmpdir(), 'mt6044-')); roots.push(dir);
    const state = { repo: 'hadron-memory/hadron-server', base, head, worktree: dir, historical: false, diagnostic: false,
      merged: [{ number: 42, head: prHead, ref: 'worker/feature', commit: head }], dropped: [], [flag]: true };
    // The result alone would pass assertGreenResult: only the build receipt carries the flag.
    const result = { version: 1, repo: state.repo, baseMain: base, batchHead: head, historical: false, diagnostic: false, suite: 'PASS',
      wallSeconds: 10, failures: [], flaky: [], reason: null, maxWorkers: 12, testSlot: false, prs: [{ number: 42, head: prHead }], dropped: [] };
    writeFileSync(join(dir, train.BUILD_STATE_FILE), JSON.stringify(state));
    if (withResult) writeFileSync(join(dir, TEST_STATE_FILE), JSON.stringify(result));
    // Only the git-dir lookup is answered: any later command (a head check, a fetch, a push, a GitHub read) fails the pin.
    const run = vi.fn((cmd: string, args: string[]) => {
      if (cmd === 'git' && args[2] === 'rev-parse' && args[3] === '--absolute-git-dir') return { code: 0, stdout: dir, stderr: '' };
      throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
    });
    const checkReady = vi.fn();
    await expect(pushTrain({ worktree: dir, operator: 'Operator', push: mode === 'push', verifyOnly: mode === 'verify-only', run, checkReady,
      now: () => new Date('2026-12-03T08:28:00Z'), wait: vi.fn(async () => {}) })).rejects.toThrow('historical/diagnostic batches cannot be pushed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(checkReady).not.toHaveBeenCalled();
    expect(existsSync(join(dir, PUSH_STATE_FILE))).toBe(false);
    expect(existsSync(join(dir, 'merge-train-test.lock'))).toBe(false);
  });
});

describe('#6044: a build receipt without both mode flags as booleans is refused (readBuildState)', () => {
  const roots: string[] = [];
  afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
  it.each([
    ['historical missing', (s: Record<string, unknown>) => { delete s.historical; }],
    ['diagnostic missing', (s: Record<string, unknown>) => { delete s.diagnostic; }],
    ['historical not a boolean', (s: Record<string, unknown>) => { s.historical = 'false'; }],
    ['diagnostic not a boolean', (s: Record<string, unknown>) => { s.diagnostic = 0; }],
  ])('%s: push refuses before any further command', async (_label, mutate) => {
    const dir = mkdtempSync(join(tmpdir(), 'mt6044m-')); roots.push(dir);
    const state: Record<string, unknown> = { repo: 'hadron-memory/hadron-server', base: 'a'.repeat(40), head: 'b'.repeat(40), worktree: dir,
      historical: false, diagnostic: false, merged: [{ number: 42, head: 'c'.repeat(40), ref: 'worker/feature', commit: 'b'.repeat(40) }], dropped: [] };
    mutate(state);
    writeFileSync(join(dir, train.BUILD_STATE_FILE), JSON.stringify(state));
    const run = vi.fn((cmd: string, args: string[]) => {
      if (cmd === 'git' && args[2] === 'rev-parse' && args[3] === '--absolute-git-dir') return { code: 0, stdout: dir, stderr: '' };
      throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
    });
    await expect(pushTrain({ worktree: dir, operator: 'Operator', push: true, run, checkReady: vi.fn(),
      now: () => new Date('2026-12-03T08:28:00Z'), wait: vi.fn(async () => {}) })).rejects.toThrow('build receipt is incomplete or invalid');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
