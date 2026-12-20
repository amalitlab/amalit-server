/**
 * hadron-server#6052 (the gate's second script): `merge-train-operator-close-out-train.mjs`, moved into `scripts/` so it
 * has a source commit.
 *
 * The mechanical close-out of a pushed train (run-a-merge-train steps 9 to 12): verify every PR merged and is on main,
 * comment on each PR, leave evidence on each issue the merge task says it closes, finish each merge task `delivered`,
 * create the QA task, post the chat line, remove the worktree, mark the train done. Dry run unless `--apply`; resumable
 * through a state file, so a second run repeats nothing.
 *
 * Every test drives the script through its injected runner, file system and sleep; the fake records every call.
 */
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as closeOut from './merge-train-operator-close-out-train.mjs';

const REPO = 'amalitlab/hadron-server';
const HOME = '/var/tmp/mt-test';
const TRAIN = 'train-20261206-1';
const BATCH = 'abcdef0123456789abcdef0123456789abcdef01';
const BASE = '1111111111222222222233333333334444444444';
const SUITE_PATH = '/var/tmp/mt-test/suite.json';
const STATE = `${HOME}/state/closeout-${TRAIN}.json`;
const TRAIN_STATE = `${HOME}/state/train.json`;

interface Pr { n: number; merged: boolean; head: string; merge: string; onMain: boolean; issueState?: string }
interface MergeTask { handle: string; id: string; title: string; assignee: string; createdAt: string; status: string; description: string }
interface World {
  suite: Record<string, unknown>;
  prs: Pr[];
  /** merge and build tasks carrying each PR (task list --ref) */
  tasks: Record<number, MergeTask[]>;
  /** build-task handles carrying each PR, besides the merge tasks */
  builds: Record<number, string[]>;
  /** comment bodies already on each PR or issue */
  comments: Record<number, string[]>;
  /** status a task read returns at the moment of acting (default: the listed status) */
  statusAtAct?: Record<string, string>;
  /** root tasks the operator created */
  created: { title: string; status: string }[];
  /** how many `task get` calls fail before the API reads stable */
  unstableReads?: number;
  /** the stability probe's reads in order (true reads, false fails as a 503); after the list, every read succeeds */
  probes?: boolean[];
  issueStates?: Record<number, string>;
  /** when set, `task list --ref` answers only for PR URLs under this owner (tasks recorded before the org rename, #7273) */
  refOwner?: string;
}

const H1 = 'a'.repeat(40); const H2 = 'b'.repeat(40);
const M1 = 'c'.repeat(40); const M2 = 'd'.repeat(40);

function world(over: Partial<World> = {}): World {
  return {
    suite: { suite: 'PASS', batchHead: BATCH, baseMain: BASE, wallSeconds: 1500, flaky: ['x'] },
    prs: [
      { n: 6001, merged: true, head: H1, merge: M1, onMain: true },
      { n: 6002, merged: true, head: H2, merge: M2, onMain: true },
    ],
    tasks: {
      6001: [
        { handle: 'AT0.1.9.1', id: 'id-6001', title: 'Merge hadron-server#6001', assignee: 'maren', createdAt: '2026-12-06T10:00:00Z', status: 'STARTED', description: 'Closes #5001, #5002 and #5003.\nKnown limits: QA ran no live stack.' },
        // an older merge task for the same PR, and one of another operator: neither is chosen
        { handle: 'AT0.1.8.1', id: 'id-old', title: 'Merge hadron-server#6001', assignee: 'Maren', createdAt: '2026-12-05T10:00:00Z', status: 'FINISHED', description: 'Closes #9999.' },
        { handle: 'AT0.1.9.2', id: 'id-other', title: 'Merge hadron-server#6001', assignee: 'Otto', createdAt: '2026-12-06T11:00:00Z', status: 'PENDING', description: 'Closes #9998.' },
      ],
      6002: [
        { handle: 'AT0.2.4.1', id: 'id-6002', title: 'Merge hadron-server#6002', assignee: 'Maren', createdAt: '2026-12-06T10:00:00Z', status: 'PENDING', description: 'Closes no issue; Refs #5100.' },
      ],
    },
    builds: { 6001: ['AT0.1', 'AT0.12'], 6002: ['AT0.2'] },
    comments: {},
    created: [],
    ...over,
  };
}

