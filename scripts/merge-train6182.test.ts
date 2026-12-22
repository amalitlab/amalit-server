/**
 * #6182 (parent #6066): behavioural pins for the existing `merge-train record` refusal guards.
 *
 * Every case runs the real `main(['record', ...])` against an isolated fake runner: no real GitHub or chat call is made.
 * A refusal must come before any write (a `gh api ... --method POST` comment or an `amalit team chat post`) and before
 * any finish command is printed, and each guard has a valid control that does record. The guard each pin protects is
 * named on its `describe`; removing that guard turns the pin red (each mutant and the tests it fails are in the PR).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';

const REPO = 'amalitlab/amalit-server';
/** #6180: record takes a per-batch host lock; these pins keep theirs in a private directory, never in /run/lock. */
const LOCKS = mkdtempSync(join(tmpdir(), 'mt6182-locks-'));
afterAll(() => rmSync(LOCKS, { recursive: true, force: true }));
const URN = 'hrn:worker:acme.com:team:maren';
const SIG = `— [Maren, Operator](https://hadronmemory.com/app/u/${URN}) · Model`;
const HEAD = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const PR_HEAD = 'c'.repeat(40);
const PR_URL = `https://github.com/${REPO}/pull/42`;
const MERGE_TASK = '1'.repeat(32);

type Pr = { number: number; head: string };
type Comparison = { behind_by: number; status: string };
type ChatPage = Record<string, unknown>;

interface Knobs {
  resultRepo?: string;
  resultPrs?: Pr[];
  receiptPrs?: Pr[];
  workerName?: string;
  frozenHead?: string;
  pushed?: Comparison;
  inBatch?: Comparison;
  pull?: Record<string, unknown>;
  previous?: { body: string; assoc: string }[];
  chatPage?: ChatPage;
}

