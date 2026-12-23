/**
 * amalit-server#8136 (from the BLIND seat on #8112): (1) a bisect that names a culprit says its blame is a hint, to be rerun alone;
 * (2) a CI gate fails on a tree with a gitlink (mode 160000) and passes on one without.
 * Red on main: the culprit has no `note`, and there is no script and no workflow.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error — plain .mjs module without declarations
import { testTrain, BISECT_CULPRIT_NOTE } from './merge-train-test.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SENTENCE = "One PR's blame here is a hint, not a proof: rerun that PR alone before dropping it.";

type Pr = { number: number };
const batch = {
  repo: 'amalitlab/amalit-server', base: 'a'.repeat(40), head: 'b'.repeat(40), worktree: '/disk/train', historical: false, diagnostic: false,
  merged: [1, 2, 3].map((n) => ({ number: n, head: String(n).repeat(40), ref: `w/p${n}`, commit: 'c'.repeat(40) })), dropped: [],
};
const rebuild = vi.fn(async (prs: Pr[]) => ({ ...batch, merged: prs }));
const A = { file: 'src/a.test.ts', tests: ['a breaks'] };
const suite = (breaks: (n: number[]) => boolean) => async (b: { merged: Pr[] }, files: string[] | null) => {
  const failing = breaks(b.merged.map((p) => p.number)) && (!files || files.includes(A.file));
  return failing ? { status: 'FAIL', failures: [A], executed: [A] } : { status: 'PASS', failures: [], executed: (files ?? []).map((f) => ({ file: f, tests: ['ran'] })) };
};

describe('#8136 (1): the bisect culprit carries the caveat', () => {
  it('the result that names a culprit carries the sentence, and the sentence is pinned', async () => {
    const result = await testTrain(batch, { runSuite: suite((n) => n.includes(2)), rebuild });
    expect(result.culprit?.number).toBe(2);
    expect(BISECT_CULPRIT_NOTE).toBe(SENTENCE);
    expect(result.culprit.note).toBe(SENTENCE);
  });
  it('the printed JSON of the result names it, so the operator reads it beside the PR number', async () => {
    const result = await testTrain(batch, { runSuite: suite((n) => n.includes(3)), rebuild });
    expect(JSON.stringify(result, null, 2)).toContain(SENTENCE);
  });
  it('a result with no culprit carries no caveat', async () => {
    const result = await testTrain(batch, { runSuite: suite(() => false), rebuild });
    expect(result.culprit).toBeNull();
    expect(JSON.stringify(result)).not.toContain('hint, not a proof');
  });
});

const SCRIPT = join(ROOT, 'scripts/check-no-gitlinks.sh');
const WORKFLOW = join(ROOT, '.github/workflows/no-gitlinks.yml');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}
function repo(withGitlink: boolean): string {
  const d = mkdtempSync(join(tmpdir(), 'gl8136-'));
  dirs.push(d);
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 't@example.invalid');
  git(d, 'config', 'user.name', 't');
  mkdirSync(join(d, 'src'), { recursive: true });
  writeFileSync(join(d, 'src/a.ts'), 'export {};\n');
  git(d, 'add', '-A');
  if (withGitlink) git(d, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/sub`);
  git(d, 'commit', '-q', '-m', 'fixture');
  return d;
}
const run = (cwd: string) => spawnSync('bash', [SCRIPT], { cwd, encoding: 'utf8' });

describe('#8136 (2): the gitlink gate', () => {
  it('fails (exit 1) on a tree with a gitlink and names its path', () => {
    const r = run(repo(true));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('vendor/sub');
  });
  it('passes (exit 0) on a tree without one', () => {
    expect(run(repo(false)).status).toBe(0);
  });
  it('exits 2 outside a git work tree: it never passes by default', () => {
    const d = mkdtempSync(join(tmpdir(), 'gl8136-none-'));
    dirs.push(d);
    expect(run(d).status).toBe(2);
  });
  it('passes on this repository (main has no gitlink)', () => {
    expect(run(ROOT).status).toBe(0);
  });
  it('a workflow runs it on pull_request, merge_group and push, read-only and without secrets', () => {
    expect(existsSync(WORKFLOW)).toBe(true);
    const yml = readFileSync(WORKFLOW, 'utf8');
    expect(yml).toMatch(/^on:\n  pull_request:\n  merge_group:\n  push:/m);
    expect(yml).toMatch(/permissions:\n  contents: read/);
    expect(yml).toContain('bash scripts/check-no-gitlinks.sh');
    expect(yml).not.toMatch(/secrets\./);
  });
});