const WRITE_PREFIXES = [
  'gh pr comment', 'gh issue comment', 'hadron team task start', 'hadron team task finish', 'hadron team task create',
  'hadron team chat post', 'git worktree remove', 'git worktree prune',
];

function fake(w: World, files: Record<string, string> = {}) {
  const calls: string[][] = [];
  const fsWrites: string[] = [];
  let reads = 0;
  const allTasks = () => Object.values(w.tasks).flat();
  const run = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    const a = args.join(' ');
    if (cmd === 'git' && a === 'fetch -q origin main') return '';
    if (cmd === 'git' && args[0] === 'log') {
      const n = Number(/#(\d+) $/.exec(args[5])?.[1]);
      return `${w.prs.find((p) => p.n === n)?.merge ?? ''}\n`;
    }
    if (cmd === 'git' && args[0] === 'merge-base') {
      if (w.prs.find((p) => p.head === args[2])?.onMain) return '';
      throw new Error('not an ancestor');
    }
    if (cmd === 'git' && args[0] === 'worktree') return '';
    if (cmd === 'gh' && args[0] === 'api' && /pulls\/\d+$/.test(args[1])) {
      const p = w.prs.find((x) => x.n === Number(/(\d+)$/.exec(args[1])?.[1]));
      if (!p) throw new Error('404');
      return JSON.stringify({ m: p.merged, head: p.head });
    }
    if (cmd === 'gh' && args[0] === 'api' && /issues\/\d+\/comments$/.test(args[1])) {
      return (w.comments[Number(/issues\/(\d+)/.exec(args[1])?.[1])] ?? []).join('\n');
    }
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'view') return `${w.issueStates?.[Number(args[2])] ?? 'CLOSED'}\n`;
    if (cmd === 'gh' && (a.startsWith('pr comment') || a.startsWith('issue comment'))) return 'https://github.com/x#issuecomment-1\n';
    if (cmd === 'hadron' && a === 'team task mine --json') return JSON.stringify([]);
    if (cmd === 'hadron' && a.startsWith('team task list --ref ')) {
      const n = Number(/pull\/(\d+)$/.exec(args[4])?.[1]);
      if (w.refOwner && !args[4].startsWith(`https://github.com/${w.refOwner}/`)) return `note line\n[]`;
      const rows = [
        ...(w.tasks[n] ?? []).map((t) => ({ id: t.id, handle: t.handle, title: t.title, assignee: { name: t.assignee }, createdAt: t.createdAt, status: t.status })),
        ...(w.builds[n] ?? []).map((handle) => ({ id: `id-${handle}`, handle, title: `Build hadron-server#${n}`, assignee: { name: 'Byron' } })),
      ];
      return `note line\n${JSON.stringify(rows)}`;
    }
    if (cmd === 'hadron' && a.startsWith('team task list --creator ')) return JSON.stringify(w.created);
    if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'task' && args[2] === 'get') {
      reads += 1;
      // The fact phase reads each PR's merge task once (two reads); the reads after it are the stability probe, and the
      // first `unstableReads` of those fail as a deploy's 503 would.
      if (reads > 2 && (w.unstableReads ?? 0) > 0) {
        w.unstableReads = (w.unstableReads ?? 0) - 1;
        throw new Error('503');
      }
      if (reads > 2 && w.probes?.length && w.probes.shift() === false) throw new Error('503');
      const t = allTasks().find((x) => x.handle === args[3] || x.id === args[3]);
      if (!t) throw new Error('not found');
      const late = calls.filter((c) => c[0] === 'hadron' && c[3] === 'get' && c[4] === args[3]).length > 1;
      const status = late ? (w.statusAtAct?.[t.handle] ?? t.status) : t.status;
      return JSON.stringify({ id: t.id, handle: t.handle, status, description: t.description });
    }
    if (cmd === 'hadron' && args[0] === 'team' && args[1] === 'pr' && args[2] === 'readiness') {
      return JSON.stringify({ ready: true, slots: [{ slot: 'local', verdict: 'APPROVE' }, { slot: 'qa', state: 'PASS' }] });
    }
    if (cmd === 'hadron' && (a.startsWith('team task start ') || a.startsWith('team task finish ') || a.startsWith('team task create ') || a.startsWith('team chat post '))) return 'ok\n';
    throw new Error(`unexpected call: ${cmd} ${a}`);
  };
  const store: Record<string, string> = { [SUITE_PATH]: JSON.stringify(w.suite), ...files };
  const fs = {
    exists: (p: string) => p in store,
    read: (p: string) => { if (!(p in store)) throw new Error(`ENOENT ${p}`); return store[p]; },
    write: (p: string, s: string) => { fsWrites.push(p); store[p] = s; },
  };
  const writes = () => calls.filter((c) => WRITE_PREFIXES.some((p) => c.join(' ').startsWith(p)));
  return { run, calls, fs, store, fsWrites, writes };
}

