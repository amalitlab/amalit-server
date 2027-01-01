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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// @ts-expect-error — plain .mjs script, no type declarations by design
import * as closeOut from './merge-train-operator-close-out-train.mjs';

const REPO = 'amalitlab/amalit-server';
const HOME = '/var/tmp/mt-test';
const TRAIN = 'train-20261206-1';
const BATCH = 'abcdef0123456789abcdef0123456789abcdef01';
const BASE = '1111111111222222222233333333334444444444';
const SUITE_PATH = '/var/tmp/mt-test/suite.json';
const STATE = `${HOME}/state/closeout-${TRAIN}.json`;
const TRAIN_STATE = `${HOME}/state/train.json`;
const TRAIN_WORKTREE = '/var/tmp/mt/wt';
const RECORD = { status: 'testing', train: TRAIN, worktree: TRAIN_WORKTREE, batch: null, base: BASE.slice(0, 10), prs: [6001, 6002] };

interface Pr { n: number; merged: boolean; head: string; merge: string; onMain: boolean; issueState?: string }
interface MergeTask { outcome?: string; handle: string; id: string; title: string; assignee: string; createdAt: string; status: string; description: string }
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
  /** #6498: the worktrees git lists besides the main one (default: the train's own) */
  worktrees?: string[];
  /** `git status --porcelain` of the train worktree (default: clean) */
  dirty?: string;
  /** `git worktree remove` fails with this message */
  removeFails?: string;
  /** the suite's batch head is on origin/main (default true) */
  batchOnMain?: boolean;
  /** `git fetch` fails */
  fetchFails?: boolean;
  /** `git worktree list` fails */
  listFails?: boolean;
  /** #7672: `git status` of the train worktree fails */
  statusFails?: boolean;
  /** #7672: `gh issue view` fails for these issues */
  issueUnreadable?: number[];
  /** #7672: symbolic links the fake file system resolves (link -> target) */
  links?: Record<string, string>;
  /** #7672: every path under this one cannot be resolved (EACCES) */
  realpathFails?: string;
  /** the merge task of PR 6002 reads this outcome when the finish step re-reads it at the moment of acting */
  outcomeAtAct?: string;
}

const H1 = 'a'.repeat(40); const H2 = 'b'.repeat(40);
const M1 = 'c'.repeat(40); const M2 = 'd'.repeat(40);

