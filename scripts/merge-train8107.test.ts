/**
 * #8107 (the #8083 P3s, items 10-12): the clean-tree guard refuses a tree that has submodules, and the boundary's own git
 * runs like every git of the train. The /home pin of item 10 is in merge-train5976-boundary.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { establishBoundary, verifyBuiltHead } from './merge-train-test.mjs';

const HEAD = 'a'.repeat(40);
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mt8107-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A runner that reports `HEAD`, a clean status and the given `git ls-tree -r HEAD` listing for the worktree. */
const cleanRunner = (tree = `100644 blob ${'b'.repeat(40)}\tREADME.md\n`) => async (_cmd: string, args: string[]) =>
  ({ code: 0, stdout: args.includes('rev-parse') ? `${HEAD}\n` : args.includes('ls-tree') ? tree : '', stderr: '' });

describe('#8107 item 11: the clean-tree guard does not enter submodules, so a tree with submodules is refused', () => {
  // A gitlink (mode 160000) needs no .gitmodules, and a directory at its path with its own .git is skipped by
  // `status --ignore-submodules=all`: the tree itself is what has to be asked (the BLIND seat's F1).
  it('refuses a tree that holds a gitlink even with no .gitmodules, and still passes a tree of plain files', async () => {
    const batch = { worktree: root, head: HEAD };
    expect(await verifyBuiltHead(batch, cleanRunner(`100644 blob ${'b'.repeat(40)}\tREADME.md\n`))).toBe(true);
    expect(await verifyBuiltHead(batch, cleanRunner(`100644 blob ${'b'.repeat(40)}\tREADME.md\n160000 commit ${'c'.repeat(40)}\tvendor/x\n`))).toBe(false);
  });
  it('refuses a tree whose listing cannot be read', async () => {
    const run = async (_c: string, args: string[]) => (args.includes('ls-tree') ? { code: 128, stdout: '', stderr: '' } : { code: 0, stdout: args.includes('rev-parse') ? `${HEAD}\n` : '', stderr: '' });
    expect(await verifyBuiltHead({ worktree: root, head: HEAD }, run)).toBe(false);
  });

  it('refuses a worktree that has a .gitmodules, even when the status is clean; a worktree without one still passes', async () => {
    const batch = { worktree: root, head: HEAD };
    expect(await verifyBuiltHead(batch, cleanRunner())).toBe(true);
    writeFileSync(join(root, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x.git\n');
    expect(await verifyBuiltHead(batch, cleanRunner())).toBe(false);
  });
});

describe('#8107 item 12: the boundary\'s git runs with the train\'s configuration', () => {
  it('rev-parse of the git directory carries core.fsmonitor=false and core.untrackedCache=false as command-line configuration', () => {
    const seen: Array<Record<string, string>> = [];
    const seen2: string[] = [];
    const run = (cmd: string, _args: string[], opts: { env?: Record<string, string> }) => { seen2.push(cmd); seen.push(opts.env ?? {}); return { status: 1, stdout: '' }; };
    mkdirSync(join(root, 'run'));
    // The environment is the caller's `from`, not the process's: one setting of its own, counted by GIT_CONFIG_COUNT.
    const from = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'caller' };
    establishBoundary({ worktree: root, runDir: join(root, 'run'), bwrap: process.execPath, from, run });
    expect(seen2).toEqual(['git']);
    const env = seen[0];
    const n = Number(env.GIT_CONFIG_COUNT);
    const pairs = Array.from({ length: n }, (_, i) => `${env[`GIT_CONFIG_KEY_${i}`]}=${env[`GIT_CONFIG_VALUE_${i}`]}`);
    expect(pairs).toEqual(['user.name=caller', 'core.fsmonitor=false', 'core.untrackedCache=false']);
  });
});