function go(w: World, apply: boolean, extra: Record<string, unknown> = {}, files: Record<string, string> = {}) {
  const f = fake(w, files);
  const lines: string[] = []; const errs: string[] = []; const sleeps: number[] = [];
  let code: number | undefined; let thrown: unknown;
  try {
    code = closeOut.closeOutTrain(f.run, {
      operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], dropped: [], worktree: undefined, apply,
      home: HOME, fs: f.fs, sleep: (ms: number) => sleeps.push(ms), log: (s: string) => lines.push(s), err: (s: string) => errs.push(s), ...extra,
    });
  } catch (e) { thrown = e; }
  return { ...f, lines, errs, sleeps, code, thrown };
}

const short = (c: string[]) => c.slice(0, 5).join(' ');

describe('#6052 close-out: refusals before any write', () => {
  it('a suite that is not PASS exits 3 and calls nothing', () => {
    const r = go(world({ suite: { suite: 'FAIL', batchHead: BATCH, baseMain: BASE, wallSeconds: 10 } }), true);
    expect(r.code).toBe(3);
    expect(r.errs).toEqual(['suite is FAIL, not PASS: nothing to close out']);
    expect(r.calls).toEqual([]);
    expect(r.fsWrites).toEqual([]);
  });

  const problems: [string, (w: World) => void][] = [
    ['a PR not merged', (w) => { w.prs[1].merged = false; }],
    ['a PR head not on main', (w) => { w.prs[1].onMain = false; }],
    ['no merge commit on main', (w) => { w.prs[1].merge = ''; }],
    ['no merge task of this operator', (w) => { w.tasks[6002][0].assignee = 'Otto'; }],
  ];
  for (const [name, mutate] of problems) {
    it(`${name}: exits 4 naming the PR, nothing written`, () => {
      const w = world(); mutate(w);
      const r = go(w, true);
      expect(r.code).toBe(4);
      expect(r.errs).toEqual(['stopping: #6002 not verifiably merged or has no merge task of yours']);
      expect(r.writes()).toEqual([]);
      expect(r.fsWrites).toEqual([]);
      expect(r.sleeps).toEqual([]);
    });
  }
});

