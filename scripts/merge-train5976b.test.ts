/**
 * #5976 slice B, items 5-6 and the #6040 intake the gate routed here: pins on the receipt readers and the push guard.
 * Every command is a fake and every secret a synthetic sentinel; no remote, no credential, no real push.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { pushTrain, PUSH_STATE_FILE } from './merge-train-push.mjs';
// @ts-expect-error plain .mjs module
import { recordInputs } from './merge-train.mjs';
import { BASE, HEAD, PR_HEAD, REPO, NOW, buildReceipt, testResult, pushReceipt, makeWorld, cleanWorlds, realCollector } from './merge-train-receipt-fixtures';

// `mkdirSync` of the lock directory, replaceable for one call so a lock error other than EEXIST can be raised.
const fsHook = vi.hoisted(() => ({ mkdir: null as null | ((...a: unknown[]) => unknown) }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, mkdirSync: (...a: Parameters<typeof real.mkdirSync>) => { const h = fsHook.mkdir; if (h) { fsHook.mkdir = null; return h(...a); } return real.mkdirSync(...a); } };
});
afterEach(() => { cleanWorlds(); fsHook.mkdir = null; });
const readReceipt = (dir: string) => JSON.parse(readFileSync(join(dir, PUSH_STATE_FILE), 'utf8'));
const lock = (dir: string) => join(dir, 'merge-train-test.lock');

describe('#5976 B5: the build receipt and the test result fail closed for push', () => {
  it.each([
    ['pre-diagnostic (no diagnostic flag)', { diagnostic: undefined }, /incomplete or invalid/],
    ['pre-historical (no historical flag)', { historical: undefined }, /incomplete or invalid/],
    ['diagnostic: true', { diagnostic: true }, /historical\/diagnostic/],
    ['repo not a string', { repo: 7 }, /incomplete or invalid/],
    ['base not a full SHA', { base: 'abc' }, /incomplete or invalid/],
    ['head not a full SHA', { head: 'B'.repeat(40) }, /incomplete or invalid/],
    ['worktree not a string', { worktree: null }, /incomplete or invalid/],
    ['merged not an array', { merged: {} }, /incomplete or invalid/],
    ['dropped not an array', { dropped: null }, /incomplete or invalid/],
    ['a merged PR with a short head', { merged: [{ number: 42, head: 'c'.repeat(39) }] }, /incomplete or invalid/],
    ['a merged PR number of 0', { merged: [{ number: 0, head: PR_HEAD }] }, /incomplete or invalid/],
    ['no merged PR', { merged: [] }, /no PRs or contains duplicates/],
    ['the same PR twice', { merged: [{ number: 42, head: PR_HEAD }, { number: 42, head: PR_HEAD }] }, /no PRs or contains duplicates/],
    ['another worktree', { worktree: '/nonexistent/elsewhere' }, /another worktree|ENOENT/],
  ])('refuses a build receipt: %s, before any command but the git-dir lookup', async (_label, over, message) => {
    const w = makeWorld(); Object.assign(w.state, buildReceipt(w.dir, over)); for (const [k, v] of Object.entries(over)) if (v === undefined) delete w.state[k]; w.save();
    await expect(pushTrain({ ...w.options, push: true })).rejects.toThrow(message);
    expect(w.run).toHaveBeenCalledTimes(1); expect(w.pushes()).toHaveLength(0); expect(w.options.checkReady).not.toHaveBeenCalled();
    expect(existsSync(lock(w.dir))).toBe(false);
  });
  it.each([
    ['no diagnostic flag (a missing flag is not proof)', { diagnostic: undefined }], ['no historical flag', { historical: undefined }],
    ['diagnostic as a string', { diagnostic: 'false' }], ['no version', { version: undefined }], ['version 2', { version: 2 }],
    ['no wallSeconds', { wallSeconds: undefined }], ['negative wallSeconds', { wallSeconds: -1 }], ['failures not an array', { failures: undefined }],
    ['a PR head that differs from the receipt', { prs: [{ number: 42, head: 'd'.repeat(40) }] }], ['an extra PR', { prs: [{ number: 42, head: PR_HEAD }, { number: 43, head: PR_HEAD }] }],
  ])('refuses a test result: %s', async (_label, over) => {
    const w = makeWorld(); Object.assign(w.result, testResult(over)); for (const [k, v] of Object.entries(over)) if (v === undefined) delete w.result[k]; w.save();
    await expect(pushTrain({ ...w.options, push: true })).rejects.toThrow(/not a full green result/);
    expect(w.pushes()).toHaveLength(0); expect(existsSync(join(w.dir, PUSH_STATE_FILE))).toBe(false);
  });
  it('accepts the valid pair in every mode, so the refusals above are the fields and not the fixture', async () => {
    const w = makeWorld(); await expect(pushTrain(w.options)).resolves.toMatchObject({ status: 'DRY_RUN' });
    w.set('main', HEAD); await expect(pushTrain({ ...w.options, verifyOnly: true })).resolves.toMatchObject({ status: 'PUSHED', recovered: true });
  });
  it('refuses --push together with --verify-only before reading anything', async () => {
    const w = makeWorld();
    await expect(pushTrain({ ...w.options, push: true, verifyOnly: true })).rejects.toThrow(/mutually exclusive/);
    expect(w.run).not.toHaveBeenCalled();
  });
});

describe('#5976 B5: the push receipt the recorder reads', () => {
  const result = testResult();
  it('accepts the receipt the guarded push writes', () => { expect(recordInputs(result, pushReceipt(), 'sig')).toMatchObject({ head: HEAD, prs: [42] }); });
  it.each([
    ['unverified', { verified: false }], ['verified missing', { verified: undefined }], ['version 2', { version: 2 }], ['version missing', { version: undefined }],
    ['another repository', { repo: 'other/repo' }], ['another batch head', { batchHead: 'e'.repeat(40) }], ['another base', { baseMain: 'e'.repeat(40) }],
    ['a stale PR head', { prs: [{ number: 42, head: 'e'.repeat(40) }] }], ['no PRs', { prs: [] }], ['a PR twice', { prs: [{ number: 42, head: PR_HEAD }, { number: 42, head: PR_HEAD }] }],
    ['an invalid PR number', { prs: [{ number: 'x', head: PR_HEAD }] }],
    ['a diagnostic receipt', { diagnostic: true }], ['a historical receipt', { historical: true }],
  ])('refuses %s', (_label, over) => { expect(() => recordInputs(result, pushReceipt(over), 'sig')).toThrow(/invalid test result or push receipt|do not match/); });
  it('does not take a receipt without a diagnostic flag for a diagnostic one (the flag is the result\'s)', () => {
    expect(() => recordInputs(testResult({ diagnostic: undefined }), pushReceipt(), 'sig')).toThrow(/invalid test result or push receipt/);
  });
});

describe('#5976 B5: the default readiness collector refuses with the exact structured reason', () => {
  it('names the NOT_READY code as the only reason, through the real list/collector chain, and pushes nothing', async () => {
    const w = realCollector('not ready'); let message = '';
    try { await pushTrain({ ...w.options, checkReady: undefined, push: true }); } catch (e) { message = String(e); }
    const reasons = /is not ready at its tested head: (\[.*\])$/.exec(message)?.[1];
    expect(reasons, message).toBeDefined();
    expect(JSON.parse(reasons!).map((r: { code: string }) => r.code)).toEqual(['NOT_READY']);
    expect(w.pushes()).toHaveLength(0);
  });
  it('a multi-PR batch with the first PR ELIGIBLE and the second HELD refuses, whichever PR is first', async () => {
    const w = makeWorld(); (w.state.merged as unknown[]).push({ number: 43, head: 'd'.repeat(40), ref: 'w/2', commit: HEAD });
    (w.result.prs as unknown[]).push({ number: 43, head: 'd'.repeat(40) }); w.save();
    const ready = { number: 42, status: 'ELIGIBLE', head: PR_HEAD, migration: false, receipt: null, reasons: [] };
    w.options.checkReady.mockImplementation(((_r: unknown, _repo: string, n: number) => n === 42 ? ready
      : { ...ready, number: 43, head: 'd'.repeat(40), status: 'HELD', reasons: [{ code: 'NOT_READY', detail: 'second' }] }) as never);
    await expect(pushTrain({ ...w.options, push: true })).rejects.toThrow(/#43 is not ready at its tested head: \[\{"code":"NOT_READY"/);
    expect(w.pushes()).toHaveLength(0); expect(w.options.checkReady.mock.calls.map((c: unknown[]) => c[2])).toEqual([42, 43]);
  });
  it('hands its injected clock to the readiness read as `now`, not the host clock', async () => {
    const w = makeWorld(); const seen: unknown[] = [];
    w.options.checkReady.mockImplementation(((_r: unknown, _repo: string, _n: number, _who: string, at: number) => { seen.push(at); return { number: 42, status: 'ELIGIBLE', head: PR_HEAD, migration: false, receipt: null, reasons: [] }; }) as never);
    await pushTrain(w.options);
    expect(seen.length).toBeGreaterThan(0); for (const at of seen) expect(at).toBe(Date.parse(NOW));
  });
});

describe('#5976 B5: receipt fields the push writes (#6040 intake)', () => {
  it('a normal push stamps pushedAt with the last guard check, carries no pushedAtSource, and records the exit code', async () => {
    const w = makeWorld(); const r = await pushTrain({ ...w.options, push: true });
    expect(r).toMatchObject({ pushedAt: '2026-12-03T08:28:00.000Z', recovered: false, pushExitCode: 0 }); expect(r).not.toHaveProperty('pushedAtSource');
    expect(readReceipt(w.dir)).toMatchObject({ pushedAt: '2026-12-03T08:28:00.000Z', verifiedAt: '2026-12-03T08:28:00.000Z' });
  });
  it('a recovery stamps pushedAt from GitHub merged_at and says so in pushedAtSource', async () => {
    const w = makeWorld(); w.set('main', HEAD);
    const r = await pushTrain({ ...w.options, verifyOnly: true, now: () => new Date('2026-12-03T09:00:00Z') });
    expect(r).toMatchObject({ pushedAt: '2026-12-03T08:28:00.000Z', pushedAtSource: 'github-merged-at', verifiedAt: '2026-12-03T09:00:00.000Z', recovered: true });
    expect(w.pushes()).toHaveLength(0);
  });
  it('an existing valid receipt of the same batch survives --verify-only unchanged, with its push history', async () => {
    const w = makeWorld(); w.set('pushExit', 1); // the push lands but exits nonzero: the receipt keeps the warning and the code
    await pushTrain({ ...w.options, push: true });
    const before = readFileSync(join(w.dir, PUSH_STATE_FILE), 'utf8'); expect(JSON.parse(before)).toMatchObject({ pushExitCode: 1 });
    const r = await pushTrain({ ...w.options, verifyOnly: true, now: () => new Date('2026-12-03T10:00:00Z') });
    expect(readFileSync(join(w.dir, PUSH_STATE_FILE), 'utf8')).toBe(before);
    expect(r).toMatchObject({ pushExitCode: 1, verified: true, status: 'PUSHED' }); expect(r.pushWarning).toMatch(/non-fast-forward/);
    expect(w.pushes()).toHaveLength(1);
  });
  it.each([
    ['another batch', { batchHead: 'e'.repeat(40) }], ['unverified', { verified: false }], ['another PR head', { prs: [{ number: 42, head: 'e'.repeat(40), mergeCommit: HEAD, closedIssues: [] }] }],
  ])('a receipt that is %s is replaced by --verify-only, not kept', async (_label, over) => {
    const w = makeWorld(); w.set('main', HEAD); writeFileSync(join(w.dir, PUSH_STATE_FILE), JSON.stringify(pushReceipt({ pushedAt: '2020-01-01T00:00:00.000Z', ...over })));
    await pushTrain({ ...w.options, verifyOnly: true });
    expect(readReceipt(w.dir)).toMatchObject({ batchHead: HEAD, verified: true, recovered: true, pushedAt: '2026-12-03T08:28:00.000Z' });
  });
  it('the lock refusal says "already running" only for EEXIST', async () => {
    const w = makeWorld(); mkdirSync(lock(w.dir));
    await expect(pushTrain({ ...w.options, push: true })).rejects.toThrow('test/push already running or lock needs operator inspection');
    expect(existsSync(lock(w.dir))).toBe(true); expect(w.pushes()).toHaveLength(0);
  });
  it('any other lock error is named as such, scrubbed, and not reported as a running push', async () => {
    const w = makeWorld();
    fsHook.mkdir = () => { throw Object.assign(new Error('EACCES: permission denied, mkdir https://user:pass@github.com/x?token=hunter2'), { code: 'EACCES' }); };
    try {
      let message = ''; try { await pushTrain({ ...w.options, push: true }); } catch (e) { message = String(e); }
      expect(message).toContain('cannot acquire test/push lock'); expect(message).not.toMatch(/already running/);
      for (const s of ['user:pass', 'hunter2']) expect(message).not.toContain(s);
    } finally { fsHook.mkdir = null; }
  });
  it.each([
    ['a dot owner', 'https://github.com/./repo/issues/7'], ['a dot-dot owner', 'https://github.com/../repo/issues/7'],
    ['a dot repository', 'https://github.com/owner/./issues/7'], ['a dot-dot repository', 'https://github.com/owner/../issues/7'],
    ['an issue number of 0', 'https://github.com/owner/repo/issues/0'], ['a non-issue path', 'https://github.com/owner/repo/pull/7'], ['a query string', 'https://github.com/owner/repo/issues/7?x=1'],
  ])('refuses a closing issue URL with %s before any push', async (_label, url) => {
    const w = makeWorld(); const old = w.run.getMockImplementation()!;
    w.run.mockImplementation((cmd: string, args: string[]) => cmd === 'gh' && args[1] === 'graphql'
      ? { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ url }], pageInfo: { hasNextPage: false } } } } } }), stderr: '' } : old(cmd, args));
    await expect(pushTrain({ ...w.options, push: true })).rejects.toThrow(/closing issue verification URL unreadable/);
    expect(w.pushes()).toHaveLength(0);
  });
});

describe('#5976 B5: what verification may wait for (#6040 intake)', () => {
  it('--verify-only on a batch whose head is not on main says so at once: no wait, no push, no receipt', async () => {
    const w = makeWorld(); // main stays at BASE: this batch was never published
    await expect(pushTrain({ ...w.options, verifyOnly: true })).rejects.toThrow(/not on origin\/main|never published/i);
    expect(w.options.wait).not.toHaveBeenCalled(); expect(w.pushes()).toHaveLength(0); expect(existsSync(join(w.dir, PUSH_STATE_FILE))).toBe(false);
    expect(existsSync(lock(w.dir))).toBe(false);
  });
  it('--verify-only keeps its bounded retries when main has the head but GitHub has not reported the merge', async () => {
    const w = makeWorld(); w.set('main', HEAD); w.set('merged', false);
    await expect(pushTrain({ ...w.options, verifyOnly: true })).rejects.toThrow(/pending after 5 reads/);
    expect(w.options.wait.mock.calls.map((c: unknown[]) => c[0])).toEqual([1000, 2000, 4000, 8000]); expect(w.pushes()).toHaveLength(0);
  });
  it('--verify-only treats an unreadable ancestry (exit 128) as transient: bounded retries, never a verdict of "unpublished"', async () => {
    const w = makeWorld(); w.set('main', HEAD); w.set('ancestryExit', 128);
    await expect(pushTrain({ ...w.options, verifyOnly: true })).rejects.toThrow(/pending after 5 reads/);
    expect(w.options.wait).toHaveBeenCalledTimes(4); expect(w.pushes()).toHaveLength(0);
  });
  it('--verify-only treats a failing fetch as transient too', async () => {
    const w = makeWorld(); w.set('fetchFails', true);
    await expect(pushTrain({ ...w.options, verifyOnly: true })).rejects.toThrow(/pending after 5 reads/);
    expect(w.options.wait).toHaveBeenCalledTimes(4); expect(w.pushes()).toHaveLength(0);
  });
  it('after our own push, a head the first read cannot see yet is still waited for (the remote may lag), once, and never pushed again', async () => {
    const w = makeWorld(); let reads = 0; const old = w.run.getMockImplementation()!;
    w.run.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'git' && args[2] === 'merge-base' && args[4] === HEAD && w.pushes().length && ++reads === 1) return { code: 1, stdout: '', stderr: '' };
      return old(cmd, args);
    });
    await expect(pushTrain({ ...w.options, push: true })).resolves.toMatchObject({ verified: true });
    expect(w.pushes()).toHaveLength(1); expect(w.options.wait).toHaveBeenCalledTimes(1);
  });
});

describe('#5976 B5: a nonzero push exit is told apart from an uncertain one (#6040 intake)', () => {
  const failPush = (w: ReturnType<typeof makeWorld>) => { w.set('pushExit', 1); w.set('pushLands', false); };
  it('a fresh read of origin/main that lacks the tested head is a definitive "not published", with the push stderr and the remote head', async () => {
    const w = makeWorld(); failPush(w);
    let message = ''; try { await pushTrain({ ...w.options, push: true }); } catch (e) { message = String(e); }
    expect(message).toMatch(/PUSH NOT PUBLISHED/); expect(message).toContain('non-fast-forward'); expect(message).toContain(BASE);
    expect(message).not.toMatch(/OUTCOME UNCONFIRMED/);
    expect(w.pushes()).toHaveLength(1); expect(existsSync(join(w.dir, PUSH_STATE_FILE))).toBe(false);
    expect(existsSync(join(w.dir, 'merge-train-push-attempt.json'))).toBe(true); // the marker stays: the push was attempted
  });
  it.each([['the fresh fetch fails', 'fetchFails', true], ['the ancestry read fails (exit 128)', 'ancestryExit', 128]] as const)(
    'stays "outcome unconfirmed, do not blindly retry" when %s', async (_label, key, value) => {
      const w = makeWorld(); failPush(w); w.set(key, value === true ? false : value);
      if (key === 'fetchFails') { const old = w.run.getMockImplementation()!; w.run.mockImplementation((c: string, a: string[]) => c === 'git' && a[2] === 'fetch' && w.pushes().length ? { code: 128, stdout: '', stderr: 'could not read from remote' } : old(c, a)); }
      await expect(pushTrain({ ...w.options, push: true })).rejects.toThrow(/PUSH OUTCOME UNCONFIRMED.*do not blindly retry/);
      expect(w.pushes()).toHaveLength(1); expect(existsSync(join(w.dir, PUSH_STATE_FILE))).toBe(false);
    });
  it('a nonzero exit whose head did land is verified and recorded with its warning, as before', async () => {
    const w = makeWorld(); w.set('pushExit', 1);
    await expect(pushTrain({ ...w.options, push: true })).resolves.toMatchObject({ verified: true, pushExitCode: 1, pushWarning: expect.stringMatching(/non-fast-forward/) });
  });
  it('scrubs credentials in the definitive message too', async () => {
    const w = makeWorld(); failPush(w); const old = w.run.getMockImplementation()!;
    w.run.mockImplementation((cmd: string, args: string[]) => cmd === 'git' && args[2] === 'push'
      ? { code: 1, stdout: '', stderr: 'rejected https://user:pass@github.com/o/r token=hunter2 ghp_syntheticsentinel0123' } : old(cmd, args));
    let message = ''; try { await pushTrain({ ...w.options, push: true }); } catch (e) { message = String(e); }
    expect(message).toMatch(/PUSH NOT PUBLISHED/); for (const s of ['user:pass', 'hunter2', 'ghp_syntheticsentinel0123']) expect(message).not.toContain(s);
  });
});

void REPO; void BASE;
