/**
 * hadron-server#6651: `merge-train build` names every hold code when it drops a PR as NOT_READY, and reads again only a
 * PR whose sole hold is MERGEABILITY_UNKNOWN.
 *
 * Seen 2026-12-15, train 54: `dropped: #6471 NOT_READY: PR is not eligible at build time`, and 23 minutes later
 * `merge-train list --pr 6471` answered ELIGIBLE at the same head. What held it was not recorded.
 *
 * The rule (the CHECKED issue body):
 * - the drop line names every hold code and its detail, as `list` prints them;
 * - a PR whose only hold code is MERGEABILITY_UNKNOWN (GitHub still computing) is read again, a bounded number of times,
 *   before it is dropped; no other code is read again, DATA_UNAVAILABLE included (its failed reads were already retried
 *   inside `list`, by `retryingReads`, and it also covers holds a new read does not clear, such as the file cap);
 * - the head is compared again after the last read: a head that moved during the wait drops the PR as HEAD_MOVED;
 * - a PR that is really held is still dropped; nothing becomes eligible by default.
 *
 * Real `git` against a throwaway origin (as merge-train5904.test.ts does); `gh` and the readiness check are scripted, and
 * `wait` is a spy, so no case sleeps.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'hadron-memory/hadron-server';

vi.setConfig({ testTimeout: 120_000 });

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
      root = mkdtempSync(join(dir, 'mt6651-'));
      return;
    } catch { /* try the next scratch root */ }
  }
  throw new Error('test needs a short disk-backed temporary or home directory');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

interface Fixture { clone: string; tmp: string; heads: Record<number, string> }

/** origin/main has a.txt; PR 1 adds b.txt, PR 2 adds c.txt, each published as refs/pull/<n>/head. */
function fixture(): Fixture {
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  const tmp = join(root, 't');
  mkdirSync(tmp);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  spawnSync('git', ['init', '-q', '-b', 'main', seed]);
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'base');
  const base = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', 'origin', 'main');
  const heads: Record<number, string> = {};
  for (const [n, file] of [[1, 'b.txt'], [2, 'c.txt']] as const) {
    git(seed, 'switch', '-q', '-c', `pr${n}`, base);
    writeFileSync(join(seed, file), `${n}\n`);
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', `pr ${n}`);
    heads[n] = git(seed, 'rev-parse', 'HEAD');
    git(seed, 'push', '-q', 'origin', `HEAD:refs/pull/${n}/head`);
  }
  spawnSync('git', ['clone', '-q', origin, clone]);
  return { clone, tmp, heads };
}

/** Real git; `gh` answers each PR's head label and SHA from the fixture; the origin URL reads as the repo's. */
function runner(fx: Fixture) {
  return (cmd: string, args: string[]) => {
    if (cmd === 'gh') {
      const n = Number(/pulls\/(\d+)$/.exec(args[1] ?? '')?.[1]);
      return { code: 0, stdout: JSON.stringify({ label: `hadron-memory:topic/pr-${n}`, head: fx.heads[n] }), stderr: '' };
    }
    if (cmd === 'git' && args[2] === 'remote' && args[3] === 'get-url') return { code: 0, stdout: `https://github.com/${REPO}.git\n`, stderr: '' };
    return train.spawnRunner(cmd, args);
  };
}

type Reason = { code: string; detail: string };
type Row = { status: string; head: string | null; reasons: Reason[] };

const UNKNOWN: Reason = { code: 'MERGEABILITY_UNKNOWN', detail: 'mergeable_state is unknown: ask again' };
const NOT_CLEAN: Reason = { code: 'NOT_CLEAN', detail: 'mergeable_state is blocked' };
const NO_READY_CALL: Reason = { code: 'NO_READY_CALL', detail: 'no pr.ready event at 1234abcd' };
const DATA: Reason = { code: 'DATA_UNAVAILABLE', detail: 'hadron team task list exited 7 (transport error after 3 tries; run again)' };

const held = (head: string, ...reasons: Reason[]): Row => ({ status: 'HELD', head, reasons });
const eligible = (head: string): Row => ({ status: 'ELIGIBLE', head, reasons: [] });

/**
 * `build` of PR 1 alone with `checkReady` answering `reads(fx)` in turn (the last answer repeats), and `wait` a spy.
 */
function buildWith(fx: Fixture, reads: (fx: Fixture) => Row[]) {
  const answers = reads(fx);
  let i = 0;
  const checkReady = vi.fn(() => answers[Math.min(i++, answers.length - 1)]);
  const wait = vi.fn();
  const out = train.build(runner(fx), { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, prs: [train.parsePrSpec('1')], operator: 'test', checkReady, wait });
  return { out, checkReady, wait, drop: out.dropped[0] as { number: number; reason: string; detail: string } | undefined };
}

