/**
 * #7502: the train-quiet gate of vitest's globalSetup (`trainQuietGate.ts`), against a hold file in a temp
 * `TRAIN_QUIET_DIR`. The body's eight cases, the gate's two more (a TTL hold with no `pid`; a TTL hold taken
 * over by an ancestor pid) and the faults that must never fail a run.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ancestorPids, assertNoTrainQuietHold, liveTrainQuietHold, trainQuietRefusal } from './trainQuietGate.js';

let dir: string;
let warnings: string[];
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bindi-tq7502-'));
  warnings = [];
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const deps = (env: Record<string, string | undefined> = {}) =>
  ({ env: { TRAIN_QUIET_DIR: dir, ...env }, warn: (l: string) => warnings.push(l) });
const hold = (content: unknown) =>
  writeFileSync(join(dir, 'hold.json'), typeof content === 'string' ? content : JSON.stringify(content));
const nowS = () => Math.floor(Date.now() / 1000);
const REFUSAL = 'train-quiet: merge train train7502 holds orca1 quiet; vitest not run. Re-run after its RESULT post.';

/** A live process that is not an ancestor of this one. */
function liveStranger(): number {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  expect(child.pid).toBeTypeOf('number');
  return child.pid!;
}
/** The pid of a process that has exited and been reaped. */
async function deadPid(): Promise<number> {
  const child = spawn('true', [], { stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise(resolve => child.once('exit', resolve));
  return pid;
}

describe('#7502 the body’s eight cases', () => {
  it('no hold file: no gate, nothing printed', () => {
    expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
    expect(warnings).toEqual([]);
  });

  it('malformed JSON: no gate, nothing printed', () => {
    hold('{"train": "train7502", "pid": ');
    expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
    expect(warnings).toEqual([]);
  });

  it('a live pid hold refuses with the one-line message naming the train', () => {
    hold({ train: 'train7502', pid: liveStranger(), since: '2026-12-20T17:00:00Z' });
    expect(() => assertNoTrainQuietHold(deps())).toThrow(new Error(REFUSAL));
    expect(trainQuietRefusal('train7502')).toBe(REFUSAL);
    expect(warnings).toEqual([]);
  });

  it('a hold owned by another user’s live process (pid 1, kill answers EPERM) is live and refuses', () => {
    hold({ train: 'train7502', pid: 1, since: '2026-12-20T17:00:00Z' });
    expect(() => assertNoTrainQuietHold(deps())).toThrow(new Error(REFUSAL));
    expect(warnings).toEqual([]);
  });

  it('a dead pid hold is stale: no gate, one warning naming the train', async () => {
    const pid = await deadPid();
    hold({ train: 'train7502', pid, since: '2026-12-20T17:00:00Z' });
    expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
    expect(warnings).toEqual([`train-quiet: ignoring stale hold of train7502 (owner pid ${pid} is gone or the TTL ran out)`]);
  });

  it('an expired TTL hold is stale, even with a live owner pid: no gate, one warning', () => {
    hold({ train: 'train7502', pid: liveStranger(), since: '2026-12-20T17:00:00Z', expires: nowS() - 5 });
    expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^train-quiet: ignoring stale hold of train7502 /);
  });

  it('a future TTL hold refuses, even with a dead owner pid', async () => {
    hold({ train: 'train7502', pid: await deadPid(), since: '2026-12-20T17:00:00Z', expires: nowS() + 600 });
    expect(() => assertNoTrainQuietHold(deps())).toThrow(new Error(REFUSAL));
  });

  it('TRAIN_QUIET_OVERRIDE=1 skips a live hold; any other value does not', () => {
    hold({ train: 'train7502', pid: liveStranger(), since: '2026-12-20T17:00:00Z' });
    expect(() => assertNoTrainQuietHold(deps({ TRAIN_QUIET_OVERRIDE: '1' }))).not.toThrow();
    expect(() => assertNoTrainQuietHold(deps({ TRAIN_QUIET_OVERRIDE: 'true' }))).toThrow(new Error(REFUSAL));
  });

  it('a hold owned by this process (the train’s own suite) does not gate it', () => {
    hold({ train: 'train7502', pid: process.pid, since: '2026-12-20T17:00:00Z' });
    expect(liveTrainQuietHold(deps())).toBeNull();
    expect(warnings).toEqual([]);
  });
});

describe('#7502 the gate’s two more cases', () => {
  it('a live TTL hold with no pid field refuses, and the check does not fault on the missing pid', () => {
    hold({ train: 'train7502', since: '2026-12-20T17:00:00Z', expires: nowS() + 600 });
    expect(liveTrainQuietHold(deps())).toEqual({ train: 'train7502' });
    expect(() => assertNoTrainQuietHold(deps())).toThrow(new Error(REFUSAL));
  });

  it('a TTL hold taken over by an ancestor’s pid (the suite script) does not gate this run', () => {
    expect(ancestorPids(process.pid).has(process.ppid)).toBe(true); // CONTROL: the walk reaches the parent
    hold({ train: 'train7502', pid: process.ppid, since: '2026-12-20T17:00:00Z', expires: nowS() + 600 });
    expect(liveTrainQuietHold(deps())).toBeNull();
    // The same hold with a stranger's pid refuses, so it is the ancestry that exempts.
    hold({ train: 'train7502', pid: liveStranger(), since: '2026-12-20T17:00:00Z', expires: nowS() + 600 });
    expect(liveTrainQuietHold(deps())).toEqual({ train: 'train7502' });
  });
});

describe('#7502 a fault never fails a run', () => {
  it.each([
    ['an empty file', ''],
    ['JSON null', 'null'],
    ['an empty object', '{}'],
    ['a JSON array', '[{"train": "train7502"}]'],
    ['a non-numeric expires', JSON.stringify({ train: 'train7502', pid: 1, expires: 'soon' })],
    ['a non-numeric pid on a live TTL hold', JSON.stringify({ train: 'train7502', pid: 'abc', expires: 9_999_999_999 })],
  ])('%s: no gate', (_label, content) => {
    hold(content);
    expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
  });

  it('a hold path that is a directory: no gate', () => {
    mkdirSync(join(dir, 'hold.json'));
    expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
  });

  it('a pid that is not a positive integer is not alive: stale, no gate', () => {
    for (const pid of [0, -1, 1.5, '123']) {
      hold({ train: 'train7502', pid });
      expect(() => assertNoTrainQuietHold(deps())).not.toThrow();
    }
    expect(warnings).toHaveLength(4);
  });
});
