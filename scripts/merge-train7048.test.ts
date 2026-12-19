/**
 * hadron-server#7048: a superseded or cancelled build task no longer holds its pull request as BUILD_TASK_AMBIGUOUS.
 *
 * Seen on #6860 (AT0.14739 FINISHED `superseded` beside its replacement AT0.14836.1) and #6665 (the CANCELLED AT0.13353.3
 * beside AT0.13353.4). A finished or cancelled task refuses edits (TASK_ENDED), so the old task's pull-request reference
 * cannot be taken off: the script has to leave it out.
 *
 * The rule (the CHECKED gate's points 1 and 2): a root task that froze the PR is left out of the build-task candidates
 * only when its status is exactly `CANCELLED`, or its status is exactly `FINISHED` and `result.outcome` is exactly
 * `superseded`. Every other readable row stays a candidate (a STARTED task has no result; a task finished with another
 * outcome). A row whose status cannot be read, or a FINISHED row whose result cannot be read, is never left out and holds
 * the PR (DATA_UNAVAILABLE in `list`, a refusal in `record`). Both places that pick the build task apply it: `collect`
 * (for `list`) and `resolveRecordTask` (for `record`).
 *
 * Every case drives the real script through its injectable runner with fake `gh` and `hadron` output shaped like the live
 * task rows of #6860 (`status`, `result: {outcome, summary, evidence}`, `result: null` on a CANCELLED row).
 */
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as train from './merge-train.mjs';

const REPO = 'hadron-memory/hadron-server';
const N = 7048;
const URL = `https://github.com/${REPO}/pull/${N}`;
const HEAD = '7e25dab02fbdcac6f207b2cc62ea6ea45ea46581';
const OLD = 'd8ff6eac3750f4e0a242cab96c5df12f07e0c2d5';
const LIVE = '01a2813228ca723ea430c5e091790001';
const OLD_ID = '01a2813228ca723ea430c5e091790002';
const OLD_SEAT = '01a2813228ca723ea430c5e091790003';
const SEAT = '01a2813228ca723ea430c5e091790004';
const COMPLETION = '01a2813228ca723ea430c5e091790005';
const MERGE = '01a2813228ca723ea430c5e091790006';

type Task = Record<string, unknown>;

interface World {
  tasks: Task[];
  /** pr.frozen events per task id, newest first. */
  frozen: Record<string, { head: string; pullRequest: string }[]>;
}

/** The live replacement build task: STARTED, frozen at the PR head. */
const liveBuild = (over: Partial<Task> = {}): Task => ({ id: LIVE, handle: 'AT0.9.2', parentTaskId: 'external-parent', status: 'STARTED', result: null, assignee: { name: 'Braxton' }, properties: {}, ...over });
/** The old build task it replaced: by default FINISHED `superseded`, as AT0.14739 lists. */
const oldBuild = (over: Partial<Task> = {}): Task => ({
  id: OLD_ID, handle: 'AT0.9.1', parentTaskId: 'external-parent', status: 'FINISHED',
  result: { outcome: 'superseded', summary: 'Replaced by AT0.9.2', evidence: URL }, assignee: { name: 'Braxton' }, properties: {}, ...over,
});
const superseded = { status: 'FINISHED', result: { outcome: 'superseded', summary: 'Replaced by AT0.9.2', evidence: URL } };
const cancelled = { status: 'CANCELLED', result: null };

function world(old: Partial<Task> | null = superseded): World {
  const tasks: Task[] = [
    liveBuild(),
    { id: SEAT, handle: 'AT0.9.2.1', parentTaskId: LIVE, status: 'FINISHED', result: { outcome: 'approved' }, properties: { 'review.slot': 'local' } },
    { id: COMPLETION, handle: 'AT0.9.2.2', parentTaskId: LIVE, status: 'STARTED', result: null, assignee: { id: 'w-zora', name: 'Zora' }, properties: {} },
    { id: MERGE, handle: 'AT0.9.2.2.1', parentTaskId: COMPLETION, status: 'PENDING', result: null, assignee: { name: 'Xan' }, createdBy: { id: 'w-zora' }, properties: { priority: 'P3' } },
  ];
  const frozen: World['frozen'] = { [LIVE]: [{ head: HEAD, pullRequest: URL }] };
  if (old) {
    // The old build keeps its own seat: an excluded task's seats must never be read as the PR's.
    tasks.push(oldBuild(old), { id: OLD_SEAT, handle: 'AT0.9.1.1', parentTaskId: OLD_ID, status: 'FINISHED', result: { outcome: 'approved' }, properties: { 'review.slot': 'local' } });
    frozen[OLD_ID] = [{ head: OLD, pullRequest: URL }];
  }
  return { tasks, frozen };
}

