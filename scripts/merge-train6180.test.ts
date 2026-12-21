/**
 * #6180 (parent #6066): `merge-train record` serializes the recording of one batch (repository and batch head) on its
 * host, from before the first history read until every attempted receipt and announcement write has completed.
 *
 * The race pin runs two independent node processes against one shared fake remote (a JSON file standing in for GitHub's
 * comments and the team chat): the first is held between its history read and its first write, the second must refuse
 * without writing. The lock root is a fresh directory per test, so the pins never touch the host's real `/run/lock`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';

const REPO = 'amalitlab/amalit-server';
const HEAD = '6'.repeat(40);
const OTHER_HEAD = '7'.repeat(40);
const SCRIPT = pathToFileURL(join(__dirname, 'merge-train.mjs')).href;

/** A batch as `recordTrain` takes it; the PR heads, tasks and signature are fixed. */
const batchFor = (head: string) => ({
  head, prs: [101, 102], suite: 'PASS', wallSeconds: 60, dropped: [], pushedAt: '2026-12-01T00:00:00Z',
  signature: '— Test Operator', prHeads: { 101: 'c'.repeat(40), 102: 'e'.repeat(40) }, mergeTasks: { 101: 'AT0.1.1', 102: 'AT0.2.1' },
});

/**
 * The child process: runs the real `recordTrain` with a fake runner whose remote state is the file `state`. With
 * `holdAt`, it writes `<holdAt>.held` just before its first write (the history is read by then) and waits until
 * `<holdAt>.go` exists. With `failPost` `<n>`, the comment POST on PR n fails unstored; with `stored:<n>` it is stored
 * and the client still sees a failure (an uncertain POST). Exit 0 on success, 3 on a DataError (message
 * on stderr); every write it attempted is appended to `<state>.writes.<label>`.
 */
const DRIVER = `
import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
const [scriptUrl, statePath, batchJson, lockRoot, label, holdAt, failPost] = process.argv.slice(2);
const train = await import(scriptUrl);
const batch = JSON.parse(batchJson);
const load = () => JSON.parse(readFileSync(statePath, 'utf8'));
const save = (s) => writeFileSync(statePath, JSON.stringify(s));
let held = false;
const hold = () => {
  if (!holdAt || held) return;
  held = true;
  writeFileSync(holdAt + '.held', String(process.pid));
  const deadline = Date.now() + 20000;
  while (!existsSync(holdAt + '.go')) {
    if (Date.now() > deadline) throw new Error('never released');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
};
const ok = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
const run = (cmd, args) => {
  if (cmd === 'gh' && args[1].includes('/compare/')) return ok({ behind_by: 0, status: 'ahead' });
  const pr = args[1]?.match(/\\/pulls\\/(\\d+)$/);
  if (cmd === 'gh' && pr) return ok({ merged: true, merge_commit_sha: 'b'.repeat(40), head: { sha: batch.prHeads[pr[1]] } });
  const m = args[1]?.match(/\\/issues\\/(\\d+)\\/comments/);
  if (cmd === 'gh' && m && args.includes('POST')) {
    hold();
    appendFileSync(statePath + '.writes.' + label, 'comment ' + m[1] + '\\n');
    if (failPost === m[1]) return { code: 1, stdout: '', stderr: 'boom' };
    const s = load(); (s.comments[m[1]] ??= []).push(args[args.indexOf('-f') + 1].slice(5)); save(s);
    // An uncertain POST: GitHub stored the comment, but the client saw a failure.
    if (failPost === 'stored:' + m[1]) return { code: 1, stdout: '', stderr: 'connection reset after write' };
    return ok({});
  }
  if (cmd === 'gh' && m) return { code: 0, stdout: JSON.stringify((load().comments[m[1]] ?? []).map((body) => ({ body, assoc: 'MEMBER' }))), stderr: '' };
  if (cmd === 'amalit' && args[2] === 'read')
    return ok({ messages: load().messages.map((body) => ({ body, at: '2026-12-01T00:01:00Z' })), prevBefore: null, readState: { suspectedStale: false } });
  if (cmd === 'amalit' && args[2] === 'post') {
    hold();
    appendFileSync(statePath + '.writes.' + label, 'chat\\n');
    const s = load(); s.messages.push(args[3]); save(s);
    return ok({});
  }
  throw new Error('unexpected command ' + cmd + ' ' + args.join(' '));
};
try {
  train.recordTrain(run, batch, undefined, { recordLockRoot: lockRoot });
  process.exit(0);
} catch (e) {
  process.stderr.write(String(e?.message ?? e));
  process.exit(3);
}
`;

