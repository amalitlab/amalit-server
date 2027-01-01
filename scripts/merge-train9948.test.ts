/**
 * hadron-server#9948: a build task that FINISHED with an outcome other than `superseded` (here `ready`) and was then replaced
 * by a sibling that froze the same head no longer holds its pull request as BUILD_TASK_AMBIGUOUS.
 *
 * Seen on #9881: AT0.20466.2.5.3.1 finished `ready` at 4daa4bea; AT0.20466.2.5.3.2 froze the same head, is READY and has its
 * completion and merge task. An ended task refuses edits, so nothing could repair the old one's row.
 *
 * The rule (the CHECKED gate): the finished candidate is left out ONLY when exactly one other candidate exists, it is OPEN, it
 * froze the SAME head, and the finished one has no open completion child (its row and event readable). Every other shape stays
 * ambiguous. `list` (collect) and `record` (resolveRecordTask) pick by the same rule. Each case drives the real script through its
 * injectable runner with fake `gh` and `amalit` output.
 */
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'amalitlab/amalit-server';
const N = 9881;
const URL = `https://github.com/${REPO}/pull/${N}`;
const HEAD = '4daa4bea00000000000000000000000000000001';
const OTHER_HEAD = '4daa4bea00000000000000000000000000000002';
const FIN = '01a2000000000000000000000000f001';
const NEW = '01a2000000000000000000000000f002';
const THIRD = '01a2000000000000000000000000f003';
const NEW_SEAT = '01a2000000000000000000000000f004';
const FIN_SEAT = '01a2000000000000000000000000f005';
const COMPLETION = '01a2000000000000000000000000f006';
const MERGE = '01a2000000000000000000000000f007';
const FIN_COMPLETION = '01a2000000000000000000000000f008';

type Task = Record<string, unknown>;
interface World {
  tasks: Task[];
  frozen: Record<string, { head: string; pullRequest: string }[]>;
  /** Task ids whose `--parent` listing fails. */
  childrenFail?: string[];
  /** Task ids whose `--parent` listing answers with this raw JSON instead of a task list. */
  childrenReply?: Record<string, unknown>;
}

const fin = (over: Partial<Task> = {}): Task => ({
  id: FIN, handle: 'AT0.20466.2.5.3.1', parentTaskId: 'tracker', status: 'FINISHED',
  result: { outcome: 'ready', summary: 'ready at 4daa4bea' }, assignee: { name: 'Brooks' }, properties: {}, ...over,
});
const replacement = (over: Partial<Task> = {}): Task => ({
  id: NEW, handle: 'AT0.20466.2.5.3.2', parentTaskId: 'tracker', status: 'STARTED', result: null, assignee: { name: 'Brooks' }, properties: {}, ...over,
});

/** The #9881 shape, by default. */
function world(over: { fin?: Partial<Task>; replacement?: Partial<Task>; finHead?: string; newHead?: string } = {}): World {
  const tasks: Task[] = [
    fin(over.fin),
    { id: FIN_SEAT, handle: 'AT0.20466.2.5.3.1.1', parentTaskId: FIN, status: 'FINISHED', result: { outcome: 'approved' }, properties: { 'review.slot': 'local' } },
    replacement(over.replacement),
    { id: NEW_SEAT, handle: 'AT0.20466.2.5.3.2.1', parentTaskId: NEW, status: 'FINISHED', result: { outcome: 'approved' }, properties: { 'review.slot': 'local' } },
    { id: COMPLETION, handle: 'AT0.20466.2.5.3.2.4', parentTaskId: NEW, status: 'STARTED', result: null, assignee: { id: 'w-xia', name: 'Xia' }, properties: {} },
    { id: MERGE, handle: 'AT0.20466.2.5.3.2.4.1', parentTaskId: COMPLETION, status: 'PENDING', result: null, assignee: { name: 'Maren' }, createdBy: { id: 'w-xia' }, properties: { priority: 'P3' } },
  ];
  return {
    tasks,
    frozen: { [FIN]: [{ head: over.finHead ?? HEAD, pullRequest: URL }], [NEW]: [{ head: over.newHead ?? HEAD, pullRequest: URL }] },
  };
}