function world(over: Partial<World> = {}): World {
  return {
    suite: { suite: 'PASS', repo: REPO, batchHead: BATCH, baseMain: BASE, wallSeconds: 1500, flaky: ['x'], prs: [{ number: 6001, head: 'a'.repeat(40) }, { number: 6002, head: 'b'.repeat(40) }], dropped: [] },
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
  'gh pr comment', 'gh issue comment', 'amalit team task start', 'amalit team task finish', 'amalit team task create',
  'amalit team chat post', 'git worktree remove', 'git worktree prune',
];

function fake(w: World, files: Record<string, string> = {}) {
  const calls: string[][] = [];
  const fsWrites: string[] = [];
  let reads = 0;
  const allTasks = () => Object.values(w.tasks).flat();
  const run = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    const a = args.join(' ');
    if (cmd === 'git' && a === 'fetch -q origin main') { if (w.fetchFails) throw new Error('network'); return ''; }
    if (cmd === 'git' && a === 'worktree list --porcelain') {
      if (w.listFails) throw new Error('git: cannot list');
      return ['/home/x/main', ...(w.worktrees ?? [TRAIN_WORKTREE])].map((d) => `worktree ${d}\nHEAD ${'e'.repeat(40)}\nbranch refs/heads/x\n`).join('\n');
    }
    if (cmd === 'git' && args[0] === '-C' && args[2] === 'status') { if (w.statusFails) throw new Error('git: cannot read status'); return w.dirty ?? ''; }
    if (cmd === 'git' && a.startsWith('worktree remove')) {
      if (w.removeFails) throw new Error(w.removeFails);
      w.worktrees = (w.worktrees ?? [TRAIN_WORKTREE]).filter((d) => d !== args[2]);
      return '';
    }
    if (cmd === 'git' && args[0] === 'log') {
      const n = Number(/#(\d+) $/.exec(args[5])?.[1]);
      return `${w.prs.find((p) => p.n === n)?.merge ?? ''}\n`;
    }
    if (cmd === 'git' && args[0] === 'merge-base') {
      if (args[2] === BATCH && w.batchOnMain !== false) return '';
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
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'view' && w.issueUnreadable?.includes(Number(args[2]))) throw new Error('502');
    if (cmd === 'gh' && args[0] === 'issue' && args[1] === 'view') return `${w.issueStates?.[Number(args[2])] ?? 'CLOSED'}\n`;
    if (cmd === 'gh' && (a.startsWith('pr comment') || a.startsWith('issue comment'))) return 'https://github.com/x#issuecomment-1\n';
    if (cmd === 'amalit' && a === 'team task mine --json') return JSON.stringify([]);
    if (cmd === 'amalit' && a.startsWith('team task list --ref ')) {
      const n = Number(/pull\/(\d+)$/.exec(args[4])?.[1]);
      if (w.refOwner && !args[4].startsWith(`https://github.com/${w.refOwner}/`)) return `note line\n[]`;
      const rows = [
        ...(w.tasks[n] ?? []).map((t) => ({ id: t.id, handle: t.handle, title: t.title, assignee: { name: t.assignee }, createdAt: t.createdAt, status: t.status })),
        ...(w.builds[n] ?? []).map((handle) => ({ id: `id-${handle}`, handle, title: `Build hadron-server#${n}`, assignee: { name: 'Byron' } })),
      ];
      return `note line\n${JSON.stringify(rows)}`;
    }
    // as the CLI answers: every row carries its handle (#7750 F4 reads a task list by its rows' shape)
    if (cmd === 'amalit' && a.startsWith('team task list --creator ')) return JSON.stringify(w.created.map((t, i) => ({ handle: `AT0.9${i}`, ...t })));
    if (cmd === 'amalit' && args[0] === 'team' && args[1] === 'task' && args[2] === 'get') {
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
      const late = calls.filter((c) => c[0] === 'amalit' && c[3] === 'get' && c[4] === args[3]).length > 1;
      const status = late ? (w.statusAtAct?.[t.handle] ?? t.status) : t.status;
      const outcome = late && w.outcomeAtAct !== undefined && t.handle === 'AT0.2.4.1' ? w.outcomeAtAct : t.outcome ?? 'delivered';
      return JSON.stringify({ id: t.id, handle: t.handle, status, description: t.description, result: status === 'FINISHED' ? { outcome } : null });
    }
    if (cmd === 'amalit' && args[0] === 'team' && args[1] === 'pr' && args[2] === 'readiness') {
      return JSON.stringify({ ready: true, slots: [{ slot: 'local', verdict: 'APPROVE' }, { slot: 'qa', state: 'PASS' }] });
    }
    if (cmd === 'amalit' && (a.startsWith('team task start ') || a.startsWith('team task finish ') || a.startsWith('team task create ') || a.startsWith('team chat post '))) return 'ok\n';
    throw new Error(`unexpected call: ${cmd} ${a}`);
  };
  const store: Record<string, string> = { [SUITE_PATH]: JSON.stringify(w.suite), [TRAIN_STATE]: JSON.stringify(RECORD), ...files };
  const fs = {
    exists: (p: string) => p in store,
    read: (p: string) => { if (!(p in store)) throw new Error(`ENOENT ${p}`); return store[p]; },
    write: (p: string, s: string) => { fsWrites.push(p); store[p] = s; },
    // As the real one does: walks the path, so `..` after a link leaves the link's target; throws for a missing path.
    realpath: (p: string) => {
      if (w.realpathFails && p.startsWith(w.realpathFails)) throw Object.assign(new Error(`EACCES ${p}`), { code: 'EACCES' });
      let real = '';
      for (const part of p.split('/').filter((x) => x && x !== '.')) {
        real = part === '..' ? real.slice(0, real.lastIndexOf('/')) : `${real}/${part}`;
        real = w.links?.[real] ?? real;
      }
      if (real === TRAIN_WORKTREE && w.worktrees && !w.worktrees.includes(TRAIN_WORKTREE)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
      return real || '/';
    },
    // #7750 F3: a path the fake resolves through `links` is a symbolic link.
    isLink: (p: string) => p in (w.links ?? {}),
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
      home: HOME, cwd: '/home/x/bound', fs: f.fs, sleep: (ms: number) => sleeps.push(ms), log: (s: string) => lines.push(s), err: (s: string) => errs.push(s), ...extra,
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

  it('warns about a closed issue that is still open, and carries on (exit 6, #6498)', () => {
    const r = go(world({ issueStates: { 5002: 'OPEN' } }), false);
    expect(r.code).toBe(6); // #6498: an unresolved item is not a clean close-out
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
    expect(r.lines.at(-1)).toBe('dry run: nothing written (git fetch refreshed origin/main). Add --apply.');
  });
});

describe('#6052 close-out: --apply', () => {
  it('does each step once, in order, and records each in the state file', () => {
    const r = go(world(), true, { worktree: '/var/tmp/mt/wt', dropped: [['5932', 'conflict']] });
    expect(r.code).toBe(0);
    expect(r.writes().map(short)).toEqual([
      'gh pr comment 6001 -R',
      'gh issue comment 5001 -R', 'gh issue comment 5002 -R', 'gh issue comment 5003 -R',
      `amalit team task finish id-6001`,
      'gh pr comment 6002 -R',
      'amalit team task start id-6002', 'amalit team task finish id-6002',
      `amalit team task create Check main at ${BATCH.slice(0, 10)} after merge train ${TRAIN}`,
      `amalit team chat post ${TRAIN}: #6001 #6002 pushed at ${BATCH.slice(0, 10)}, suite green, 25 min; dropped #5932 (conflict).`,
      'git worktree remove /var/tmp/mt/wt', 'git worktree prune',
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
    expect(evBody).toContain(`Closed by amalit-server#6001, landed on main in merge ${M1.slice(0, 10)}`);
    expect(evBody).toContain('Seats at the landed head: local APPROVE, qa PASS.');
    expect(evBody).toContain('Known limits: QA ran no live stack.');
    const fin = r.writes().find((c) => c[3] === 'finish' && c[4] === 'id-6001')!;
    expect(fin.slice(5)).toEqual([
      '--outcome', 'delivered', '--summary', `amalit-server#6001 landed on main, merge ${M1.slice(0, 10)} (${TRAIN})`,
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
    const probes = r.calls.slice(0, first).filter((c) => c[0] === 'amalit' && c[3] === 'get').length;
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
    expect(w.some((c) => c.startsWith('amalit team task finish id-6001'))).toBe(false);
    expect(w.some((c) => c.startsWith('amalit team task create'))).toBe(false);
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
    expect(writes.some((c) => c.startsWith('amalit team task create'))).toBe(false);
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
    expect(r.writes().some((c) => c.join(' ').startsWith('amalit team task create'))).toBe(true);
  });
});

describe('#6052 close-out: the command line', () => {
  it('parseArgs reads every flag; --apply is off unless given', () => {
    expect(closeOut.parseArgs(['--operator', 'Maren', '--train', TRAIN, '--suite', 's.json', '--prs', '6001,6002', '--dropped', '5932:conflict,5933:red', '--worktree', '/w', '--apply'])).toEqual({
      operator: 'Maren', train: TRAIN, suitePath: 's.json', prs: [6001, 6002], dropped: [['5932', 'conflict'], ['5933', 'red']], worktree: '/w', apply: true, accept: [],
    });
    expect(closeOut.parseArgs(['--operator', 'Maren', '--train', TRAIN, '--suite', 's.json', '--prs', '6001'])).toEqual({
      operator: 'Maren', train: TRAIN, suitePath: 's.json', prs: [6001], dropped: [], worktree: undefined, apply: false, accept: [],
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

describe('#6498 close-out: P1 1, the worktree is only ever the train record\'s, clean, and never forced', () => {
  const noWrites = (r: ReturnType<typeof go>) => { expect(r.writes()).toEqual([]); expect(r.fsWrites).toEqual([]); };

  it('a --worktree that is not the record\'s worktree is refused before any write, and nothing is removed', () => {
    const r = go(world({ worktrees: [TRAIN_WORKTREE, '/home/x/other-checkout'] }), true, { worktree: '/home/x/other-checkout' });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is not the train record\'s worktree');
    noWrites(r);
  });

  it('the directory the operator runs from is refused, even when it is the record\'s worktree', () => {
    const r = go(world(), true, { worktree: TRAIN_WORKTREE, cwd: `${TRAIN_WORKTREE}/scripts` });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is the directory you run from');
    noWrites(r);
  });

  it('a dirty worktree is refused with its files named; nothing is removed', () => {
    const r = go(world({ dirty: ' M src/a.ts\n?? notes.txt\n' }), true, { worktree: TRAIN_WORKTREE });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is not clean');
    expect(r.errs[0]).toContain('src/a.ts');
    noWrites(r);
  });

  it('removal is never forced', () => {
    const r = go(world(), true, { worktree: TRAIN_WORKTREE });
    const rm = r.calls.filter((c) => c[0] === 'git' && c[1] === 'worktree' && c[2] === 'remove');
    expect(rm).toEqual([['git', 'worktree', 'remove', TRAIN_WORKTREE]]);
  });

  it('a failed removal throws: the step is not recorded and train.json is not marked done', () => {
    const r = go(world({ removeFails: 'contains modified or untracked files' }), true, { worktree: TRAIN_WORKTREE });
    expect(String(r.thrown)).toContain('contains modified or untracked files');
    const done = JSON.parse(r.store[STATE]).done;
    expect(done.worktree).toBeUndefined();
    expect(done.state).toBeUndefined();
    expect(JSON.parse(r.store[TRAIN_STATE]).status).toBe('testing');
  });

  it('a worktree already gone is a recorded skip, and the run carries on to done', () => {
    const r = go(world({ worktrees: [] }), true, { worktree: TRAIN_WORKTREE });
    expect(r.code).toBe(0);
    expect(r.lines).toContain('skip    worktree (already there)');
    expect(r.calls.some((c) => c[1] === 'worktree' && c[2] === 'remove')).toBe(false);
    expect(JSON.parse(r.store[TRAIN_STATE]).status).toBe('done');
  });
});

describe('#6498 close-out: P1 2, the inputs must belong to the train record', () => {
  const noWrites = (r: ReturnType<typeof go>) => { expect(r.writes()).toEqual([]); expect(r.fsWrites).toEqual([]); };

  it('no train record: refused, nothing written', () => {
    const f = fake(world()); delete f.store[TRAIN_STATE];
    const errs: string[] = [];
    const code = closeOut.closeOutTrain(f.run, { operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], apply: true, home: HOME, fs: f.fs, sleep: () => {}, log: () => {}, err: (s: string) => errs.push(s), cwd: '/home/x/bound' });
    expect(code).toBe(5);
    expect(errs[0]).toContain('no train record vouches');
    expect(f.writes()).toEqual([]);
  });

  it('another train is the active one: refused, and train.json is left as it is', () => {
    const other = JSON.stringify({ ...RECORD, train: 'train-20261206-2', status: 'testing' });
    const r = go(world(), true, {}, { [TRAIN_STATE]: other });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('holds train train-20261206-2, not train-20261206-1');
    noWrites(r);
    expect(r.store[TRAIN_STATE]).toBe(other);
  });

  it('a PR the record does not list (a historical merged PR) is refused', () => {
    const r = go(world(), true, { prs: [6001, 6002, 5999] });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('#5999 not in the train record');
    noWrites(r);
  });

  it('a PR the suite file does not list is refused', () => {
    const w = world(); w.suite.prs = [{ number: 6001, head: H1 }];
    const r = go(w, true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('#6002 not in the suite file');
    noWrites(r);
  });

  it('a suite whose batch head is not on origin/main is refused', () => {
    const r = go(world({ batchOnMain: false }), true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is not on origin/main');
    noWrites(r);
  });

  it('a malformed suite (no batch head) is a named refusal, not a throw', () => {
    const r = go(world({ suite: { suite: 'PASS', wallSeconds: 10 } }), true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('suite file is malformed');
    noWrites(r);
  });

  it('the final write re-reads train.json: a train that became active meanwhile is not marked done', () => {
    const f = fake(world());
    const other = JSON.stringify({ ...RECORD, train: 'train-20261206-2' });
    // the swap happens while the QA task is created, after every check has passed
    const run = (cmd: string, args: string[]) => { if (cmd === 'amalit' && args[2] === 'create') f.store[TRAIN_STATE] = other; return f.run(cmd, args); };
    let thrown: unknown;
    try { closeOut.closeOutTrain(run, { operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], apply: true, home: HOME, fs: f.fs, sleep: () => {}, log: () => {}, err: () => {}, cwd: '/home/x/bound' }); } catch (e) { thrown = e; }
    expect(String(thrown)).toContain('now holds train train-20261206-2');
    expect(f.store[TRAIN_STATE]).toBe(other);
  });
});

describe('#6498 close-out: P2 rows', () => {
  it('a failed git fetch refuses (origin/main may be stale), nothing written', () => {
    const r = go(world({ fetchFails: true }), true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('git fetch origin main failed');
    expect(r.writes()).toEqual([]);
  });

  it('an issue that is not CLOSED gets no "Closed by" evidence; it is reported unresolved, and nothing is recorded', () => {
    const r = go(world({ issueStates: { 5002: 'OPEN' } }), true);
    expect(r.lines).toContain('UNRESOLVED evidence-5002: issue #5002 reads OPEN, not CLOSED; no closure claimed (close it by hand with evidence)');
    expect(r.writes().map(short)).not.toContain('gh issue comment 5002 -R');
    expect(r.writes().map(short)).toContain('gh issue comment 5001 -R');
    expect(JSON.parse(r.store[STATE]).done['evidence-5002']).toBeUndefined();
  });

  it('a merge task FINISHED with another outcome is not taken as delivered', () => {
    const w = world(); w.tasks[6002][0].status = 'FINISHED'; w.tasks[6002][0].outcome = 'refused';
    const r = go(w, true);
    expect(r.lines.some((l) => l.startsWith('UNRESOLVED finish-6002') && l.includes('refused'))).toBe(true);
    expect(JSON.parse(r.store[STATE]).done['finish-6002']).toBeUndefined();
  });

  it('the state file must be writable before the first remote write', () => {
    const f = fake(world());
    const fs = { ...f.fs, write: (p: string, s: string) => { if (p === STATE) throw new Error('EROFS'); f.fs.write(p, s); } };
    let thrown: unknown;
    try { closeOut.closeOutTrain(f.run, { operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], apply: true, home: HOME, fs, sleep: () => {}, log: () => {}, err: () => {}, cwd: '/home/x/bound' }); } catch (e) { thrown = e; }
    expect(String(thrown)).toContain('EROFS');
    expect(f.writes()).toEqual([]);
  });

  const bad: [string, string[]][] = [
    ['a flag in place of a value', ['--operator', '--train', TRAIN, '--suite', 's', '--prs', '6001']],
    ['a non-numeric PR', ['--operator', 'Maren', '--train', TRAIN, '--suite', 's', '--prs', '6001,abc']],
    ['a PR of zero', ['--operator', 'Maren', '--train', TRAIN, '--suite', 's', '--prs', '0']],
    ['a train with a path separator', ['--operator', 'Maren', '--train', '../x', '--suite', 's', '--prs', '6001']],
    ['a dropped entry without a reason', ['--operator', 'Maren', '--train', TRAIN, '--suite', 's', '--prs', '6001', '--dropped', '5932']],
  ];
  for (const [name, argv] of bad) {
    it(`parseArgs refuses ${name}`, () => { expect(closeOut.parseArgs(argv)).toBeNull(); });
  }

  it('json: a bracketed note line before the payload does not break parsing; a literal null is a named error', () => {
    expect(closeOut.json('note [ok]\n[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(() => closeOut.json('null')).toThrow(/unbound session/);
    expect(() => closeOut.json('nothing here')).toThrow(/no JSON/);
  });
});

describe('#6498 close-out: delta rows (Betty F1-F3, Louis 1-6, 8)', () => {
  const noWrites = (r: ReturnType<typeof go>) => { expect(r.writes()).toEqual([]); expect(r.fsWrites).toEqual([]); };

  it('a suite file of another repository is refused', () => {
    const w = world(); w.suite.repo = 'amalitlab/amalit-cli';
    const r = go(w, true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('the suite file is for amalitlab/amalit-cli');
    noWrites(r);
  });

  it('the suite file under a former name of the repository is accepted', () => {
    const w = world(); w.suite.repo = 'hadron-memory/hadron-server';
    expect(go(w, false).code).toBe(0);
  });

  it('a suite whose base is not the record\'s base (an older PASS suite) is refused', () => {
    const w = world(); w.suite.baseMain = '9'.repeat(40);
    const r = go(w, true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is not the train record\'s base');
    noWrites(r);
  });

  it('a record with no base is refused', () => {
    const r = go(world(), true, {}, { [TRAIN_STATE]: JSON.stringify({ ...RECORD, base: undefined }) });
    expect(r.code).toBe(5);
    noWrites(r);
  });

  for (const field of ['repo', 'prs'] as const) {
    it(`a suite without ${field} is malformed, not skipped`, () => {
      const w = world(); delete w.suite[field];
      const r = go(w, true);
      expect(r.code).toBe(5);
      expect(r.errs[0]).toContain('suite file is malformed');
      noWrites(r);
    });
  }

  it('a PR of the record that is in neither --prs nor --dropped is refused', () => {
    const r = go(world(), true, { prs: [6001] });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('#6002 in the train record but neither in --prs nor in --dropped');
    noWrites(r);
    expect(go(world(), false, { prs: [6001], dropped: [['6002', 'conflict']] }).code).toBe(0);
  });

  it('an unreadable worktree listing refuses before any write', () => {
    const r = go(world({ listFails: true }), true, { worktree: TRAIN_WORKTREE });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('git worktree list failed');
    noWrites(r);
  });

  it('the finish re-read of a task FINISHED with another outcome throws and records nothing', () => {
    const w = world({ statusAtAct: { 'AT0.2.4.1': 'FINISHED' }, outcomeAtAct: 'refused' });
    const r = go(w, true);
    expect(String(r.thrown)).toContain('is FINISHED with outcome refused, not delivered');
    expect(JSON.parse(r.store[STATE]).done['finish-6002']).toBeUndefined();
  });

  it('items left UNRESOLVED exit 6 and train.json is not marked done', () => {
    const r = go(world({ issueStates: { 5002: 'OPEN' } }), true, { worktree: TRAIN_WORKTREE });
    expect(r.code).toBe(6);
    expect(r.errs.at(-1)).toContain('train.json is NOT marked done');
    expect(JSON.parse(r.store[TRAIN_STATE]).status).toBe('testing');
    expect(JSON.parse(r.store[STATE]).done.state).toBeUndefined();
  });

  it('train.json is re-read before the worktree is removed: a train that became active meanwhile keeps its worktree', () => {
    const f = fake(world());
    const other = JSON.stringify({ ...RECORD, train: 'train-20261206-2' });
    const run = (cmd: string, args: string[]) => { if (cmd === 'amalit' && args[2] === 'create') f.store[TRAIN_STATE] = other; return f.run(cmd, args); };
    let thrown: unknown;
    try { closeOut.closeOutTrain(run, { operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], worktree: TRAIN_WORKTREE, apply: true, home: HOME, fs: f.fs, sleep: () => {}, log: () => {}, err: () => {}, cwd: '/home/x/bound' }); } catch (e) { thrown = e; }
    expect(String(thrown)).toContain('worktree not removed');
    expect(f.calls.some((c) => c[1] === 'worktree' && c[2] === 'remove')).toBe(false);
  });

  it('json: several bracketed note lines before the payload', () => {
    expect(closeOut.json('[1] a note\n[2] another\n{"a":1}')).toEqual({ a: 1 });
  });
});

describe('#7672 close-out: paths are compared by real path', () => {
  const noWrites = (r: ReturnType<typeof go>) => { expect(r.writes()).toEqual([]); expect(r.fsWrites).toEqual([]); };
  const removed = (r: ReturnType<typeof go>) => r.calls.filter((c) => c[1] === 'worktree' && c[2] === 'remove').map((c) => c[3]);

  it('a cwd that reaches the train worktree through a symlink is the directory you run from', () => {
    const r = go(world({ links: { '/home/x/link': TRAIN_WORKTREE } }), true, { worktree: TRAIN_WORKTREE, cwd: '/home/x/link/scripts' });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is the directory you run from');
    noWrites(r);
  });

  it('a --worktree with .. segments naming the cwd is the directory you run from', () => {
    const r = go(world(), true, { worktree: '/var/tmp/mt/other/../wt', cwd: TRAIN_WORKTREE });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is the directory you run from');
    noWrites(r);
  });

  it('a symlinked, relative or dotted --worktree that is the record\'s is accepted, and the real path is removed', () => {
    for (const [worktree, cwd] of [['/home/x/link', '/home/x/bound'], ['../wt', '/var/tmp/mt/bound'], ['/var/tmp/mt/./x/../wt/', '/home/x/bound']]) {
      const r = go(world({ links: { '/home/x/link': TRAIN_WORKTREE } }), true, { worktree, cwd });
      expect(r.errs, worktree).toEqual([]);
      expect(r.code, worktree).toBe(0);
      expect(removed(r), worktree).toEqual([TRAIN_WORKTREE]);
    }
  });

  it('a symlink that points somewhere else is not the record\'s worktree', () => {
    const r = go(world({ links: { '/home/x/link': '/home/x/other' } }), true, { worktree: '/home/x/link' });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is not the train record\'s worktree');
    noWrites(r);
  });

  it('.. after a symlink leaves the directory the link leads to, as the file system does', () => {
    const r = go(world({ links: { '/home/x/link': '/var/tmp/mt/deep' } }), true, { worktree: '/home/x/link/../wt' });
    expect(r.errs).toEqual([]);
    expect(removed(r)).toEqual([TRAIN_WORKTREE]);
  });

  it('a path that exists but cannot be resolved is a refusal, never a comparison of names', () => {
    for (const [realpathFails, cwd] of [['/home/x/closed', '/home/x/closed/dir'], [TRAIN_WORKTREE, '/home/x/bound']]) {
      const r = go(world({ realpathFails }), true, { worktree: TRAIN_WORKTREE, cwd });
      expect(r.code, realpathFails).toBe(5);
      expect(r.errs[0]).toContain('EACCES');
      noWrites(r);
    }
  });

  it('another registered worktree that cannot be resolved does not stop the close-out', () => {
    const other = '/home/x/closed';
    const r = go(world({ realpathFails: other, worktrees: [other, TRAIN_WORKTREE] }), true, { worktree: TRAIN_WORKTREE });
    expect(r.errs).toEqual([]);
    expect(removed(r)).toEqual([TRAIN_WORKTREE]);
  });

  it('a sibling whose name only starts like the worktree is not inside it', () => {
    expect(go(world(), true, { worktree: TRAIN_WORKTREE, cwd: `${TRAIN_WORKTREE}-2` }).code).toBe(0);
  });

  it('a worktree already gone, named through a symlinked parent, is still a recorded skip', () => {
    const r = go(world({ worktrees: [], links: { '/home/x/mt': '/var/tmp/mt' } }), true, { worktree: '/home/x/mt/wt' });
    expect(r.code).toBe(0);
    expect(r.lines).toContain('skip    worktree (already there)');
  });
});

describe('#7672 close-out: reading JSON', () => {
  it('a structured log line after the payload is not taken for the payload', () => {
    expect(closeOut.json('{\n  "a": 1\n}\n{"level":"info","msg":"done"}')).toEqual({ a: 1 });
    expect(closeOut.json('note\n[{"a":"]}\\""}]\n{"level":"info"}\n')).toEqual([{ a: ']}"' }]);
    expect(closeOut.json('[1] a note\n{"a":1}\n[2] the end')).toEqual({ a: 1 });
  });

  for (const [name, text] of [['null', 'null'], ['no JSON', 'the suite crashed'], ['nothing', ''], ['a list', '[]'], ['only a log line', '{"level":"info"}']]) {
    it(`a suite file holding ${name} is a named refusal about the file, not about a session`, () => {
      const r = go(world(), true, {}, { [SUITE_PATH]: text });
      expect(r.thrown).toBeUndefined();
      expect(r.code).toBe(5);
      expect(r.errs[0]).toContain(`the suite file ${SUITE_PATH} holds no suite result`);
      expect(r.errs[0]).not.toContain('session');
      expect(r.calls).toEqual([]);
    });
  }
});

describe('#7672 close-out: --dropped and --accept', () => {
  const base = ['--operator', 'Maren', '--train', TRAIN, '--suite', 's', '--prs', '6001'];

  it('a dropped reason keeps everything after its first colon', () => {
    expect(closeOut.parseArgs([...base, '--dropped', '5932:red: tsc:12,5933:conflict'])?.dropped).toEqual([['5932', 'red: tsc:12'], ['5933', 'conflict']]);
  });

  it('parseArgs reads --accept, and refuses an item that is not evidence-<n> or finish-<n>', () => {
    expect(closeOut.parseArgs([...base, '--accept', 'evidence-5002,finish-6002'])?.accept).toEqual(['evidence-5002', 'finish-6002']);
    for (const bad of ['state', 'evidence-', 'finish-6002x', 'worktree']) expect(closeOut.parseArgs([...base, '--accept', bad]), bad).toBeNull();
  });

  it('an issue two PRs close is left UNRESOLVED once', () => {
    const w = world({ issueStates: { 5002: 'OPEN' } });
    for (const n of [6001, 6002]) w.tasks[n][0].description = 'Closes #5002. Known limits: none';
    const r = go(w, true);
    expect(r.code).toBe(6);
    expect(r.errs.at(-1)).toMatch(/^1 item\(s\) UNRESOLVED/);
    expect(r.errs.at(-1)).toContain('--accept evidence-5002 ');
  });

  const stuck = () => {
    const w = world({ issueStates: { 5002: 'OPEN' } });
    w.tasks[6002][0].status = 'FINISHED'; w.tasks[6002][0].outcome = 'refused';
    return w;
  };

  it('exit 6 names the flag that accepts each item', () => {
    const r = go(stuck(), true);
    expect(r.code).toBe(6);
    expect(r.errs.at(-1)).toContain('--accept evidence-5002,finish-6002');
  });

  it('accepted items close the train out: nothing is claimed about them, and the acceptance is on record', () => {
    const r = go(stuck(), true, { accept: ['evidence-5002', 'finish-6002'] });
    expect(r.code).toBe(0);
    expect(r.lines.filter((l) => l.startsWith('ACCEPTED')).map((l) => l.split(':')[0])).toEqual(['ACCEPTED evidence-5002', 'ACCEPTED finish-6002']);
    expect(r.writes().map(short)).not.toContain('gh issue comment 5002 -R');
    expect(r.writes().some((c) => c.includes('id-6002'))).toBe(false);
    const state = JSON.parse(r.store[STATE]);
    expect(state.accepted).toEqual(['evidence-5002', 'finish-6002']);
    expect(state.done['evidence-5002']).toBeUndefined();
    expect(state.done['finish-6002']).toBeUndefined();
    expect(JSON.parse(r.store[TRAIN_STATE]).status).toBe('done');
  });

  it('an acceptance is remembered by the next run, and covers only the item it names', () => {
    const r = go(stuck(), true, { accept: ['evidence-5002'] });
    expect(r.code).toBe(6);
    expect(r.errs.at(-1)).toContain('--accept finish-6002');
    const again = go(stuck(), true, { accept: ['finish-6002'] }, { [STATE]: r.store[STATE] });
    expect(again.code).toBe(0);
  });

  it('an acceptance is saved even when no other step is left to do in that run', () => {
    const first = go(stuck(), true); // every other step done and recorded
    const second = go(stuck(), true, { accept: ['evidence-5002'] }, { [STATE]: first.store[STATE] });
    expect(second.code).toBe(6);
    expect(JSON.parse(second.store[STATE]).accepted).toEqual(['evidence-5002']);
  });

  it('accepting an item that is not unresolved changes nothing: its step still runs', () => {
    const r = go(world(), true, { accept: ['evidence-5001', 'finish-6001'] });
    expect(r.code).toBe(0);
    expect(r.writes().map(short)).toEqual(expect.arrayContaining(['gh issue comment 5001 -R', 'amalit team task finish id-6001']));
    expect(JSON.parse(r.store[STATE]).accepted ?? []).toEqual([]);
  });

  it('an item that could not be read cannot be accepted, and the message does not offer it', () => {
    const r = go(world({ issueUnreadable: [5002] }), true, { accept: ['evidence-5002'] });
    expect(r.code).toBe(6);
    expect(r.errs.at(-1)).not.toContain('--accept');
    expect(JSON.parse(r.store[STATE]).accepted).toBeUndefined();
  });

  it('a dry run records no acceptance', () => {
    const r = go(stuck(), false, { accept: ['evidence-5002', 'finish-6002'] });
    expect(r.code).toBe(0);
    expect(r.fsWrites).toEqual([]);
  });
});

describe('#7672 close-out: refusals that had no pin', () => {
  const noWrites = (r: ReturnType<typeof go>) => { expect(r.writes()).toEqual([]); expect(r.fsWrites).toEqual([]); };

  it('a suite file that names another train is refused; one that names this train passes', () => {
    const w = world(); w.suite.train = 'train-20261206-2';
    const r = go(w, true);
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('the suite file is for train train-20261206-2');
    noWrites(r);
    const same = world(); same.suite.train = TRAIN;
    expect(go(same, false).code).toBe(0);
  });

  it('a corrupt train.json is refused as unreadable', () => {
    const r = go(world(), true, {}, { [TRAIN_STATE]: '{"train": ' });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain('is missing or unreadable');
    noWrites(r);
  });

  it('a failing git status refuses: an unread worktree is not a clean one', () => {
    const r = go(world({ statusFails: true }), true, { worktree: TRAIN_WORKTREE });
    expect(r.code).toBe(5);
    expect(r.errs[0]).toContain(`cannot read the state of ${TRAIN_WORKTREE}`);
    noWrites(r);
  });

  it('an unreadable issue state is unresolved, never taken as closed', () => {
    const r = go(world({ issueUnreadable: [5002] }), true);
    expect(r.code).toBe(6);
    expect(r.lines).toContain('UNRESOLVED evidence-5002: issue #5002 reads unreadable, not CLOSED; no closure claimed (close it by hand with evidence)');
    expect(r.writes().map(short)).not.toContain('gh issue comment 5002 -R');
  });
});

/** amalit-server#7750: the deferred P3s of #7723 for the close-out (F3, F5, F9's damaged state file, LOCAL delta F1). */
describe('#7750 close-out: the state file and real paths', () => {
  const noWrites = (r: ReturnType<typeof go>) => { expect(r.writes()).toEqual([]); expect(r.fsWrites).toEqual([]); };

  for (const [what, text] of [
    ['cut short', '{"done": {'],
    ['of another shape', '[]'],
    ['whose done is not a map', '{"done": []}'],
    ['whose accepted is a string', '{"done": {}, "accepted": "evidence-5002"}'],
    ['whose accepted holds a non-string', '{"done": {}, "accepted": [5002]}'],
  ]) {
    it(`F5/F9: a state file ${what} is refused by name with exit 5, before any write`, () => {
      const r = go(world({ issueStates: { 5002: 'OPEN' } }), true, {}, { [STATE]: text });
      expect(r.thrown).toBeUndefined();
      expect(r.code).toBe(5);
      expect(r.errs[0]).toContain(`refusing: ${STATE} is damaged`);
      noWrites(r);
      expect(r.store[STATE]).toBe(text);
    });
  }

  it('F5: a state file that cannot be read stops the run with the system\'s own error, before any write (8062 BLIND P3)', () => {
    const w = world({ issueStates: { 5002: 'OPEN' } });
    const f = fake(w, { [STATE]: '{"done": {}}' });
    const read = f.fs.read;
    f.fs.read = (p: string) => { if (p === STATE) throw Object.assign(new Error(`EACCES ${p}`), { code: 'EACCES' }); return read(p); };
    let thrown: { code?: string } | undefined;
    try {
      closeOut.closeOutTrain(f.run, {
        operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], dropped: [], worktree: undefined, apply: true,
        home: HOME, cwd: '/home/x/bound', fs: f.fs, sleep: () => {}, log: () => {}, err: () => {},
      });
    } catch (e) { thrown = e as { code?: string }; }
    expect(thrown?.code).toBe('EACCES');
    expect(f.writes()).toEqual([]);
    expect(f.fsWrites).toEqual([]);
  });

  it('F3: a dangling symbolic link given as --worktree is a refusal, never compared by the link\'s own name', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mt-closeout-7750-')));
    try {
      const link = join(tmp, 'wt');
      symlinkSync(join(tmp, 'gone'), link);
      const w = world({ worktrees: [link] });
      const f = fake(w, { [TRAIN_STATE]: JSON.stringify({ ...RECORD, worktree: link }) });
      const errs: string[] = [];
      const code = closeOut.closeOutTrain(f.run, {
        operator: 'Maren', train: TRAIN, suitePath: SUITE_PATH, prs: [6001, 6002], dropped: [], worktree: link, apply: true,
        home: HOME, cwd: tmp, fs: { ...f.fs, realpath: closeOut.realFs.realpath, isLink: closeOut.realFs.isLink }, sleep: () => {}, log: () => {}, err: (s: string) => errs.push(s),
      });
      expect(code).toBe(5);
      expect(errs[0]).toContain(`refusing: --worktree ${link} cannot be compared by real path`);
      expect(errs[0]).toContain('is a symbolic link whose target is missing');
      expect(f.writes()).toEqual([]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  it('LOCAL delta F1: realFs.realpath follows a real symbolic link before `..`, as the native call does', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mt-closeout-7750-')));
    try {
      mkdirSync(join(tmp, 'a', 'b'), { recursive: true });
      symlinkSync(join(tmp, 'a', 'b'), join(tmp, 'L'));
      expect(closeOut.realFs.realpath(join(tmp, 'L') + '/..')).toBe(join(tmp, 'a'));
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });

  it('F3: realFs.isLink tells a link, dangling or not, from a directory and from nothing', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'mt-closeout-7750-')));
    try {
      mkdirSync(join(tmp, 'a'));
      symlinkSync(join(tmp, 'a'), join(tmp, 'L'));
      symlinkSync(join(tmp, 'gone'), join(tmp, 'D'));
      expect([join(tmp, 'L'), join(tmp, 'D'), join(tmp, 'a'), join(tmp, 'none')].map((p) => closeOut.realFs.isLink(p))).toEqual([true, true, false, false]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
});