function runnerFor(w: World) {
  const calls: string[][] = [];
  const ok = (stdout: string, code = 0) => ({ code, stdout, stderr: '' });
  const run = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const line = `${cmd} ${args.join(' ')}`;
    if (cmd === 'gh') {
      if (args[1] === `repos/${REPO}/pulls/${N}`) return ok(JSON.stringify({ draft: false, head: HEAD, ref: 'braxton/7048-x', state: 'clean', prState: 'open' }));
      if (args[1] === `repos/${REPO}/pulls/${N}/files?per_page=100`) return ok(JSON.stringify({ f: 'src/lib/x.ts', p: null, s: 'modified' }));
      if (args[1] === `repos/${REPO}/issues/${N}/comments?per_page=100`) return ok('');
    }
    if (cmd === 'hadron' && args[1] === 'task' && args[2] === 'list') {
      const page = (tasks: Task[]) => ok(JSON.stringify({ tasks, total: tasks.length, hasMore: false }));
      if (args.includes('--parent')) return page(w.tasks.filter((t) => t.parentTaskId === args[args.indexOf('--parent') + 1]));
      // Every task carries the PR as a pull-request reference, as on #6860; --source finds none of them.
      if (args.includes('--ref')) return page(w.tasks);
      if (args.includes('--source')) return page([]);
    }
    if (cmd === 'hadron' && args[1] === 'events') {
      const task = args[args.indexOf('--task') + 1];
      const type = args[args.indexOf('--type') + 1];
      if (type === 'pr.frozen') return ok(JSON.stringify({ events: (w.frozen[task] ?? []).map((payload) => ({ type, taskId: task, payload })), hasMore: false }));
      if (type === 'pr.ready') return ok(JSON.stringify({ events: task === LIVE ? [{ type, taskId: task, payload: { head: HEAD } }] : [], hasMore: false }));
    }
    if (cmd === 'hadron' && args[1] === 'pr' && args[2] === 'readiness') {
      const build = args[3];
      const ready = build === LIVE;
      return ok(JSON.stringify({ ready, head: HEAD, slots: [{ slot: 'local', currentTaskId: ready ? SEAT : OLD_SEAT, state: 'FINISHED', verdict: 'APPROVE', head: ready ? HEAD : OLD, counts: ready }] }));
    }
    throw new Error(`unexpected command: ${line}`);
  };
  return { run, calls };
}

function listOne(w: World) {
  const { run, calls } = runnerFor(w);
  const row = train.list(run, { repo: REPO, prs: [N], operator: 'Xan', now: Date.parse('2026-12-16T23:00:00Z') })[0];
  return { row, calls };
}
const codes = (row: { reasons: { code: string }[] }) => row.reasons.map((r) => r.code);
/** Every read the script made about a task after picking the build task: readiness, pr.ready and children. */
const buildReads = (calls: string[][], id: string) =>
  calls.filter((c) => (c[2] === 'pr' && c[4] === id) || (c[2] === 'events' && c.includes(id) && c.includes('pr.ready')) || (c[2] === 'task' && c.includes('--parent') && c.includes(id)));
const record = (w: World) => train.resolveRecordTask(runnerFor(w).run, REPO, N, HEAD, 'Xan');

describe('#7048 list: a superseded or cancelled root is not a build-task candidate (gate points 1 and 3)', () => {
  it('a FINISHED `superseded` root beside a live root: the live one is the build task and the PR is ELIGIBLE', () => {
    const { row, calls } = listOne(world(superseded));
    expect(codes(row)).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.build).toBe('AT0.9.2');
    expect(row.merge).toBe('AT0.9.2.2.1');
    expect(row.seats).toEqual([{ slot: 'local', verdict: 'APPROVE', state: 'FINISHED', task: SEAT, head: HEAD, counts: true }]);
    // Its head, readiness and ready call are judged on the live task alone; nothing reads the old task's seats.
    expect(buildReads(calls, LIVE).length).toBe(3);
    expect(buildReads(calls, OLD_ID)).toEqual([]);
  });

  it('a CANCELLED root beside a live root: the live one is the build task and the PR is ELIGIBLE', () => {
    const { row, calls } = listOne(world(cancelled));
    expect(codes(row)).toEqual([]);
    expect(row.status).toBe('ELIGIBLE');
    expect(row.build).toBe('AT0.9.2');
    expect(buildReads(calls, OLD_ID)).toEqual([]);
  });

  it('the live build task is still judged as today: its frozen head must be the PR head', () => {
    const w = world(superseded);
    w.frozen[LIVE] = [{ head: OLD, pullRequest: URL }];
    const { row } = listOne(w);
    expect(row.build).toBe('AT0.9.2');
    expect(codes(row)).toContain('HEAD_NOT_FROZEN');
  });
});