describe('#6052 close-out: facts', () => {
  it('reads Closes lists, not Refs; picks the newest merge task of this operator, any case', () => {
    const r = go(world(), false);
    expect(r.lines).toContain(`#6001: merged=true ancestor=y merge=${M1.slice(0, 10)} task=AT0.1.9.1 closes=[5001,5002,5003]`);
    expect(r.lines).toContain(`#6002: merged=true ancestor=y merge=${M2.slice(0, 10)} task=AT0.2.4.1 closes=[]`);
  });

  it('hadron-internal#147 / #7273: a merge task recorded under the old owner hadron-memory is found for an amalitlab repo', () => {
    // Under a lookup that names only the given owner, no task is found and every PR is a PROBLEM.
    const r = go(world({ refOwner: 'hadron-memory' }), false);
    expect(r.lines).toContain(`#6001: merged=true ancestor=y merge=${M1.slice(0, 10)} task=AT0.1.9.1 closes=[5001,5002,5003]`);
    expect(r.lines).toContain(`#6002: merged=true ancestor=y merge=${M2.slice(0, 10)} task=AT0.2.4.1 closes=[]`);
    expect(r.lines.some((l) => l.includes('PROBLEM'))).toBe(false);
  });

  it('a merge task titled Land is found like one titled Merge (the saved copy of 2026-12-10)', () => {
    const w = world();
    w.tasks[6002][0].title = 'Land hadron-server#6002';
    const r = go(w, false);
    expect(r.code).toBe(0);
    expect(r.lines).toContain(`#6002: merged=true ancestor=y merge=${M2.slice(0, 10)} task=AT0.2.4.1 closes=[]`);
  });

  it('a task titled Landing, or naming another PR, is not a merge task', () => {
    const w = world();
    w.tasks[6002][0].title = 'Landing hadron-server#6002';
    expect(go(w, false).code).toBe(4);
    w.tasks[6002][0].title = 'Land hadron-server#60021';
    expect(go(w, false).code).toBe(4);
  });

  it('warns about a closed issue that is still open, and carries on', () => {
    const r = go(world({ issueStates: { 5002: 'OPEN' } }), false);
    expect(r.code).toBe(0);
    expect(r.lines).toContain('WARNING #5002 (closed by #6001) reads OPEN, not CLOSED: close it by hand with evidence');
  });
});

describe('#6052 close-out: dry run', () => {
  it('names every step and writes nothing, not even its state file', () => {
    const r = go(world(), false, { worktree: '/var/tmp/mt/wt' });
    expect(r.code).toBe(0);
    expect(r.writes()).toEqual([]);
    expect(r.fsWrites).toEqual([]);
    expect(r.sleeps).toEqual([]);
    const steps = r.lines.filter((l) => l.startsWith('would ')).map((l) => l.slice(8).split(':')[0]);
    expect(steps).toEqual([
      'pr-comment-6001', 'evidence-5001', 'evidence-5002', 'evidence-5003', 'finish-6001',
      'pr-comment-6002', 'finish-6002', 'qa-task', 'chat-line', 'worktree', 'state',
    ]);
    expect(r.lines.at(-1)).toBe('dry run: nothing written. Add --apply.');
  });
});