function fixture(k: Knobs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'record6182-'));
  const path = join(dir, 'result.json');
  const resultPrs = k.resultPrs ?? [{ number: 42, head: PR_HEAD }];
  const result = { version: 1, repo: k.resultRepo ?? REPO, batchHead: HEAD, baseMain: 'd'.repeat(40), suite: 'PASS', wallSeconds: 1, historical: false, diagnostic: false, prs: resultPrs, dropped: [] };
  writeFileSync(path, JSON.stringify(result));
  writeFileSync(join(dir, 'merge-train-push.json'), JSON.stringify({ version: 1, verified: true, repo: result.repo, batchHead: HEAD, baseMain: result.baseMain, pushedAt: '2026-01-01T00:00:00Z', prs: k.receiptPrs ?? resultPrs }));
  const calls: string[][] = [];
  const writes: string[] = [];
  const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const run = (cmd: string, a: string[]) => {
    calls.push([cmd, ...a]);
    if (cmd === 'amalit' && a[1] === 'session') return ok({ workerName: k.workerName ?? 'Maren', workerId: 'worker-id', checked: true, active: true });
    if (cmd === 'amalit' && a[1] === 'worker') return ok({ id: 'worker-id', urn: URN, portalUrl: `https://hadronmemory.com/app/u/${URN}` });
    if (cmd === 'amalit' && a[1] === 'events') return ok({ events: [{ payload: { head: k.frozenHead ?? PR_HEAD, pullRequest: PR_URL } }] });
    if (cmd === 'amalit' && a[1] === 'task') {
      const build = { id: 'build', handle: 'AT0.42', parentTaskId: 'external', status: 'STARTED' };
      const completion = { id: 'completion', handle: 'AT0.42.1', parentTaskId: 'build', status: 'STARTED', assignee: { id: 'manager' }, properties: {} };
      const merge = { id: MERGE_TASK, handle: 'AT0.42.1.1', parentTaskId: 'completion', status: 'STARTED', assignee: { name: 'Maren' }, createdBy: { id: 'manager' }, properties: {} };
      return ok({ tasks: a.includes('--parent') ? [completion] : [build, completion, merge], hasMore: false });
    }
    if (cmd === 'gh' && a[1] === `repos/${REPO}/compare/${HEAD}...main`) return ok(k.pushed ?? { behind_by: 0, status: 'ahead' });
    if (cmd === 'gh' && a[1] === `repos/${REPO}/compare/${MERGE_SHA}...${HEAD}`) return ok(k.inBatch ?? { behind_by: 0, status: 'ahead' });
    if (cmd === 'gh' && /\/pulls\/\d+$/.test(a[1])) return ok(k.pull ?? { merged: true, merge_commit_sha: MERGE_SHA, head: { sha: PR_HEAD } });
    if (cmd === 'gh' && a[1].includes('/issues/')) {
      if (a.includes('POST')) { writes.push(`comment ${a[1]}`); return ok({}); }
      return ok(k.previous ?? []);
    }
    if (cmd === 'amalit' && a[1] === 'chat' && a[2] === 'read') return ok(k.chatPage ?? { messages: [], prevBefore: null, readState: { suspectedStale: false } });
    if (cmd === 'amalit' && a[1] === 'chat' && a[2] === 'post') { writes.push('chat'); return ok({}); }
    throw new Error(`unexpected ${cmd} ${a.join(' ')}`);
  };
  const execute = (extra: string[] = [], signature = SIG) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = train.main(['record', '--result', path, '--signature', signature, ...extra], { run, out: (s: string) => out.push(s), err: (s: string) => errors.push(s), recordLockRoot: LOCKS });
    return { code, out: out.join('\n'), errors: errors.join('\n') };
  };
  return { execute, calls, writes, close: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Run one case and close its fixture. */
function record(k: Knobs, extra: string[] = [], signature = SIG) {
  const f = fixture(k);
  try { return { ...f.execute(extra, signature), calls: f.calls, writes: f.writes }; } finally { f.close(); }
}

/** A refusal: non-zero, the named error, no write and no finish command printed. */
function expectRefused(r: ReturnType<typeof record>, message: string) {
  expect(r.code).toBe(1);
  expect(r.errors).toContain(message);
  expect(r.writes).toEqual([]);
  expect(r.out).not.toContain('amalit team task finish');
}

/** The valid control: both writes happen and the finish command is printed. */
function expectRecorded(r: ReturnType<typeof record>) {
  expect(r.errors).toBe('');
  expect(r.code).toBe(0);
  expect(r.writes).toEqual([`comment repos/${REPO}/issues/42/comments`, 'chat']);
  expect(r.out).toContain(`amalit team task finish ${MERGE_TASK} --outcome delivered --summary ${HEAD}`);
}

describe('#6182 record guards: the valid baseline records', () => {
  it('records a fully valid batch (the control every refusal below departs from by one fact)', () => {
    expectRecorded(record({}));
  });
});

describe('#6182 (1) bound operator mismatch (record: `opts.operator` vs the session worker name)', () => {
  it('refuses --operator naming someone other than the bound worker, before any write', () => {
    expectRefused(record({}, ['--operator', 'Someone Else']), 'bound operator session unavailable or mismatched');
  });
  it('control: --operator naming the bound worker (any case) records', () => {
    expectRecorded(record({}, ['--operator', 'maren']));
  });
});

describe('#6467 a session whose worker name is blank (record: `!session.workerName.trim()`)', () => {
  // Removing the guard leaves the identity reads to pass (the fixture's worker read answers whatever the name), so the
  // batch would record under a blank operator; each case below fails then.
  it.each([['empty', ''], ['only spaces', '   '], ['only a tab and a newline', '\t\n']])('refuses a workerName that is %s, before any write', (_label, workerName) => {
    expectRefused(record({ workerName }), 'bound operator session unavailable or mismatched');
  });
});

describe('#6182 (2) result repository vs --repo (record: `batch.repo !== opts.repo`)', () => {
  it('refuses a result for another repository than --repo, before any external call', () => {
    const r = record({}, ['--repo', 'hadron-memory/hadron-cli']);
    expectRefused(r, 'result repository does not match --repo');
    expect(r.calls).toEqual([]);
  });
  it('refuses a result for another repository when --repo is left at its default, before any external call', () => {
    const r = record({ resultRepo: 'hadron-memory/hadron-cli' });
    expectRefused(r, 'result repository does not match --repo');
    expect(r.calls).toEqual([]);
  });
  it('control: an explicit --repo equal to the result repository records', () => {
    expectRecorded(record({}, ['--repo', REPO]));
  });
});

describe('#6182 (3) newest frozen event vs the intended PR head (resolveRecordTask: `frozenHead !== expectedHead`)', () => {
  it('refuses when the newest pr.frozen event names another head than the tested PR head', () => {
    const r = record({ frozenHead: 'e'.repeat(40) });
    expectRefused(r, 'build task or frozen head for #42 is ambiguous');
    expect(r.calls.filter(([c]) => c === 'gh')).toEqual([]);
  });
  it('control: reads only the newest frozen event and records when it names the tested head', () => {
    const r = record({});
    expectRecorded(r);
    expect(r.calls).toContainEqual(['amalit', 'team', 'events', '--task', 'build', '--type', 'pr.frozen', '--newest', '--limit', '1', '--json']);
  });
});

describe('#6182 (4) chat history completeness (recordTrain: `suspectedStale !== false`, `hasOwn(page, prevBefore)`)', () => {
  it.each([
    ['suspectedStale: true', { messages: [], prevBefore: null, readState: { suspectedStale: true } }],
    ['no read state at all', { messages: [], prevBefore: null }],
  ])('refuses a chat page with %s, before any write', (_label, chatPage) => {
    expectRefused(record({ chatPage }), 'batch chat history unavailable');
  });
  it('refuses an incomplete chat page (no prevBefore field), before any write', () => {
    expectRefused(record({ chatPage: { messages: [], readState: { suspectedStale: false } } }), 'batch chat history unavailable');
  });
  it('control: a complete, fresh chat page records', () => {
    expectRecorded(record({ chatPage: { messages: [], prevBefore: null, readState: { suspectedStale: false } } }));
  });
});

describe('#6182 (5) duplicate PR numbers (recordInputs: the two `new Set(...).size` checks)', () => {
  const pr = { number: 42, head: PR_HEAD };
  it('refuses a push receipt listing the same PR twice, before any external call', () => {
    const r = record({ receiptPrs: [pr, pr] });
    expectRefused(r, 'push receipt PRs do not match test result');
    expect(r.calls).toEqual([]);
  });
  it('refuses a receipt and result that both list the same PR twice, before any external call', () => {
    // Both lists agree element for element, so only the duplicate checks in recordInputs refuse here with this message.
    const r = record({ resultPrs: [pr, pr], receiptPrs: [pr, pr] });
    expectRefused(r, 'push receipt PRs do not match test result');
    expect(r.calls).toEqual([]);
  });
  it('refuses the same PR number under two heads on both sides, before any external call', () => {
    // The keys differ (number:head), so only the number-duplicate checks refuse it in recordInputs.
    const other = { number: 42, head: 'e'.repeat(40) };
    const r = record({ resultPrs: [pr, other], receiptPrs: [other, pr] });
    expectRefused(r, 'push receipt PRs do not match test result');
    expect(r.calls).toEqual([]);
  });
  it('control: a receipt listing each PR once records', () => {
    expectRecorded(record({ receiptPrs: [pr] }));
  });
});

describe('#6182 (6) unmerged PR (recordTrain: `pr.merged !== true`)', () => {
  it('refuses an open PR even when GitHub reports a (test) merge commit inside the batch', () => {
    expectRefused(record({ pull: { merged: false, merge_commit_sha: MERGE_SHA, head: { sha: PR_HEAD } } }), 'PR #42 is not merged');
  });
  it('refuses a merged PR with no merge commit SHA', () => {
    expectRefused(record({ pull: { merged: true, merge_commit_sha: null, head: { sha: PR_HEAD } } }), 'PR #42 is not merged');
  });
  it('control: a merged PR records', () => {
    expectRecorded(record({ pull: { merged: true, merge_commit_sha: MERGE_SHA, head: { sha: PR_HEAD } } }));
  });
});

describe('#6182 behind_by kept beside status (recordTrain: both `behind_by !== 0` checks)', () => {
  // An intentionally inconsistent response (`ahead` with a non-zero behind_by): well-formed GitHub responses normally
  // don't report this, but the gate requires each check to fail closed on it.
  const inconsistent = { behind_by: 1, status: 'ahead' };
  it('refuses a batch-head comparison that says ahead but behind_by 1, before any write', () => {
    expectRefused(record({ pushed: inconsistent }), 'batch head is not proven pushed to main');
  });
  it('refuses a merge-commit comparison that says ahead but behind_by 1, before any write', () => {
    expectRefused(record({ inBatch: inconsistent }), 'PR #42 is not in this batch');
  });
  it.each([
    ['batch head', { pushed: { behind_by: 0, status: 'behind' } }, 'batch head is not proven pushed to main'],
    ['merge commit', { inBatch: { behind_by: 0, status: 'diverged' } }, 'PR #42 is not in this batch'],
  ])('refuses a %s comparison whose status is wrong with behind_by 0', (_label, knobs, message) => {
    expectRefused(record(knobs), message);
  });
  it('control: identical comparisons record', () => {
    expectRecorded(record({ pushed: { behind_by: 0, status: 'identical' }, inBatch: { behind_by: 0, status: 'identical' } }));
  });
});

describe('#6182 prior-receipt association (recordTrain: OWNER/MEMBER/COLLABORATOR filter)', () => {
  const receiptShaped = `Merge train batch ${HEAD}\nSuite: PASS; wall time: 1 seconds; dropped: none.\n\n— [Someone](https://example.com/u) · Model`;
  it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN'])(
    'an otherwise valid receipt-shaped comment by a %s author does not suppress a new receipt',
    (assoc) => {
      expectRecorded(record({ previous: [{ body: receiptShaped, assoc }] }));
    },
  );
  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('control: the same comment by an %s author is recognised and not repeated', (assoc) => {
    const r = record({ previous: [{ body: receiptShaped, assoc }] });
    expect(r.code).toBe(0);
    expect(r.writes).toEqual(['chat']);
  });
});

