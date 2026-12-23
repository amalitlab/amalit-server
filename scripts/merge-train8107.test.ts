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

/** A runner that reports `HEAD` and a clean status for the worktree. */
const cleanRunner = () => async (_cmd: string, args: string[]) => ({ code: 0, stdout: args.includes('rev-parse') ? `${HEAD}\n` : '', stderr: '' });

describe('#8107 item 11: the clean-tree guard does not enter submodules, so a tree with submodules is refused', () => {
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
    const run = (_cmd: string, _args: string[], opts: { env?: Record<string, string> }) => { seen.push(opts.env ?? {}); return { status: 1, stdout: '' }; };
    mkdirSync(join(root, 'run'));
    establishBoundary({ worktree: root, runDir: join(root, 'run'), bwrap: '/bin/true', run });
    expect(seen).toHaveLength(1);
    const env = seen[0];
    const pairs = Object.keys(env).filter((k) => k.startsWith('GIT_CONFIG_KEY_')).map((k) => `${env[k]}=${env[k.replace('KEY', 'VALUE')]}`);
    expect(pairs).toEqual(expect.arrayContaining(['core.fsmonitor=false', 'core.untrackedCache=false']));
  });
});