describe('#6052 close-out: --apply', () => {
  it('does each step once, in order, and records each in the state file', () => {
    const r = go(world(), true, { worktree: '/var/tmp/mt/wt', dropped: [['5932', 'conflict']] });
    expect(r.code).toBe(0);
    expect(r.writes().map(short)).toEqual([
      'gh pr comment 6001 -R',
      'gh issue comment 5001 -R', 'gh issue comment 5002 -R', 'gh issue comment 5003 -R',
      `hadron team task finish id-6001`,
      'gh pr comment 6002 -R',
      'hadron team task start id-6002', 'hadron team task finish id-6002',
      `hadron team task create Check main at ${BATCH.slice(0, 10)} after merge train ${TRAIN}`,
      `hadron team chat post ${TRAIN}: #6001 #6002 pushed at ${BATCH.slice(0, 10)}, suite green, 25 min; dropped #5932 (conflict).`,
      'git worktree remove --force /var/tmp/mt/wt', 'git worktree prune',
    ]);
    const done = JSON.parse(r.store[STATE]).done;
    expect(Object.keys(done)).toEqual([
      'pr-comment-6001', 'evidence-5001', 'evidence-5002', 'evidence-5003', 'finish-6001',
      'pr-comment-6002', 'finish-6002', 'qa-task', 'chat-line', 'worktree', 'state',
    ]);
    expect(JSON.parse(r.store[TRAIN_STATE]).status).toBe('done');
    expect(r.lines.at(-1)).toBe('close-out done; still by hand: dropped PRs, Refs-only issues, the QA outcome.');
  });

  it('the PR comment and the finish carry the facts', () => {
    const r = go(world(), true);
    const pr = r.writes().find((c) => c[0] === 'gh' && c[3] === '6001')!;
    const body = pr[pr.indexOf('--body') + 1];
    expect(body).toContain(`Landed on main in ${TRAIN}: batch head ${BATCH} (base ${BASE.slice(0, 10)}), PRs #6001 #6002; none dropped.`);
    expect(body).toContain('Full suite PASS on the batch head (0 failures, 1 flaky tests passed on rerun), 25 min.');
    expect(body).toContain('— Maren, merge-train-operator');
    const ev = r.writes().find((c) => c[0] === 'gh' && c[1] === 'issue' && c[3] === '5001')!;
    const evBody = ev[ev.indexOf('--body') + 1];
    expect(evBody).toContain(`Closed by hadron-server#6001, landed on main in merge ${M1.slice(0, 10)}`);
    expect(evBody).toContain('Seats at the landed head: local APPROVE, qa PASS.');
    expect(evBody).toContain('Known limits: QA ran no live stack.');
    const fin = r.writes().find((c) => c[3] === 'finish' && c[4] === 'id-6001')!;
    expect(fin.slice(5)).toEqual([
      '--outcome', 'delivered', '--summary', `hadron-server#6001 landed on main, merge ${M1.slice(0, 10)} (${TRAIN})`,
      '--evidence', `https://github.com/${REPO}/commit/${M1}`,
      '--worked-from', 'hrn:node:hadronmemory.com:merge-train-operator-system:tasks:run-a-merge-train',
    ]);
  });

  it('waits for four good reads in a row before the first write', () => {
    const r = go(world({ unstableReads: 2 }), true);
    expect(r.code).toBe(0);
    // two failed probes, then four good ones: a sleep after every probe but the fourth good one
    expect(r.sleeps).toEqual([10000, 10000, 10000, 10000, 10000]);
    expect(r.writes().length).toBeGreaterThan(0);
  });

  it('a failed read between good ones starts the count again: no write before four good reads in a row', () => {
    // three good, one fail, three good, one fail, then four good: only the last run of four lets a write through
    const r = go(world({ probes: [true, true, true, false, true, true, true, false, true, true, true, true] }), true);
    expect(r.code).toBe(0);
    // a sleep after every probe but the last: eleven sleeps before the first write
    expect(r.sleeps).toEqual(Array(11).fill(10000));
    const first = r.calls.findIndex((c) => WRITE_PREFIXES.some((w) => c.join(' ').startsWith(w)));
    const probes = r.calls.slice(0, first).filter((c) => c[0] === 'hadron' && c[3] === 'get').length;
    expect(probes).toBe(2 + 12);
  });

  it('an API that never steadies throws before any write', () => {
    const r = go(world({ unstableReads: 1000 }), true);
    expect(String(r.thrown)).toContain('API not stable after 10 minutes');
    expect(r.writes()).toEqual([]);
    expect(r.sleeps.length).toBe(60);
  });
});

