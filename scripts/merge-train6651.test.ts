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
 * - the head is compared again after the last read, and on the first (#7215): a head that moved drops the PR as HEAD_MOVED;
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

const REPO = 'amalitlab/hadron-server';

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

/** #7215: a fixture command that fails loudly, so a broken `git init` or `clone` is not read as a test result. */
function must(args: string[]): void {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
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
  must(['init', '-q', '--bare', '-b', 'main', origin]);
  must(['init', '-q', '-b', 'main', seed]);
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
  must(['clone', '-q', origin, clone]);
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
    expect(drop!.detail).toContain(`after ${train.MERGEABILITY_REREADS} re-reads, first read MERGEABILITY_UNKNOWN, ${train.MERGEABILITY_REREAD_WAIT_MS / 1000} s apart`);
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

  it('#7215: the suffix says the first read gave MERGEABILITY_UNKNOWN, so a different last hold is not read as a mergeability hold; one re-read is singular', () => {
    const fx = fixture();
    const { drop } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN), held(f.heads[1], NOT_CLEAN)]);
    expect(drop!.detail).toContain(`NOT_CLEAN: ${NOT_CLEAN.detail}`);
    expect(drop!.detail).toContain(`after 1 re-read, first read MERGEABILITY_UNKNOWN, ${train.MERGEABILITY_REREAD_WAIT_MS / 1000} s apart`);
    expect(drop!.detail).not.toMatch(/re-reads?[^(]*of mergeability/);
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

  it('#7215: a head that differs on the FIRST read drops HEAD_MOVED at once, whatever the hold, with no wait', () => {
    const fx = fixture();
    const moved = 'd'.repeat(40);
    for (const row of [held(moved, UNKNOWN), held(moved, NOT_CLEAN), eligible(moved)]) {
      const { out, drop, checkReady, wait } = buildWith(fx, () => [row]);
      expect(out.merged).toEqual([]);
      expect(drop).toMatchObject({ number: 1, reason: 'HEAD_MOVED' });
      expect(drop!.detail).toContain('dddddddd');
      expect(drop!.detail).not.toContain('after the wait');
      expect(checkReady).toHaveBeenCalledTimes(1);
      expect(wait).not.toHaveBeenCalled();
    }
  });

  it('#7215: a row with no head on the FIRST read is judged by its hold, not as a moved head', () => {
    const fx = fixture();
    const noHead = { status: 'HELD', head: undefined, reasons: [NOT_CLEAN] } as unknown as Row;
    const { drop, wait } = buildWith(fx, () => [noHead]);
    expect(drop).toMatchObject({ number: 1, reason: 'NOT_READY' });
    expect(drop!.detail).toContain(`NOT_CLEAN: ${NOT_CLEAN.detail}`);
    expect(wait).not.toHaveBeenCalled();
  });

  it('#7215: a row with no head AFTER a re-read is HEAD_MOVED, and the line says it was after the wait', () => {
    const fx = fixture();
    const noHead = { status: 'HELD', head: undefined, reasons: [NOT_CLEAN] } as unknown as Row;
    const { drop } = buildWith(fx, (f) => [held(f.heads[1], UNKNOWN), noHead]);
    expect(drop).toMatchObject({ number: 1, reason: 'HEAD_MOVED' });
    expect(drop!.detail).toContain('after the wait');
    expect(drop!.detail).toContain('after 1 re-read, first read MERGEABILITY_UNKNOWN');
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

describe('#7215 the re-read path through the real `list`', () => {
  /** `gh` serves PR 1's `mergeable_state` from `states` in turn (the last repeats); `hadron` answers a ready PR at its head. */
  function realListRun(fx: Fixture, states: string[], head: () => string) {
    const gitRunner = runner(fx);
    let i = 0;
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
    const url = `https://github.com/${REPO}/pull/1`;
    return (cmd: string, args: string[]) => {
      if (cmd === 'git') return gitRunner(cmd, args);
      if (cmd === 'gh') {
        if (args[1]?.includes('/files?') || args[1]?.includes('/comments?')) return { code: 0, stdout: '', stderr: '' };
        if (args[1]?.endsWith('/pulls/1')) {
          return args.includes('{label: .head.label, head: .head.sha}')
            ? ok({ label: 'example:pr-1', head: fx.heads[1] })
            : ok({ draft: false, head: head(), ref: 'pr-1', state: states[Math.min(i++, states.length - 1)], prState: 'open' });
        }
      }
      if (cmd === 'hadron' && args[1] === 'task' && args[2] === 'list') {
        const tasks = args.includes('--parent')
          ? [{ id: 'c', handle: 'C', parentTaskId: 'b', status: 'STARTED', assignee: { id: 'owner' }, properties: {} }]
          : [{ id: 'b', handle: 'B', parentTaskId: 'root', status: 'STARTED', properties: {} }, { id: 'm', handle: 'M', parentTaskId: 'c', status: 'PENDING', createdBy: { id: 'owner' }, assignee: { name: 'test' }, properties: {} }];
        return ok({ tasks, hasMore: false });
      }
      if (cmd === 'hadron' && args[1] === 'events') {
        const type = args[args.indexOf('--type') + 1];
        return ok({ events: type === 'pr.frozen' ? (args[args.indexOf('--task') + 1] === 'b' ? [{ payload: { head: fx.heads[1], pullRequest: url } }] : []) : [{ type: 'pr.ready', payload: { head: fx.heads[1] } }], hasMore: false });
      }
      if (cmd === 'hadron' && args[1] === 'pr') return ok({ ready: true, slots: [] });
      throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
    };
  }
  const options = (fx: Fixture, wait: () => void) => ({ repo: REPO, repoDir: fx.clone, tmpdir: fx.tmp, prs: [train.parsePrSpec('1')], operator: 'test', wait });

  it('mergeable_state unknown, then clean: the PR is read again once and merged', () => {
    const fx = fixture();
    const wait = vi.fn();
    const out = train.build(realListRun(fx, ['unknown', 'clean'], () => fx.heads[1]), options(fx, wait));
    expect(out.dropped).toEqual([]);
    expect(out.merged.map((m: { number: number }) => m.number)).toEqual([1]);
    expect(wait).toHaveBeenCalledTimes(1);
  });

  it('mergeable_state unknown, then dirty: dropped NOT_READY naming CONFLICTING and the first read', () => {
    const fx = fixture();
    const wait = vi.fn();
    const out = train.build(realListRun(fx, ['unknown', 'dirty'], () => fx.heads[1]), options(fx, wait));
    expect(out.dropped).toEqual([expect.objectContaining({ number: 1, reason: 'NOT_READY', detail: expect.stringContaining('CONFLICTING') })]);
    expect(out.dropped[0].detail).toContain('after 1 re-read, first read MERGEABILITY_UNKNOWN');
  });

  it('a head that already moved on the first read: dropped HEAD_MOVED, not NOT_READY, and never waited for', () => {
    const fx = fixture();
    const wait = vi.fn();
    const out = train.build(realListRun(fx, ['unknown'], () => 'c'.repeat(40)), options(fx, wait));
    expect(out.dropped).toEqual([expect.objectContaining({ number: 1, reason: 'HEAD_MOVED' })]);
    expect(wait).not.toHaveBeenCalled();
  });
});
