/**
 * hadron-server#8484: the merge train picks the build task by its `pr.frozen`, not by being the root of the carrying set.
 *
 * Seen on #7887 (a dependabot PR): the tracker AT0.17911 carried the PR and was the only root, it had no `pr.frozen`, and
 * its frozen child build task was never a candidate: NO_BUILD_TASK. The rule (the CHECKED gate): among the tasks that
 * carry the PR and have a `pr.frozen` for it, take those with no frozen ancestor (the topmost frozen task of each chain),
 * then apply `buildTaskCandidacy` (#7048) and the multi-build handling unchanged. Both pickers follow it: `collect` (for
 * `list`) and `resolveRecordTask` (for `record`).
 */
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'amalitlab/amalit-server';
const N = 8484;
const URL = `https://github.com/${REPO}/pull/${N}`;
const HEAD = '28354d723dd2706bc5bc7df92acea012c35f288b';
const id = (n: number) => `01a2aab60f297d52b76af91782e1${String(n).padStart(4, '0')}`;
const TRACKER = id(1);
const BUILD = id(2);
const SEAT = id(3);
const COMPLETION = id(4);
const MERGE = id(5);
const OTHER_BUILD = id(6);

type Task = Record<string, unknown>;
interface World { tasks: Task[]; frozen: Record<string, { head: string; pullRequest: string }[]> }

const task = (n: number, handle: string, parentTaskId: string | null, over: Task = {}): Task =>
  ({ id: id(n), handle, parentTaskId, status: 'STARTED', result: null, assignee: { name: 'Bronwyn' }, properties: {}, ...over });
const completionTasks = (build: string): Task[] => [
  task(3, 'AT0.1.1.1', build, { status: 'FINISHED', result: { outcome: 'approved' }, properties: { 'review.slot': 'local' } }),
  task(4, 'AT0.1.1.2', build, { assignee: { id: 'w-zora', name: 'Zora' } }),
  task(5, 'AT0.1.1.2.1', COMPLETION, { status: 'PENDING', assignee: { name: 'Xan' }, createdBy: { id: 'w-zora' }, properties: { priority: 'P3' } }),
];
const frozenAt = (head = HEAD) => [{ head, pullRequest: URL }];

function runnerFor(w: World) {
  const ok = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
  return (cmd: string, args: string[]) => {
    if (cmd === 'gh') {
      if (args[1] === `repos/${REPO}/pulls/${N}`) return ok(JSON.stringify({ draft: false, head: HEAD, ref: 'dependabot/x', state: 'clean', prState: 'open' }));
      if (args[1] === `repos/${REPO}/pulls/${N}/files?per_page=100`) return ok(JSON.stringify({ f: 'package.json', p: null, s: 'modified' }));
      if (args[1] === `repos/${REPO}/issues/${N}/comments?per_page=100`) return ok('');
    }
    if (cmd === 'amalit' && args[1] === 'task' && args[2] === 'list') {
      const page = (tasks: Task[]) => ok(JSON.stringify({ tasks, total: tasks.length, hasMore: false }));
      if (args.includes('--parent')) return page(w.tasks.filter((t) => t.parentTaskId === args[args.indexOf('--parent') + 1]));
      if (args.includes('--ref')) return page(w.tasks);
      if (args.includes('--source')) return page([]);
    }
    if (cmd === 'amalit' && args[1] === 'events') {
      const t = args[args.indexOf('--task') + 1];
      const type = args[args.indexOf('--type') + 1];
      if (type === 'pr.frozen') return ok(JSON.stringify({ events: (w.frozen[t] ?? []).map((payload) => ({ type, taskId: t, payload })), hasMore: false }));
      if (type === 'pr.ready') return ok(JSON.stringify({ events: (w.frozen[t] ?? []).length ? [{ type, taskId: t, payload: { head: HEAD } }] : [], hasMore: false }));
    }
    if (cmd === 'amalit' && args[1] === 'pr' && args[2] === 'readiness') return ok(JSON.stringify({ ready: true, head: HEAD, slots: [{ slot: 'local', currentTaskId: SEAT, state: 'FINISHED', verdict: 'APPROVE', head: HEAD, counts: true }] }));
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  };
}
const listOne = (w: World) => train.list(runnerFor(w), { repo: REPO, prs: [N], operator: 'Xan', now: Date.parse('2026-12-25T01:00:00Z') })[0];
const record = (w: World) => train.resolveRecordTask(runnerFor(w), REPO, N, HEAD, 'Xan');
const codes = (row: { reasons: { code: string }[] }) => row.reasons.map((r) => r.code);

/** The dependabot shape: a tracker carries the PR and has no pr.frozen; its child build task froze it. */
const trackerWorld = (): World => ({
  tasks: [task(1, 'AT0.1', null, { parentTaskId: 'external-parent' }), task(2, 'AT0.1.1', TRACKER), ...completionTasks(BUILD)],
  frozen: { [BUILD]: frozenAt() },
});

describe('#8484 a tracker that carries the PR no longer hides its frozen child build task', () => {
  it('list: the frozen child is the build task and the PR is ELIGIBLE, not NO_BUILD_TASK', () => {
    const row = listOne(trackerWorld());
    expect(codes(row)).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.build).toBe('AT0.1.1');
  });

  it('record: the same child is the build task, and its open merge task is found', () => {
    expect(record(trackerWorld())).toBe(MERGE);
  });
});

describe('#8484 a chain with two frozen tasks: the topmost frozen one is the build task', () => {
  const chain = (): World => ({
    tasks: [task(1, 'AT0.1', null, { parentTaskId: 'external-parent' }), task(2, 'AT0.1.1', TRACKER), ...completionTasks(TRACKER)],
    frozen: { [TRACKER]: frozenAt(), [BUILD]: frozenAt() },
  });

  it('list: the tracker froze and so did its child; only the tracker counts, so the PR is not BUILD_TASK_AMBIGUOUS', () => {
    const row = listOne(chain());
    expect(codes(row)).not.toContain('BUILD_TASK_AMBIGUOUS');
    expect(row.build).toBe('AT0.1');
  });

  it('record: the topmost frozen task is the one build task', () => {
    expect(record(chain())).toBe(MERGE);
  });
});

describe('#8484 unchanged: a plain root build task, and two roots that both froze', () => {
  const plain = (): World => ({ tasks: [task(2, 'AT0.1.1', null, { parentTaskId: 'external-parent' }), ...completionTasks(BUILD)], frozen: { [BUILD]: frozenAt() } });

  it('a root that froze is the build task, as before', () => {
    const row = listOne(plain());
    expect(row.build).toBe('AT0.1.1');
    expect(record(plain())).toBe(MERGE);
  });

  it('two separate roots that both froze the PR are still BUILD_TASK_AMBIGUOUS', () => {
    const w = plain();
    w.tasks.push(task(6, 'AT0.2', null, { parentTaskId: 'external-parent' }));
    w.frozen[OTHER_BUILD] = frozenAt();
    expect(codes(listOne(w))).toContain('BUILD_TASK_AMBIGUOUS');
    expect(() => record(w)).toThrow(/ambiguous/);
  });

  it('a task that never froze the PR is never a build task, root or not', () => {
    const w = plain();
    w.frozen = {};
    expect(codes(listOne(w))).toContain('NO_BUILD_TASK');
  });
});