function runnerFor(w: World) {
  const calls: string[][] = [];
  const ok = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const line = `${cmd} ${args.join(' ')}`;
    if (cmd === 'gh') {
      if (args[1] === `repos/${REPO}/pulls/${N}`) return ok(JSON.stringify({ draft: false, head: HEAD, ref: 'x/9881-y', state: 'clean', prState: 'open' }));
      if (args[1] === `repos/${REPO}/pulls/${N}/files?per_page=100`) return ok(JSON.stringify({ f: 'src/lib/x.ts', p: null, s: 'modified' }));
      if (args[1] === `repos/${REPO}/issues/${N}/comments?per_page=100`) return ok('');
    }
    if (cmd === 'amalit' && args[1] === 'task' && args[2] === 'list') {
      const page = (tasks: Task[]) => ok(JSON.stringify({ tasks, total: tasks.length, hasMore: false }));
      if (args.includes('--parent')) {
        const parent = args[args.indexOf('--parent') + 1];
        if (w.childrenFail?.includes(parent)) return ok('not json', 0);
        if (w.childrenReply && parent in w.childrenReply) return ok(JSON.stringify(w.childrenReply[parent]));
        return page(w.tasks.filter((t) => t.parentTaskId === parent));
      }
      if (args.includes('--ref')) return page(w.tasks);
      if (args.includes('--source')) return page([]);
    }
    if (cmd === 'amalit' && args[1] === 'events') {
      const task = args[args.indexOf('--task') + 1];
      const type = args[args.indexOf('--type') + 1];
      if (type === 'pr.frozen') return ok(JSON.stringify({ events: (w.frozen[task] ?? []).map((payload) => ({ type, taskId: task, payload })), hasMore: false }));
      if (type === 'pr.ready') return ok(JSON.stringify({ events: task === NEW ? [{ type, taskId: task, payload: { head: HEAD } }] : [], hasMore: false }));
    }
    if (cmd === 'amalit' && args[1] === 'pr' && args[2] === 'readiness') {
      const ready = args[3] === NEW;
      return ok(JSON.stringify({ ready, head: HEAD, slots: [{ slot: 'local', currentTaskId: NEW_SEAT, state: 'FINISHED', verdict: 'APPROVE', head: HEAD, counts: ready }] }));
    }
    throw new Error(`unexpected command: ${line}`);
  };
  return { run, calls };
}

const listOne = (w: World) => train.list(runnerFor(w).run, { repo: REPO, prs: [N], operator: 'Maren', now: Date.parse('2027-01-01T08:00:00Z') })[0];
const codes = (row: { reasons: { code: string }[] }) => row.reasons.map((r) => r.code);
const record = (w: World) => train.resolveRecordTask(runnerFor(w).run, REPO, N, HEAD, 'Maren');
const open = (status: string) => ({ status, result: null });

describe('#9948 the #9881 shape: a replaced build FINISHED `ready` leaves the candidates', () => {
  it('list: the replacement is the build task and the PR is ELIGIBLE', () => {
    const row = listOne(world());
    expect(codes(row)).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.build).toBe('AT0.20466.2.5.3.2');
    expect(row.merge).toBe('AT0.20466.2.5.3.2.4.1');
  });

  it('list: the replacement is judged on its OWN readiness and pr.ready: a finished build\'s stale call cannot pass it', () => {
    const w = world();
    const { run, calls } = runnerFor(w);
    const row = train.list(run, { repo: REPO, prs: [N], operator: 'Maren', now: Date.parse('2027-01-01T08:00:00Z') })[0];
    expect(row.build).toBe('AT0.20466.2.5.3.2');
    const readsOf = (id: string) => calls.filter((c) => (c[2] === 'pr' && c[4] === id) || (c[2] === 'events' && c.includes(id) && c.includes('pr.ready')));
    expect(readsOf(NEW).length).toBe(2);
    expect(readsOf(FIN)).toEqual([]);
  });

  it('list: the replacement NOT ready holds the PR as NOT_READY (the finished one cannot make it pass)', () => {
    const w = world();
    w.tasks = w.tasks.filter((t) => t.id !== COMPLETION && t.id !== MERGE);
    const row = listOne(w);
    expect(row.build).toBe('AT0.20466.2.5.3.2');
    expect(row.status).toBe('HELD');
    expect(codes(row)).not.toContain('BUILD_TASK_AMBIGUOUS');
  });

  it('record: resolves the replacement\'s merge task', () => {
    expect(record(world())).toBe(MERGE);
  });

  it('the same for any other readable outcome but `superseded`, and a PENDING replacement', () => {
    for (const outcome of ['succeeded', 'delivered', 'failed', 'Superseded']) {
      const w = world({ fin: { result: { outcome } }, replacement: open('PENDING') });
      expect(listOne(w).build).toBe('AT0.20466.2.5.3.2');
      expect(record(w)).toBe(MERGE);
    }
  });
});