let dir: string;
let lockRoot: string;
let state: string;
let driver: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mt6180-'));
  lockRoot = join(dir, 'locks');
  mkdirSync(lockRoot);
  state = join(dir, 'remote.json');
  writeFileSync(state, JSON.stringify({ comments: {}, messages: [] }));
  driver = join(dir, 'driver.mjs');
  writeFileSync(driver, DRIVER);
});
/** A started child and the one promise that settles when it is gone: on `close`, or on `error` (a failed spawn emits no exit). */
type Started = { child: ChildProcess; settled: Promise<{ code: number | null; stderr: string }> };
const children: Started[] = [];
const holds: string[] = [];
// #6739 BLIND F5 and N1: a failed assertion must not leave a held child running: release every hold, wait for each
// child's lifecycle promise, SIGKILL one still running after 5 s, and stop waiting after a further 5 s in any case.
afterEach(async () => {
  for (const h of holds.splice(0)) { try { writeFileSync(`${h}.go`, ''); } catch { /* dir may be gone */ } }
  await Promise.all(children.splice(0).map(({ child, settled }) => new Promise<void>((resolve) => {
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
    const giveUp = setTimeout(resolve, 10000);
    settled.then(() => { clearTimeout(kill); clearTimeout(giveUp); resolve(); });
  })));
  rmSync(dir, { recursive: true, force: true });
});

const args = (label: string, head = HEAD, holdAt = '', failPost = '') =>
  [driver, SCRIPT, state, JSON.stringify(batchFor(head)), lockRoot, label, holdAt, failPost];
const runSync = (label: string, head = HEAD, failPost = '') => {
  const r = spawnSync(process.execPath, args(label, head, '', failPost), { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, stderr: r.stderr };
};
const writesOf = (label: string) => {
  const p = `${state}.writes.${label}`;
  return existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean) : [];
};
const remote = () => JSON.parse(readFileSync(state, 'utf8')) as { comments: Record<string, string[]>; messages: string[] };
const waitFor = async (path: string) => {
  const deadline = Date.now() + 20000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
/** Start the first process held before its first write; resolves once it is held, with a promise for its exit code. */
const startHeld = async (label: string, head = HEAD) => {
  const holdAt = join(dir, `hold-${label}`);
  const child = spawn(process.execPath, args(label, head, holdAt), { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (d) => { stderr += d; });
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on('close', (code) => resolve({ code, stderr }));
    child.on('error', (e) => resolve({ code: null, stderr: `${stderr}spawn error: ${String(e)}` }));
  });
  children.push({ child, settled: exited });
  holds.push(holdAt);
  await Promise.race([waitFor(`${holdAt}.held`), exited.then((r) => { throw new Error(`first process exited early: ${r.code} ${r.stderr}`); })]);
  return { release: () => writeFileSync(`${holdAt}.go`, ''), exited };
};

