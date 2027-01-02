/**
 * hadron-server#9989 (follow-up of #9948/#9951): two pins on the replaced-build rule, no behaviour change.
 *
 * (1) ORDER (SECURITY F1): `collect` must not run the rule when a build row is unreadable (`unreadableBuild`), and `record`
 *     (which throws on an unreadable row) must not run it either. Seen as: no `--parent` listing of the finished build.
 * (2) SEATS (SECURITY F1): a review seat child of the finished build is never counted as open.
 * (3) ENDED CHILDREN (#10160, LOCAL F1 on #9989): a FINISHED or CANCELLED non-seat child does not hold the PR.
 * The wording of the rule (any open non-seat child, not only a completion child) is in `replacedFinishedBuilds`'s doc.
 */
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'amalitlab/amalit-server';
const N = 9881;
const URL = `https://github.com/${REPO}/pull/${N}`;
const HEAD = '4daa4bea00000000000000000000000000000001';
const FIN = '01a2000000000000000000000000f001';
const NEW = '01a2000000000000000000000000f002';

type Task = Record<string, unknown>;

/** The #9881 shape with an UNREADABLE finished row: status FINISHED, result missing. Without the order guard the rule would leave it out. */
function runnerUnreadable() {
  const calls: string[][] = [];
  const tasks: Task[] = [
    { id: FIN, handle: 'AT.1', parentTaskId: 't', status: 'FINISHED', result: null, properties: {} },
    { id: NEW, handle: 'AT.2', parentTaskId: 't', status: 'STARTED', result: null, properties: {} },
  ];
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd === 'gh') {
      if (args[1] === `repos/${REPO}/pulls/${N}`) return ok(JSON.stringify({ draft: false, head: HEAD, ref: 'x/9881-y', state: 'clean', prState: 'open' }));
      if (args[1] === `repos/${REPO}/pulls/${N}/files?per_page=100`) return ok(JSON.stringify({ f: 'src/lib/x.ts', p: null, s: 'modified' }));
      if (args[1] === `repos/${REPO}/issues/${N}/comments?per_page=100`) return ok('');
    }
    if (cmd === 'amalit' && args[1] === 'task' && args[2] === 'list') {
      const page = (t: Task[]) => ok(JSON.stringify({ tasks: t, total: t.length, hasMore: false }));
      if (args.includes('--parent')) return page([]);
      if (args.includes('--ref')) return page(tasks);
      if (args.includes('--source')) return page([]);
    }
    if (cmd === 'amalit' && args[1] === 'events') {
      const task = args[args.indexOf('--task') + 1];
      if (args[args.indexOf('--type') + 1] === 'pr.frozen') return ok(JSON.stringify({ events: [{ type: 'pr.frozen', taskId: task, payload: { head: HEAD, pullRequest: URL } }], hasMore: false }));
      return ok(JSON.stringify({ events: [], hasMore: false }));
    }
    if (cmd === 'amalit' && args[1] === 'pr' && args[2] === 'readiness') return ok(JSON.stringify({ ready: false, head: HEAD, slots: [] }));
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  };
  return { run, calls };
}
const parentReads = (calls: string[][]) => calls.filter((c) => c.includes('--parent') && c[c.indexOf('--parent') + 1] === FIN);

describe('#9989 the replaced-build rule does not run on an unreadable build row', () => {
  it('list: no children read of the finished build, and both candidates stay (the PR is held)', () => {
    const { run, calls } = runnerUnreadable();
    const row = train.list(run, { repo: REPO, prs: [N], operator: 'Maren', now: Date.parse('2027-01-01T08:00:00Z') })[0];
    expect(parentReads(calls)).toEqual([]);
    expect(row.status).toBe('HELD');
    expect(row.build).not.toBe('AT.2');
  });

  it('record: refuses on the unreadable row before any children read', () => {
    const { run, calls } = runnerUnreadable();
    expect(() => train.resolveRecordTask(run, REPO, N, HEAD, 'Maren')).toThrow(/cannot be read/);
    expect(parentReads(calls)).toEqual([]);
  });
});

describe('#9989 seat children of the finished build are not counted as open', () => {
  const pair = (status: string) => ({ task: { id: status, status, handle: status }, payload: { head: 'h1' } });
  const child = (status: unknown, slot?: string) => ({ id: 'c', status, result: null, properties: slot ? { 'review.slot': slot } : {} });
  it('an open seat child (any slot, any open status) does not hold it', () => {
    for (const slot of ['local', 'blind', 'qa', 'security'])
      for (const status of ['PENDING', 'STARTED', null]) {
        const a = pair('FINISHED');
        expect(train.replacedFinishedBuilds([a, pair('STARTED')], () => [child(status, slot)])).toEqual([a]);
      }
  });
  it('an open non-seat child holds it, whatever it is called (the wider, fail-closed reading)', () => {
    for (const status of ['PENDING', 'STARTED', null]) {
      expect(train.replacedFinishedBuilds([pair('FINISHED'), pair('STARTED')], () => [child(status)])).toEqual([]);
    }
  });
  it('an ended non-seat child (FINISHED or CANCELLED) does not hold it (#10160)', () => {
    for (const statuses of [['FINISHED'], ['CANCELLED'], ['FINISHED', 'CANCELLED']]) {
      const a = pair('FINISHED');
      expect(train.replacedFinishedBuilds([a, pair('STARTED')], () => statuses.map((s) => child(s)))).toEqual([a]);
    }
  });
});