describe('#9948 what stays BUILD_TASK_AMBIGUOUS (pinned)', () => {
  const stays = (w: World) => {
    expect(codes(listOne(w))).toEqual(['BUILD_TASK_AMBIGUOUS']);
    expect(() => record(w)).toThrow(/ambiguous/);
  };

  it('two OPEN candidates froze the same head', () => {
    stays(world({ fin: open('STARTED') }));
  });

  it('a finished candidate and an open one froze DIFFERENT heads', () => {
    stays(world({ newHead: OTHER_HEAD }));
    stays(world({ finHead: OTHER_HEAD }));
  });

  it('two FINISHED candidates at the same head (no open one)', () => {
    stays(world({ replacement: { status: 'FINISHED', result: { outcome: 'ready' } } }));
  });

  it('two or more other candidates exist', () => {
    const w = world();
    w.tasks.push({ id: THIRD, handle: 'AT0.20466.2.5.3.3', parentTaskId: 'tracker', status: 'STARTED', result: null, assignee: { name: 'Brooks' }, properties: {} });
    w.frozen[THIRD] = [{ head: HEAD, pullRequest: URL }];
    stays(w);
  });

  it('the finished one has an open completion child (PENDING, STARTED, or a status nobody can read)', () => {
    for (const child of [open('PENDING'), open('STARTED'), { status: null, result: null }, { status: 'BLOCKED', result: null }]) {
      const w = world();
      w.tasks.push({ id: FIN_COMPLETION, handle: 'AT0.20466.2.5.3.1.2', parentTaskId: FIN, properties: {}, ...child });
      stays(w);
    }
  });

  it('a finished completion child does not hold it (an ended build\'s completion is over)', () => {
    const w = world();
    w.tasks.push({ id: FIN_COMPLETION, handle: 'AT0.20466.2.5.3.1.2', parentTaskId: FIN, status: 'FINISHED', result: { outcome: 'delivered' }, properties: {} });
    expect(listOne(w).build).toBe('AT0.20466.2.5.3.2');
  });

  it('the finished one\'s children cannot be read: list holds the PR, record refuses (fail closed)', () => {
    const w = world();
    w.childrenFail = [FIN];
    const row = listOne(w);
    expect(row.status).toBe('HELD');
    expect(codes(row)).toEqual(expect.arrayContaining(['DATA_UNAVAILABLE']));
    expect(() => record(w)).toThrow();
  });

  it('the finished one\'s children reply has no tasks array, or says hasMore: list holds the PR as record does (never "no children")', () => {
    for (const reply of [{}, { total: 0 }, { tasks: [], hasMore: true }, { tasks: [] }, { tasks: 'x', hasMore: false }]) {
      const w = world();
      w.childrenReply = { [FIN]: reply };
      const row = listOne(w);
      expect(row.status).toBe('HELD');
      expect(codes(row)).toEqual(expect.arrayContaining(['DATA_UNAVAILABLE']));
      expect(() => record(w)).toThrow();
    }
  });

  it('an open SEAT child of the finished build is not a completion child: it does not hold it', () => {
    const w = world();
    w.tasks.push({ id: FIN_COMPLETION, handle: 'AT0.20466.2.5.3.1.2', parentTaskId: FIN, status: 'STARTED', result: null, properties: { 'review.slot': 'qa' } });
    expect(listOne(w).build).toBe('AT0.20466.2.5.3.2');
    expect(record(w)).toBe(MERGE);
  });

  it('the finished row\'s result cannot be read: still held on it, never left out', () => {
    const w = world({ fin: { result: null } });
    expect(listOne(w).status).toBe('HELD');
    expect(() => record(w)).toThrow(/cannot be read/);
  });

  it('an empty frozen head never matches', () => {
    stays(world({ finHead: '', newHead: '' }));
  });

  it('the finished one alone stays the only candidate (nothing replaced it): not ambiguity, not left out', () => {
    const w = world();
    w.tasks = w.tasks.filter((t) => t.id !== NEW && t.id !== NEW_SEAT && t.id !== COMPLETION && t.id !== MERGE);
    delete w.frozen[NEW];
    const row = listOne(w);
    expect(row.build).toBe('AT0.20466.2.5.3.1');
    expect(codes(row)).not.toContain('BUILD_TASK_AMBIGUOUS');
  });
});

describe('#9948 replacedFinishedBuilds, directly', () => {
  const pair = (status: string, head: string) => ({ task: { id: status + head, status, handle: status }, payload: { head } });
  const none = () => [];
  it('leaves out the finished one of a finished-and-open pair at the same head, whichever comes first', () => {
    const a = pair('FINISHED', 'h1');
    const b = pair('STARTED', 'h1');
    expect(train.replacedFinishedBuilds([a, b], none)).toEqual([a]);
    expect(train.replacedFinishedBuilds([b, a], none)).toEqual([a]);
  });
  it('touches nothing otherwise', () => {
    expect(train.replacedFinishedBuilds([pair('FINISHED', 'h1')], none)).toEqual([]);
    expect(train.replacedFinishedBuilds([pair('FINISHED', 'h1'), pair('STARTED', 'h2')], none)).toEqual([]);
    expect(train.replacedFinishedBuilds([pair('STARTED', 'h1'), pair('STARTED', 'h1')], none)).toEqual([]);
    expect(train.replacedFinishedBuilds([pair('FINISHED', 'h1'), pair('FINISHED', 'h1')], none)).toEqual([]);
    expect(train.replacedFinishedBuilds([pair('FINISHED', 'h1'), pair('STARTED', 'h1'), pair('PENDING', 'h1')], none)).toEqual([]);
  });
  it('reads the finished one\'s children only in the one shape that could leave it out', () => {
    let reads = 0;
    const count = () => { reads += 1; return []; };
    train.replacedFinishedBuilds([pair('STARTED', 'h1'), pair('STARTED', 'h1')], count);
    train.replacedFinishedBuilds([pair('FINISHED', 'h1'), pair('STARTED', 'h2')], count);
    expect(reads).toBe(0);
    train.replacedFinishedBuilds([pair('FINISHED', 'h1'), pair('STARTED', 'h1')], count);
    expect(reads).toBe(1);
  });
});