describe('#6052 close-out: resumable', () => {
  it('a step recorded done is skipped with no call', () => {
    const state = JSON.stringify({ done: { 'pr-comment-6001': true, 'evidence-5001': true, 'finish-6001': true, 'qa-task': true } });
    const r = go(world(), true, {}, { [STATE]: state });
    expect(r.lines).toEqual(expect.arrayContaining(['skip    pr-comment-6001', 'skip    evidence-5001', 'skip    finish-6001', 'skip    qa-task']));
    const w = r.writes().map(short);
    expect(w).not.toContain('gh pr comment 6001 -R');
    expect(w).not.toContain('gh issue comment 5001 -R');
    expect(w.some((c) => c.startsWith('hadron team task finish id-6001'))).toBe(false);
    expect(w.some((c) => c.startsWith('hadron team task create'))).toBe(false);
    expect(w).toContain('gh issue comment 5002 -R');
  });

  it('a result the world already holds is skipped and recorded', () => {
    const w = world({
      comments: { 6001: [`... batch head ${BATCH} ...`], 5002: [`... merge ${M1.slice(0, 10)} ...`] },
      created: [{ title: `Check main at ${BATCH.slice(0, 10)} after merge train ${TRAIN}`, status: 'PENDING' }],
    });
    w.tasks[6002][0].status = 'FINISHED';
    const r = go(w, true);
    expect(r.lines).toEqual(expect.arrayContaining([
      'skip    pr-comment-6001 (already there)', 'skip    evidence-5002 (already there)',
      'skip    finish-6002 (already there)', 'skip    qa-task (already there)',
    ]));
    const writes = r.writes().map(short);
    expect(writes).not.toContain('gh pr comment 6001 -R');
    expect(writes).not.toContain('gh issue comment 5002 -R');
    expect(writes.some((c) => c.includes('id-6002'))).toBe(false);
    expect(writes.some((c) => c.startsWith('hadron team task create'))).toBe(false);
    const done = JSON.parse(r.store[STATE]).done;
    expect(done['pr-comment-6001'] && done['evidence-5002'] && done['finish-6002'] && done['qa-task']).toBe(true);
  });

  it('a merge task already FINISHED when the finish step re-reads it is not finished again', () => {
    const r = go(world({ statusAtAct: { 'AT0.1.9.1': 'FINISHED' } }), true);
    expect(r.writes().some((c) => c[3] === 'finish' && c[4] === 'id-6001')).toBe(false);
    expect(JSON.parse(r.store[STATE]).done['finish-6001']).toBe(true);
  });

  it('a cancelled QA task with the same title does not count as already there', () => {
    const r = go(world({ created: [{ title: `Check main at ${BATCH.slice(0, 10)} after merge train ${TRAIN}`, status: 'CANCELLED' }] }), true);
    expect(r.writes().some((c) => c.join(' ').startsWith('hadron team task create'))).toBe(true);
  });
});

describe('#6052 close-out: the command line', () => {
  it('parseArgs reads every flag; --apply is off unless given', () => {
    expect(closeOut.parseArgs(['--operator', 'Maren', '--train', TRAIN, '--suite', 's.json', '--prs', '6001,6002', '--dropped', '5932:conflict,5933:red', '--worktree', '/w', '--apply'])).toEqual({
      operator: 'Maren', train: TRAIN, suitePath: 's.json', prs: [6001, 6002], dropped: [['5932', 'conflict'], ['5933', 'red']], worktree: '/w', apply: true,
    });
    expect(closeOut.parseArgs(['--operator', 'Maren', '--train', TRAIN, '--suite', 's.json', '--prs', '6001'])).toEqual({
      operator: 'Maren', train: TRAIN, suitePath: 's.json', prs: [6001], dropped: [], worktree: undefined, apply: false,
    });
  });

  for (const missing of ['--operator', '--train', '--suite', '--prs']) {
    it(`main: no ${missing} prints the usage and exits 2 without a call`, () => {
      const full: Record<string, string> = { '--operator': 'Maren', '--train': TRAIN, '--suite': SUITE_PATH, '--prs': '6001' };
      delete full[missing];
      const argv = Object.entries(full).flat();
      const f = fake(world());
      const errs: string[] = [];
      expect(closeOut.main(argv, { run: f.run, fs: f.fs, log: () => {}, err: (s: string) => errs.push(s), sleep: () => {} })).toBe(2);
      expect(errs[0]).toMatch(/^usage: merge-train-operator-close-out-train\.mjs --operator <worker> --train <id> --suite <file> --prs <n,n,...>/);
      expect(f.calls).toEqual([]);
    });
  }

  it('main: TRAIN_HOME picks the state directory, default /var/tmp/mt', () => {
    expect(closeOut.trainHome({})).toBe('/var/tmp/mt');
    expect(closeOut.trainHome({ TRAIN_HOME: '/x' })).toBe('/x');
  });
});