describe('#6182 multiline --signature', () => {
  const multiline = `${SIG}\nInjected second line`;
  it('record refuses it before any external call, the identity reads included', () => {
    const r = record({}, [], multiline);
    expectRefused(r, 'signature does not identify the bound worker');
    expect(r.calls).toEqual([]);
  });
  // #6467: a carriage return is a line break too. The LF-only case above stays green if the pattern's `[^\r\n]*` tail
  // becomes `[^\n]*`, or its name class `[^\]\r\n]+` becomes `[^\]\n]+`; each case below kills one of those two.
  it.each([
    ['in the model part, after the worker link', `${SIG}\rInjected second line`],
    ['in the worker name', SIG.replace('Maren', 'Mar\ren')],
  ])('record refuses a carriage return %s before any external call', (_where, withCr) => {
    expect(withCr).toContain('\r');
    const r = record({}, [], withCr);
    expectRefused(r, 'signature does not identify the bound worker');
    expect(r.calls).toEqual([]);
  });
  it('recordTrain refuses it before any external call', () => {
    const calls: string[][] = [];
    const batch = { head: HEAD, prs: [42], suite: 'PASS', wallSeconds: 1, dropped: [], pushedAt: '2026-01-01T00:00:00Z', signature: '— Operator\nInjected second line', mergeTasks: { 42: MERGE_TASK }, prHeads: { 42: PR_HEAD } };
    expect(() => train.recordTrain((cmd: string, a: string[]) => { calls.push([cmd, ...a]); return { code: 0, stdout: '{}', stderr: '' }; }, batch, REPO)).toThrow('invalid batch result');
    expect(calls).toEqual([]);
  });
});