describe('#7048 list: what stays as it is (gate points 1, 2 and 4)', () => {
  it('two live roots stay BUILD_TASK_AMBIGUOUS', () => {
    expect(codes(listOne(world({ status: 'STARTED', result: null })).row)).toEqual(['BUILD_TASK_AMBIGUOUS']);
  });

  it('a root FINISHED with any other outcome stays a candidate: BUILD_TASK_AMBIGUOUS', () => {
    for (const outcome of ['succeeded', 'delivered', 'failed', 'Superseded', 'superseded ', ' superseded']) {
      expect(codes(listOne(world({ status: 'FINISHED', result: { outcome } })).row)).toEqual(['BUILD_TASK_AMBIGUOUS']);
    }
  });

  it('only the exact statuses count: a lower-case or unknown status stays a candidate', () => {
    for (const status of ['cancelled', 'PENDING', 'PARKED', 'BACKLOG', 'finished']) {
      expect(codes(listOne(world({ status, result: { outcome: 'superseded' } })).row)).toEqual(['BUILD_TASK_AMBIGUOUS']);
    }
  });

  it('a superseded root alone gives NO_BUILD_TASK, and so does a cancelled root alone', () => {
    for (const old of [superseded, cancelled]) {
      const w = world(old);
      w.tasks = w.tasks.filter((t) => t.id === OLD_ID || t.id === OLD_SEAT);
      delete w.frozen[LIVE];
      const { row, calls } = listOne(w);
      expect(codes(row)).toEqual(['NO_BUILD_TASK']);
      expect(buildReads(calls, OLD_ID)).toEqual([]);
    }
  });

  it('NO_BUILD_TASK names the excluded roots in its detail, and only when there are any (#7064)', () => {
    for (const old of [superseded, cancelled]) {
      const w = world(old);
      w.tasks = w.tasks.filter((t) => t.id === OLD_ID || t.id === OLD_SEAT);
      delete w.frozen[LIVE];
      const hold = listOne(w).row.reasons.find((h: { code: string; detail: string }) => h.code === 'NO_BUILD_TASK');
      expect(hold.detail).toContain('AT0.9.1');
      expect(hold.detail).toMatch(/left out/);
    }
    const none = world(null);
    none.tasks = [];
    delete none.frozen[LIVE];
    const bare = listOne(none).row.reasons.find((h: { code: string; detail: string }) => h.code === 'NO_BUILD_TASK');
    expect(bare.detail).not.toMatch(/AT0\.9/);
    expect(bare.detail).not.toMatch(/left out:/);
  });

  it('a sole root whose status or result cannot be read holds the PR on DATA_UNAVAILABLE (#7064)', () => {
    for (const old of [{ status: undefined }, { status: 'FINISHED', result: null }]) {
      const w = world(old);
      w.tasks = w.tasks.filter((t) => t.id === OLD_ID || t.id === OLD_SEAT);
      delete w.frozen[LIVE];
      const { row } = listOne(w);
      expect(row.status).toBe('HELD');
      expect(codes(row)).toContain('DATA_UNAVAILABLE');
      expect(codes(row)).not.toContain('NO_BUILD_TASK');
    }
  });

  it('a root whose status cannot be read is never left out, and holds the PR', () => {
    for (const status of [undefined, null, '', 7]) {
      const { row } = listOne(world({ status, result: { outcome: 'superseded' } }));
      expect(row.status).toBe('HELD');
      expect(codes(row)).toEqual(expect.arrayContaining(['DATA_UNAVAILABLE', 'BUILD_TASK_AMBIGUOUS']));
    }
  });

  it('a FINISHED root whose result cannot be read is never left out, and holds the PR', () => {
    for (const result of [undefined, null, 'superseded', {}, { outcome: null }, { outcome: 7 }]) {
      const { row } = listOne(world({ status: 'FINISHED', result }));
      expect(row.status).toBe('HELD');
      expect(codes(row)).toEqual(expect.arrayContaining(['DATA_UNAVAILABLE', 'BUILD_TASK_AMBIGUOUS']));
    }
  });

  it('a root that never froze this PR is not judged at all, whatever its row says', () => {
    const w = world({ status: undefined });
    delete w.frozen[OLD_ID];
    expect(codes(listOne(w).row)).toEqual([]);
  });
});

describe('#7048 record: resolveRecordTask applies the same rule (gate point 5)', () => {
  it('a superseded root beside a live root: record finds the live build task\'s merge task', () => {
    expect(record(world(superseded))).toBe(MERGE);
  });

  it('a cancelled root beside a live root: record finds the live build task\'s merge task', () => {
    expect(record(world(cancelled))).toBe(MERGE);
  });

  it('two live roots still refuse', () => {
    expect(() => record(world({ status: 'STARTED', result: null }))).toThrow(/ambiguous/);
    expect(() => record(world({ status: 'FINISHED', result: { outcome: 'succeeded' } }))).toThrow(/ambiguous/);
  });

  it('a superseded root alone refuses: there is no build task', () => {
    const w = world(superseded);
    w.tasks = w.tasks.filter((t) => t.id === OLD_ID || t.id === OLD_SEAT);
    delete w.frozen[LIVE];
    expect(() => record(w)).toThrow(/no build task for #7048.*left out.*AT0\.9\.1/);
    expect(() => record(w)).not.toThrow(/ambiguous/);
  });

  it('a root whose status or FINISHED result cannot be read refuses', () => {
    expect(() => record(world({ status: undefined }))).toThrow(/status/);
    expect(() => record(world({ status: 'FINISHED', result: null }))).toThrow(/result/);
    expect(() => record(world({ status: 'FINISHED', result: {} }))).toThrow(/result/);
  });
});