describe('#6180 record serializes one batch across processes', () => {
  it('a second process for the same batch refuses without writing while the first is between read and write', async () => {
    const first = await startHeld('first');
    const second = runSync('second');
    expect(second.code).toBe(3);
    expect(second.stderr).toMatch(/already being recorded|lock/i);
    expect(writesOf('second')).toEqual([]);
    first.release();
    expect((await first.exited).code).toBe(0);
    const r = remote();
    expect(r.comments['101']).toHaveLength(1);
    expect(r.comments['102']).toHaveLength(1);
    expect(r.messages).toHaveLength(1);
  }, 60000);

  it('a retry after the first exits re-reads the remote history and writes nothing new', async () => {
    const first = await startHeld('first');
    first.release();
    expect((await first.exited).code).toBe(0);
    const retry = runSync('retry');
    expect(retry.code).toBe(0);
    expect(writesOf('retry')).toEqual([]);
    expect(remote().messages).toHaveLength(1);
  }, 60000);

  it('a different batch is not blocked by a held one', async () => {
    const first = await startHeld('first');
    const other = runSync('other', OTHER_HEAD);
    expect(other.code).toBe(0);
    expect(writesOf('other')).toEqual(['comment 101', 'comment 102', 'chat']);
    first.release();
    expect((await first.exited).code).toBe(0);
  }, 60000);

  it('a partial first run releases the lock, and the retry posts only what is missing', () => {
    const partial = runSync('partial', HEAD, '102');
    expect(partial.code).toBe(3);
    expect(partial.stderr).toMatch(/comment on #102 failed/);
    expect(readdirSync(lockRoot)).toEqual([]);
    const retry = runSync('retry');
    expect(retry.code).toBe(0);
    expect(writesOf('retry')).toEqual(['comment 102', 'chat']);
    const r = remote();
    expect(r.comments['101']).toHaveLength(1);
    expect(r.comments['102']).toHaveLength(1);
    expect(r.messages).toHaveLength(1);
  });
});

describe('#6180 record: an uncertain POST is not retried', () => {
  it('a comment stored but reported failed stops the run, and the rerun sees it and posts only what is missing', () => {
    const first = runSync('first', HEAD, 'stored:101');
    expect(first.code).toBe(3);
    expect(first.stderr).toMatch(/comment on #101 failed/);
    expect(writesOf('first')).toEqual(['comment 101']); // stopped at once: no retry, nothing after it
    expect(readdirSync(lockRoot)).toEqual([]);
    const rerun = runSync('rerun');
    expect(rerun.code).toBe(0);
    expect(writesOf('rerun')).toEqual(['comment 102', 'chat']);
    const r = remote();
    expect(r.comments['101']).toHaveLength(1);
    expect(r.comments['102']).toHaveLength(1);
    expect(r.messages).toHaveLength(1);
  });
});

describe('#6180 record lock: ownership and release (in process)', () => {
  /** A fake remote in this process; `calls` lists every command, so a refusal can be shown to come before any. */
  function world() {
    const calls: string[] = [];
    const comments: Record<string, string[]> = {};
    const messages: string[] = [];
    const b = batchFor(HEAD);
    const run = (cmd: string, a: string[]) => {
      calls.push(`${cmd} ${a.join(' ')}`);
      const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
      if (cmd === 'gh' && a[1].includes('/compare/')) return ok({ behind_by: 0, status: 'ahead' });
      const pr = a[1]?.match(/\/pulls\/(\d+)$/);
      if (cmd === 'gh' && pr) return ok({ merged: true, merge_commit_sha: 'b'.repeat(40), head: { sha: (b.prHeads as Record<string, string>)[pr[1]] } });
      const m = a[1]?.match(/\/issues\/(\d+)\/comments/);
      if (cmd === 'gh' && m && a.includes('POST')) { (comments[m[1]] ??= []).push(a[a.indexOf('-f') + 1].slice(5)); return ok({}); }
      if (cmd === 'gh' && m) return ok((comments[m[1]] ?? []).map((body) => ({ body, assoc: 'MEMBER' })));
      if (cmd === 'amalit' && a[2] === 'read') return ok({ messages: messages.map((body) => ({ body, at: '2026-12-01T00:01:00Z' })), prevBefore: null, readState: { suspectedStale: false } });
      if (cmd === 'amalit' && a[2] === 'post') { messages.push(a[3]); return ok({}); }
      throw new Error(`unexpected command ${cmd} ${a.join(' ')}`);
    };
    return { run, calls, comments, messages, batch: b };
  }

  it('releases the lock after a successful record', () => {
    const w = world();
    train.recordTrain(w.run, w.batch, REPO, { recordLockRoot: lockRoot });
    expect(w.messages).toHaveLength(1);
    expect(readdirSync(lockRoot)).toEqual([]);
  });

  it('releases the lock when record refuses partway (a data error after the lock is taken)', () => {
    const w = world();
    const run = (cmd: string, a: string[]) => (cmd === 'amalit' && a[2] === 'post' ? { code: 1, stdout: '', stderr: 'x' } : w.run(cmd, a));
    expect(() => train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot })).toThrow(/announcement failed/);
    expect(readdirSync(lockRoot)).toEqual([]);
  });

  it('releases the lock when the runner throws an unexpected error', () => {
    const w = world();
    const run = (cmd: string, a: string[]) => { if (cmd === 'amalit' && a[2] === 'read') throw new Error('runner exploded'); return w.run(cmd, a); };
    expect(() => train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot })).toThrow(/runner exploded/);
    expect(readdirSync(lockRoot)).toEqual([]);
  });

  it('refuses, before any read or write, when a lock for the batch is already present (a crashed or running record)', () => {
    const fresh = world();
    const name = train.recordLockName(REPO, HEAD);
    writeFileSync(join(lockRoot, name), '{"pid":1}\n');
    expect(() => train.recordTrain(fresh.run, fresh.batch, REPO, { recordLockRoot: lockRoot })).toThrow(/already being recorded|needs operator inspection/);
    expect(fresh.calls).toEqual([]);
    expect(existsSync(join(lockRoot, name))).toBe(true); // never removed by the refused run
  });

  it('keys the lock by repository without case and by batch head', () => {
    expect(train.recordLockName('AmalitLab/Amalit-Server', HEAD)).toBe(train.recordLockName(REPO, HEAD));
    expect(train.recordLockName(REPO, OTHER_HEAD)).not.toBe(train.recordLockName(REPO, HEAD));
    expect(train.recordLockName('hadron-memory/other', HEAD)).not.toBe(train.recordLockName(REPO, HEAD));
  });

  it('refuses (fails closed) when the lock cannot be created for another reason, before any read or write', () => {
    const w = world();
    expect(() => train.recordTrain(w.run, w.batch, REPO, { recordLockRoot: join(dir, 'missing', 'root') })).toThrow(/cannot take the record lock/);
    expect(w.calls).toEqual([]);
  });

  /** Capture what record writes to stderr during `fn`. */
  function stderrOf(fn: () => void) {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
    try { fn(); } finally { spy.mockRestore(); }
    return lines.join('');
  }

  it('never deletes a lock that was replaced during the run: it stays at its path, and a completed run still returns (BLIND F1, F3)', () => {
    const w = world();
    const name = train.recordLockName(REPO, HEAD);
    const theirs = '{"pid":424242}\n';
    const run = (cmd: string, a: string[]) => {
      if (cmd === 'amalit' && a[2] === 'post') { rmSync(join(lockRoot, name)); writeFileSync(join(lockRoot, name), theirs); }
      return w.run(cmd, a);
    };
    let result: { finishCommands: string[] } | undefined;
    const err = stderrOf(() => { result = train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot }); });
    expect(result!.finishCommands).toHaveLength(2);
    expect(err).toMatch(/recording completed, but record lock ownership changed/);
    expect(readFileSync(join(lockRoot, name), 'utf8')).toBe(theirs); // the other run's lock, intact, at its path
    expect(readdirSync(lockRoot)).toEqual([name]); // after the run, the lock directory holds only that entry
    expect(w.messages).toHaveLength(1);
  });

  it('while a replacement lock holds the path, no third recorder gets in, before or after this run releases (QA F1, as ruled)', () => {
    const w = world();
    const third = world();
    const name = train.recordLockName(REPO, HEAD);
    const recordThird = () => {
      try {
        train.recordTrain(third.run, third.batch, REPO, { recordLockRoot: lockRoot });
        return 'recorded';
      } catch (e) {
        return String((e as Error).message);
      }
    };
    // Captured here and asserted below: an assertion thrown inside the runner would be handled as a failed post.
    let beforeRelease: { outcome: string; runnerCalls: number } | undefined;
    const run = (cmd: string, a: string[]) => {
      if (cmd === 'amalit' && a[2] === 'post') {
        rmSync(join(lockRoot, name));
        writeFileSync(join(lockRoot, name), '{"pid":424242}\n');
        beforeRelease = { outcome: recordThird(), runnerCalls: third.calls.length };
      }
      return w.run(cmd, a);
    };
    stderrOf(() => train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot }));
    expect(beforeRelease).toEqual({ outcome: expect.stringMatching(/already being recorded/), runnerCalls: 0 });
    expect(recordThird()).toMatch(/already being recorded/);
    expect(third.calls).toEqual([]);
  });

  it('the held lock names the pid, host, repo, head and start time in full, for the operator (BLIND N2)', () => {
    const w = world();
    const name = train.recordLockName(REPO, HEAD);
    let seen: Record<string, unknown> | undefined;
    const run = (cmd: string, a: string[]) => {
      if (cmd === 'amalit' && a[2] === 'post') seen = JSON.parse(readFileSync(join(lockRoot, name), 'utf8'));
      return w.run(cmd, a);
    };
    train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot });
    expect(seen).toMatchObject({ pid: process.pid, repo: REPO, head: HEAD });
    expect(typeof seen!.host).toBe('string');
    expect(Number.isFinite(Date.parse(String(seen!.startedAt)))).toBe(true);
  });

  it('a lock removed during the run is reported, not recreated or failed over (BLIND F3)', () => {
    const w = world();
    const name = train.recordLockName(REPO, HEAD);
    const run = (cmd: string, a: string[]) => { if (cmd === 'amalit' && a[2] === 'post') rmSync(join(lockRoot, name)); return w.run(cmd, a); };
    let result: { finishCommands: string[] } | undefined;
    const err = stderrOf(() => { result = train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot }); });
    expect(result!.finishCommands).toHaveLength(2);
    expect(err).toMatch(/recording completed, but record lock .* was removed by someone else/);
    expect(readdirSync(lockRoot)).toEqual([]);
  });

  it('a failed run keeps its own error when the release also has a problem (BLIND F3)', () => {
    const w = world();
    const name = train.recordLockName(REPO, HEAD);
    const run = (cmd: string, a: string[]) => {
      if (cmd === 'amalit' && a[2] === 'post') { rmSync(join(lockRoot, name)); writeFileSync(join(lockRoot, name), 'x'); return { code: 1, stdout: '', stderr: 'x' }; }
      return w.run(cmd, a);
    };
    const err = stderrOf(() => { expect(() => train.recordTrain(run, w.batch, REPO, { recordLockRoot: lockRoot })).toThrow(/announcement failed/); });
    expect(err).toMatch(/record lock: record lock ownership changed/);
    expect(readFileSync(join(lockRoot, name), 'utf8')).toBe('x');
  });

  it('the record command refuses a held batch before any external call: no session, worker or task read (LOCAL F1, BLIND F2)', () => {
    const w = world();
    const resultPath = join(dir, 'result.json');
    const result = { version: 1, repo: REPO, batchHead: HEAD, baseMain: 'd'.repeat(40), suite: 'PASS', wallSeconds: 60,
      historical: false, diagnostic: false, prs: [{ number: 101, head: 'c'.repeat(40) }, { number: 102, head: 'e'.repeat(40) }], dropped: [] };
    writeFileSync(resultPath, JSON.stringify(result));
    writeFileSync(join(dir, 'merge-train-push.json'), JSON.stringify({ version: 1, verified: true, repo: REPO, batchHead: HEAD,
      baseMain: 'd'.repeat(40), pushedAt: '2026-12-01T00:00:00Z', prs: result.prs }));
    writeFileSync(join(lockRoot, train.recordLockName(REPO, HEAD)), '{"pid":1}\n');
    const errors: string[] = [];
    const code = train.main(['record', '--result', resultPath, '--signature', '— [Maren, Operator](https://hadronmemory.com/app/u/hrn:worker:acme.com:team:maren) · Model'],
      { run: w.run, out: () => {}, err: (m: string) => errors.push(m), recordLockRoot: lockRoot });
    expect(code).toBe(1);
    expect(errors.join('\n')).toMatch(/already being recorded on this host/);
    expect(w.calls).toEqual([]);
  });

  it('defaults to the host-wide lock directory /run/lock', () => {
    expect(train.RECORD_LOCK_ROOT).toBe('/run/lock');
  });
});