describe('#6651 the drop line names every hold', () => {
  it('a PR held for two reasons is dropped NOT_READY at once, and the line names both codes and details', () => {
    const fx = fixture();
    const { out, drop, checkReady, wait } = buildWith(fx, (f) => [held(f.heads[1], NOT_CLEAN, NO_READY_CALL)]);
    expect(out.merged).toEqual([]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toContain(`NOT_CLEAN: ${NOT_CLEAN.detail}`);
    expect(drop!.detail).toContain(`NO_READY_CALL: ${NO_READY_CALL.detail}`);
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('a held answer that gives no reason still drops the PR, and says no reason was given', () => {
    const fx = fixture();
    const { drop, wait } = buildWith(fx, (f) => [{ status: 'HELD', head: f.heads[1], reasons: [] }]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toMatch(/no reason/);
    expect(wait).not.toHaveBeenCalled();
  });
});

describe('#6651 MERGEABILITY_UNKNOWN alone is read again, a bounded number of times', () => {
  it('the bound is a small positive number of re-reads with a fixed wait', () => {
    expect(Number.isInteger(train.MERGEABILITY_REREADS)).toBe(true);
    expect(train.MERGEABILITY_REREADS).toBeGreaterThan(0);
    expect(train.MERGEABILITY_REREADS).toBeLessThanOrEqual(10);
    expect(train.MERGEABILITY_REREAD_WAIT_MS).toBeGreaterThan(0);
  });

  it('UNKNOWN on the first read and ELIGIBLE on the next keeps the PR in the train', () => {
    const fx = fixture();
    const { out, checkReady, wait } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN), eligible(f.heads[1])]);
    expect(out.dropped).toEqual([]);
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1]);
    expect(checkReady).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(train.MERGEABILITY_REREAD_WAIT_MS);
  });

  it('UNKNOWN to the last read drops the PR after the bound, naming the code', () => {
    const fx = fixture();
    const { out, drop, checkReady, wait } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN)]);
    expect(out.merged).toEqual([]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toContain(`MERGEABILITY_UNKNOWN: ${UNKNOWN.detail}`);
    expect(drop!.detail).toContain(`${train.MERGEABILITY_REREADS} re-read`);
    expect(checkReady).toHaveBeenCalledTimes(1 + train.MERGEABILITY_REREADS);
    expect(wait).toHaveBeenCalledTimes(train.MERGEABILITY_REREADS);
  });

  it('UNKNOWN that turns into a real hold on a re-read stops reading and names the new hold', () => {
    const fx = fixture();
    const { drop, checkReady } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN), held(f.heads[1], NOT_CLEAN), eligible(f.heads[1])]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toContain(`NOT_CLEAN: ${NOT_CLEAN.detail}`);
    expect(checkReady).toHaveBeenCalledTimes(2);
  });

  it('a readiness check that fails on a re-read drops the PR as readiness unavailable', () => {
    const fx = fixture();
    let i = 0;
    const checkReady = vi.fn(() => { if (i++ === 0) return held(fx.heads[1], UNKNOWN); throw new Error('hadron exited 7'); });
    const out = train.build(runner(fx), { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, prs: [train.parsePrSpec('1')], operator: 'test', checkReady, wait: vi.fn() });
    expect(out.merged).toEqual([]);
    expect(out.dropped).toEqual([expect.objectContaining({ number: 1, reason: 'NOT_READY', detail: expect.stringContaining('readiness unavailable: hadron exited 7') })]);
  });
});

describe('#6651 every other code drops at once', () => {
  it('UNKNOWN together with a real hold drops without waiting and names both codes', () => {
    const fx = fixture();
    const { drop, checkReady, wait } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN, NOT_CLEAN), eligible(f.heads[1])]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toContain('MERGEABILITY_UNKNOWN');
    expect(drop!.detail).toContain(`NOT_CLEAN: ${NOT_CLEAN.detail}`);
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('DATA_UNAVAILABLE alone drops without an outer re-read and names the code and its detail', () => {
    const fx = fixture();
    const { drop, checkReady, wait } = buildWith(fx, (f) => [held(f.heads[1], DATA), eligible(f.heads[1])]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toContain(`DATA_UNAVAILABLE: ${DATA.detail}`);
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });
});

describe('#6651 the head is compared after the last read', () => {
  it('a head that moves during the wait drops the PR as HEAD_MOVED, even when the new head reads ELIGIBLE', () => {
    const fx = fixture();
    const moved = 'f'.repeat(40);
    const { out, drop } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN), eligible(moved)]);
    expect(out.merged).toEqual([]);
    expect(drop).toMatchObject({ number: 1, reason: 'HEAD_MOVED' });
    expect(drop!.detail).toContain('ffffffff');
  });

  it('a head that moves while mergeability is still unknown stops the wait and drops HEAD_MOVED', () => {
    const fx = fixture();
    const moved = 'e'.repeat(40);
    const { drop, checkReady } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN), held(moved, UNKNOWN)]);
    expect(drop).toMatchObject({ number: 1, reason: 'HEAD_MOVED' });
    expect(checkReady).toHaveBeenCalledTimes(2);
  });

  it('the rest of the batch continues after a drop', () => {
    const fx = fixture();
    const answers: Record<number, Row[]> = { 1: [held(fx.heads[1], NOT_CLEAN)], 2: [held(fx.heads[2], UNKNOWN), eligible(fx.heads[2])] };
    const seen: Record<number, number> = { 1: 0, 2: 0 };
    const checkReady = (_r: unknown, _repo: string, n: number) => answers[n][Math.min(seen[n]++, answers[n].length - 1)];
    const out = train.build(runner(fx), { repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, prs: [1, 2].map((n) => train.parsePrSpec(String(n))), operator: 'test', checkReady, wait: vi.fn() });
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([2]);
    expect(out.dropped).toEqual([expect.objectContaining({ number: 1, reason: 'NOT_READY', detail: expect.stringContaining('NOT_CLEAN') })]);
  });
});
