/**
 * hadron-server#6052: `merge-train-operator-reject-invalid-tasks.mjs`, moved into `scripts/` so it has a source commit.
 *
 * The merge-train operator runs it at the start of every base tick (run-a-merge-train step 0). For each of its own
 * PENDING `Merge hadron-server#<n>` tasks it reads the PR, finds the build task (the task carrying the PR whose handle is
 * an ancestor of the merge task's), and asks `pr readiness <build> --head <PR head>`. Only `ready: false` rejects: a PR
 * comment, then `task start` and `task hand-back --code refused` (an assignee cannot cancel, and a hand-back is refused
 * on a pending task, cor:agt:050:29). Everything else is left alone. Dry run unless `--apply`.
 *
 * Every test drives the script through its injected runner; the fake answers `gh` and `amalit` from a small world and
 * records every call, so a write that should not happen is visible.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// @ts-expect-error — plain .mjs script, no type declarations by design
import * as reject from './merge-train-operator-reject-invalid-tasks.mjs';

const REPO = 'amalitlab/amalit-server';
const HEAD = '7e25dab02fbdcac6f207b2cc62ea6ea45ea46581';
const COMMENT_URL = `https://github.com/${REPO}/pull/5999#issuecomment-1`;
/** The GitHub login `gh` runs as in the fake (#8070): the author of every comment the script posts. */
const OWN_LOGIN = 'maren-gh';

type Task = { handle: string; title: string; status: string; assignee?: string | null; handBack?: { handedBackAt: string; text?: string } | null };
interface World {
  mine: Task[];
  /** per PR number: the pulls endpoint's {state, head}, or null for an unreadable PR */
  prs: Record<number, { state: string; head: string } | null>;
  /** per PR number: the handles of the tasks that carry it, or null when the list fails */
  carriers: Record<number, string[] | null>;
  /** when set, `task list --ref` answers only for PR URLs under this owner (tasks recorded before the org rename, #7273) */
  refOwner?: string;
  /** per build handle: the readiness answer, or null when the call fails */
  readiness: Record<string, unknown>;
}

function world(over: Partial<World> = {}): World {
  return {
    mine: [{ handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999 at 7e25dab0', status: 'PENDING' }],
    prs: { 5999: { state: 'open', head: HEAD } },
    carriers: { 5999: ['AT0.7', 'AT0.7.3', 'AT0.7.3.1', 'AT0.7.1'] },
    readiness: { 'AT0.7': { ready: false, slots: [{ slot: 'blind', verdict: 'APPROVE', head: HEAD, counts: true }, { slot: 'local', state: 'PENDING', head: null }] } },
    ...over,
  };
}

const HOME = '/var/tmp/mt-reject-test';
const JOURNAL = `${HOME}/state/reject-maren.json`;
const LOCK = `${JOURNAL}.lock`;
const TRAIN_JSON = `${HOME}/state/train.json`;

/** An in-memory disk: every test passes one, so no test reads or writes the operator's real state directory. */
function disk(files: Record<string, string> = {}) {
  const store: Record<string, string> = { ...files };
  const log: string[] = [];
  const get = (p: string) => { if (!(p in store)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' }); return store[p]; };
  const fs = {
    exists: (p: string) => p in store,
    read: get,
    write: (p: string, s: string) => { log.push(`write ${p}`); store[p] = s; },
    rename: (a: string, b: string) => { log.push(`rename ${b}`); store[b] = get(a); delete store[a]; },
    create: (p: string, s: string) => { if (p in store) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); log.push(`create ${p}`); store[p] = s; },
    remove: (p: string) => { get(p); log.push(`remove ${p}`); delete store[p]; },
    // #7750: a flush to disk, and a directory made; the in-memory disk has no directories, so both only log.
    sync: (p: string) => { log.push(`sync ${p}`); },
    mkdir: (p: string) => { log.push(`mkdir ${p}`); },
  };
  return { fs, home: HOME, store, log };
}

const WRITES = new Set(['pr comment', 'team task start', 'team task hand-back']);

function fake(w: World) {
  const calls: string[][] = [];
  /** the server's side: each of `mine` by id, moved by start and hand-back as the server moves it */
  const tasks = new Map(w.mine.map((t) => [`id-${t.handle}`, { ...t, id: `id-${t.handle}`, assignee: t.assignee === undefined ? 'Maren' : t.assignee, handBack: t.handBack ?? null }]));
  const shown = (t: { assignee: string | null }) => ({ ...t, assignee: t.assignee ? { name: t.assignee } : null });
  const byHandle = (h: string) => [...tasks.values()].find((t) => t.handle === h)!;
  /**
   * The PR comments posted so far: a bare string is a comment by the run's own GitHub login (OWN_LOGIN), as `gh pr
   * comment` posts it; `{ body, login }` is one by another account (#8070).
   */
  const comments: Record<number, (string | { body: string; login: string })[]> = {};
  let handBacks = 0;
  const run = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    const a = args.join(' ');
    if (cmd === 'amalit' && a === 'team task mine --json') return JSON.stringify([...tasks.values()].filter((t) => t.assignee === 'Maren').map(shown));
    if (cmd === 'amalit' && a.startsWith('team task get ')) { const t = tasks.get(args[3]); if (!t) throw new Error('not found'); return JSON.stringify(shown(t)); }
    if (cmd === 'gh' && args[0] === 'api' && args[1].endsWith('/comments')) {
      const all = (comments[Number(/issues\/(\d+)/.exec(args[1])?.[1])] ?? []).map((c) => (typeof c === 'string' ? { body: c, login: OWN_LOGIN } : c));
      const jq = args[args.indexOf('--jq') + 1];
      // as gh's --jq answers: `.[].body` prints each body raw, `.[].body | @json` one JSON string per line (#7750), and
      // `.[] | {login: .user.login, body} | @json` one object per line (#8070)
      if (jq.includes('.user.login')) return all.map((c) => JSON.stringify({ login: c.login, body: c.body })).join('\n');
      return (jq.endsWith('@json') ? all.map((c) => JSON.stringify(c.body)) : all.map((c) => c.body)).join('\n');
    }
    if (cmd === 'gh' && a === 'api user --jq .login') return `${OWN_LOGIN}\n`;
    if (cmd === 'gh' && args[0] === 'api') {
      const n = Number(/pulls\/(\d+)$/.exec(args[1])?.[1]);
      const p = w.prs[n];
      if (!p) throw new Error('gh: Not Found (HTTP 404)');
      return JSON.stringify(p);
    }
    if (cmd === 'amalit' && args[0] === 'team' && args[1] === 'task' && args[2] === 'list') {
      const n = Number(/pull\/(\d+)$/.exec(args[4])?.[1]);
      const c = w.carriers[n];
      if (!c) throw new Error('amalit: list failed');
      if (w.refOwner && !args[4].startsWith(`https://github.com/${w.refOwner}/`)) return `app: hrn:app:x (from the App context)\n[]`;
      // the CLI prints a note line before the JSON; the script must skip it
      return `app: hrn:app:x (from the App context)\n${JSON.stringify(c.map((handle) => ({ id: `id-${handle}`, handle })))}`;
    }
    if (cmd === 'amalit' && args[0] === 'team' && args[1] === 'pr' && args[2] === 'readiness') {
      const r = w.readiness[args[3]];
      if (r === undefined || r === null) throw new Error('amalit: readiness failed');
      return JSON.stringify(r);
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'comment') { (comments[Number(args[2])] ??= []).push(args[args.indexOf('--body') + 1]); return `${COMMENT_URL}\n`; }
    if (cmd === 'amalit' && a.startsWith('team task start ')) {
      const t = byHandle(args[3]); if (t.status !== 'PENDING') throw new Error('Command failed: amalit team task start\namalit: TASK_INVALID_TRANSITION: the task is already started'); t.status = 'STARTED'; return '✓ started\n';
    }
    if (cmd === 'amalit' && a.startsWith('team task hand-back ')) {
      const t = byHandle(args[3]); if (t.status !== 'STARTED' || t.assignee !== 'Maren') throw new Error('not started by you');
      t.status = 'PENDING'; t.assignee = null; handBacks += 1;
      t.handBack = { handedBackAt: `2026-12-21T10:00:00.${String(handBacks).padStart(3, '0')}Z`, text: args[args.indexOf('--text') + 1] }; return '✓ handed back\n';
    }
    throw new Error(`unexpected call: ${cmd} ${a}`);
  };
  const writes = () => calls.filter(([cmd, ...args]) => WRITES.has(cmd === 'gh' ? args.slice(0, 2).join(' ') : args.slice(0, 3).join(' ')));
  return { run, calls, writes, tasks, comments };
}

function go(w: World, apply: boolean) {
  const f = fake(w);
  const lines: string[] = [];
  const result = reject.rejectInvalidTasks(f.run, { ...disk(), operator: 'Maren', apply, log: (s: string) => lines.push(s) });
  return { ...f, lines, result };
}

describe('#6052 reject-invalid-tasks: a false readiness rejects', () => {
  it('dry run: names the task it would reject and writes nothing', () => {
    const { writes, lines, result } = go(world(), false);
    expect(writes()).toEqual([]);
    expect(lines.some((l) => l.startsWith('would reject #5999 AT0.7.3.1 build AT0.7 head 7e25dab0: readiness false'))).toBe(true);
    expect(result).toEqual({ checked: 1, rejected: 0, wouldReject: 1 });
  });

  it('--apply: start, then one hand-back with code refused, then the one PR comment, in that order', () => {
    const { writes, lines, result } = go(world(), true);
    const w = writes();
    expect(w.map((c) => c.slice(0, c[0] === 'gh' ? 4 : 5).join(' '))).toEqual([
      'amalit team task start AT0.7.3.1',
      'amalit team task hand-back AT0.7.3.1',
      'gh pr comment 5999',
    ]);
    const [, handBack, comment] = w;
    expect(comment).toEqual(expect.arrayContaining(['-R', REPO, '--body']));
    const body = comment[comment.indexOf('--body') + 1];
    expect(body).toContain(`Merge task AT0.7.3.1 rejected: \`pr readiness\` AT0.7 does not read READY at head ${HEAD}.`);
    expect(body).toContain('Seats: blind=APPROVE@7e25dab0, local=PENDING@none (does not count).');
    expect(body).toContain('— Maren, merge-train-operator');
    expect(handBack.slice(5, 8)).toEqual(['--code', 'refused', '--text']);
    expect(handBack[8]).toContain(`#5999 not READY at 7e25dab0 (readiness AT0.7 false;`);
    expect(lines).toContain(`  rejected #5999: ${COMMENT_URL}`);
    expect(result).toEqual({ checked: 1, rejected: 1, wouldReject: 0 });
  });

  it('caps the hand-back text at 1900 characters', () => {
    const slots = Array.from({ length: 200 }, (_, i) => ({ slot: `seat${i}`, verdict: 'APPROVE', head: HEAD, counts: true }));
    const { writes } = go(world({ readiness: { 'AT0.7': { ready: false, slots } } }), true);
    const handBack = writes()[1];
    expect(handBack[8].length).toBe(1900);
  });
});

describe('#6052 reject-invalid-tasks: every other answer leaves the task', () => {
  const cases: [string, Partial<World>, string][] = [
    ['ready true', { readiness: { 'AT0.7': { ready: true, slots: [] } } }, 'readiness true'],
    ['ready null', { readiness: { 'AT0.7': { ready: null, slots: [] } } }, 'readiness null'],
    ['a readiness error', { readiness: {} }, 'readiness unreadable'],
    ['a closed PR', { prs: { 5999: { state: 'closed', head: HEAD } } }, 'PR not open or unreadable'],
    ['an unreadable PR', { prs: { 5999: null } }, 'PR not open or unreadable'],
    ['a failed task list', { carriers: { 5999: null } }, 'no build task found'],
    ['no ancestor among the carriers', { carriers: { 5999: ['AT0.7.3.1', 'AT0.8', 'AT0.7.1'] } }, 'no build task found'],
  ];
  for (const [name, over, why] of cases) {
    it(`${name}: left alone, nothing written even with --apply`, () => {
      const { writes, lines, result } = go(world(over), true);
      expect(writes()).toEqual([]);
      expect(lines).toContain(`leave   #5999 AT0.7.3.1: ${why}`);
      expect(result).toEqual({ checked: 1, rejected: 0, wouldReject: 0 });
    });
  }
});

describe('#7273 reject-invalid-tasks: the old owner', () => {
  it('a build task recorded under hadron-memory is found for an amalitlab repo, so the false readiness rejects', () => {
    // Under a lookup that names only the given owner, no build task is found and the task is left.
    const r = go(world({ refOwner: 'hadron-memory' }), false);
    expect(r.lines.some((l) => l.startsWith('would reject #5999'))).toBe(true);
  });
});

describe('#6052 reject-invalid-tasks: which tasks and which build task', () => {
  it('reads only PENDING tasks titled "Merge hadron-server#<n>"', () => {
    const mine: Task[] = [
      { handle: 'AT0.1.1', title: 'Merge hadron-server#5999', status: 'STARTED' },
      { handle: 'AT0.2.1', title: 'Build hadron-server#5999', status: 'PENDING' },
      { handle: 'AT0.3.1', title: 'Merge hadron-portal#12', status: 'PENDING' },
    ];
    const { calls, lines, result } = go(world({ mine }), true);
    expect(calls).toEqual([['amalit', 'team', 'task', 'mine', '--json']]);
    expect(lines).toEqual(['no unstarted merge tasks']);
    expect(result).toEqual({ checked: 0, rejected: 0, wouldReject: 0 });
  });

  it('accepts the task list wrapped in {tasks: [...]}', () => {
    const w = world();
    const f = fake(w);
    const run = (cmd: string, args: string[]) => (args.join(' ') === 'team task mine --json' ? JSON.stringify({ tasks: w.mine }) : f.run(cmd, args));
    expect(reject.rejectInvalidTasks(run, { ...disk(), operator: 'Maren', apply: false, log: () => {} })).toEqual({ checked: 1, rejected: 0, wouldReject: 1 });
  });

  it('the build task is the shortest ancestor handle; a handle that only shares a string prefix is not an ancestor', () => {
    // AT0.7 and AT0.7.3 are ancestors of AT0.7.3.1; AT0.73 is not (it only shares the text "AT0.7").
    const carriers = { 5999: ['AT0.73', 'AT0.7.3', 'AT0.7'] };
    const readiness = { 'AT0.7': { ready: false, slots: [] }, 'AT0.7.3': { ready: true }, 'AT0.73': { ready: true } };
    const { calls } = go(world({ carriers, readiness }), false);
    expect(calls.filter((c) => c[2] === 'pr').map((c) => c[4])).toEqual(['AT0.7']);
  });

  it('asks readiness at the PR head', () => {
    const { calls } = go(world(), false);
    expect(calls.find((c) => c[2] === 'pr')).toEqual(['amalit', 'team', 'pr', 'readiness', 'AT0.7', '--head', HEAD, '--json']);
  });

  it('two tasks: one rejected, one left, each judged on its own PR', () => {
    const w = world({
      mine: [
        { handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'PENDING' },
        { handle: 'AT0.9.2.1', title: 'Merge hadron-server#6001', status: 'PENDING' },
      ],
      prs: { 5999: { state: 'open', head: HEAD }, 6001: { state: 'open', head: 'b'.repeat(40) } },
      carriers: { 5999: ['AT0.7'], 6001: ['AT0.9'] },
      readiness: { 'AT0.7': { ready: false, slots: [] }, 'AT0.9': { ready: true } },
    });
    const { writes, lines, result } = go(w, true);
    expect(writes().map((c) => c.slice(0, c[0] === 'gh' ? 4 : 5).join(' '))).toEqual([
      'amalit team task start AT0.7.3.1', 'amalit team task hand-back AT0.7.3.1', 'gh pr comment 5999',
    ]);
    expect(lines).toContain('leave   #6001 AT0.9.2.1: readiness true');
    expect(lines.at(-1)).toBe('2 unstarted checked, 1 rejected');
    expect(result).toEqual({ checked: 2, rejected: 1, wouldReject: 0 });
  });
});

describe('#6052 reject-invalid-tasks: the command line', () => {
  it('parseArgs: --operator is required; --apply is off unless given', () => {
    expect(reject.parseArgs(['--operator', 'Maren'])).toEqual({ operator: 'Maren', apply: false });
    expect(reject.parseArgs(['--operator', 'Maren', '--apply'])).toEqual({ operator: 'Maren', apply: true });
    expect(reject.parseArgs(['--apply'])).toBeNull();
  });

  it('main: no operator prints the usage and exits 2 without a call', () => {
    const f = fake(world());
    const err: string[] = [];
    expect(reject.main(['--apply'], { run: f.run, fs: disk().fs, env: { TRAIN_HOME: HOME }, log: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err).toEqual(['usage: merge-train-operator-reject-invalid-tasks.mjs --operator <worker> [--apply]']);
    expect(f.calls).toEqual([]);
  });

  it('main: a run exits 0', () => {
    const f = fake(world());
    expect(reject.main(['--operator', 'Maren'], { run: f.run, fs: disk().fs, env: { TRAIN_HOME: HOME }, log: () => {}, err: () => {} })).toBe(0);
    expect(f.writes()).toEqual([]);
  });
});

describe('#6498 reject-invalid-tasks: P2 rows', () => {
  it('a failed hand-back after a successful start posts no PR comment (no announcement of a rejection that did not happen)', () => {
    const w = world(); const f = fake(w);
    const run = (cmd: string, args: string[]) => { if (args.join(' ').startsWith('team task hand-back ')) throw new Error('503'); return f.run(cmd, args); };
    expect(() => reject.rejectInvalidTasks(run, { ...disk(), operator: 'Maren', apply: true, log: () => {} })).toThrow('503');
    expect(f.writes().map((c) => c.slice(0, c[0] === 'gh' ? 4 : 5).join(' '))).toEqual(['amalit team task start AT0.7.3.1']);
  });

  it('a failed start posts no PR comment either', () => {
    const w = world(); const f = fake(w);
    const run = (cmd: string, args: string[]) => { if (args.join(' ').startsWith('team task start ')) throw new Error('503'); return f.run(cmd, args); };
    expect(() => reject.rejectInvalidTasks(run, { ...disk(), operator: 'Maren', apply: true, log: () => {} })).toThrow('503');
    expect(f.calls.some((c) => c[0] === 'gh' && c[1] === 'pr')).toBe(false);
  });

  it('a literal null from an unbound session is a named error, not a SyntaxError', () => {
    expect(() => reject.rejectInvalidTasks(() => 'null', { ...disk(), operator: 'Maren', apply: false, log: () => {} })).toThrow(/unbound session/);
  });

  it('a bracketed note line before the payload does not break parsing', () => {
    expect(reject.json('note [ok]\n[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(reject.json('[1] a note\n[{"a":1}]')).toEqual([{ a: 1 }]);
  });

  it('parseArgs refuses a flag in place of the operator', () => {
    expect(reject.parseArgs(['--operator', '--apply'])).toBeNull();
  });
});

describe('#7672 reject-invalid-tasks: a PR comment that fails after the hand-back', () => {
  const two = () => world({
    mine: [
      { handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'PENDING' },
      { handle: 'AT0.9.2.1', title: 'Merge hadron-server#6001', status: 'PENDING' },
    ],
    prs: { 5999: { state: 'open', head: HEAD }, 6001: { state: 'open', head: 'b'.repeat(40) } },
    carriers: { 5999: ['AT0.7'], 6001: ['AT0.9'] },
    readiness: { 'AT0.7': { ready: false, slots: [] }, 'AT0.9': { ready: false, slots: [] } },
  });

  it('is loud: the unposted text is printed, the other tasks are still judged, and the run then throws naming the PR', () => {
    const f = fake(two()); const lines: string[] = [];
    const run = (cmd: string, args: string[]) => { const out = f.run(cmd, args); if (cmd === 'gh' && args[1] === 'comment' && args[2] === '5999') throw new Error('502'); return out; };
    expect(() => reject.rejectInvalidTasks(run, { ...disk(), operator: 'Maren', apply: true, log: (s: string) => lines.push(s) })).toThrow(/#5999.*not told/);
    expect(f.writes().map((c) => c.slice(0, c[0] === 'gh' ? 4 : 5).join(' '))).toEqual([
      'amalit team task start AT0.7.3.1', 'amalit team task hand-back AT0.7.3.1', 'gh pr comment 5999',
      'amalit team task start AT0.9.2.1', 'amalit team task hand-back AT0.9.2.1', 'gh pr comment 6001',
    ]);
    const loud = lines.find((l) => l.includes('NOT POSTED'));
    expect(loud).toContain('#5999');
    expect(loud).toContain('Merge task AT0.7.3.1 rejected:');
    expect(lines.at(-1)).toBe('2 unstarted checked, 2 rejected');
  });
});

describe('#7672 reject-invalid-tasks: reading JSON', () => {
  it('a structured log line after the payload is not taken for the payload', () => {
    expect(reject.json('[\n  {"a": 1}\n]\n{"level":"info"}')).toEqual([{ a: 1 }]);
  });

  it('a log line before the payload is skipped: the first value of the shape asked for is taken', () => {
    const isList = (x: unknown) => Array.isArray(x);
    expect(reject.json('{"level":"warn"}\n[{"a":1}]\n{"level":"info"}', isList)).toEqual([{ a: 1 }]);
    expect(() => reject.json('{"level":"warn"}', isList)).toThrow(/no JSON/);
  });

  it('log lines around every answer do not hide a task that must be rejected', () => {
    const f = fake(world()); const lines: string[] = [];
    const run = (cmd: string, args: string[]) => { const out = f.run(cmd, args); return args.includes('--json') || args.includes('--jq') ? `{"level":"warn"}\n${out}\n{"level":"info"}` : out; };
    expect(reject.rejectInvalidTasks(run, { ...disk(), operator: 'Maren', apply: true, log: (l: string) => lines.push(l) })).toEqual({ checked: 1, rejected: 1, wouldReject: 0 });
  });
});

describe('#7672 reject-invalid-tasks: a reject that broke off is settled by the next run', () => {
  const START = 'amalit team task start AT0.7.3.1'; const BACK = 'amalit team task hand-back AT0.7.3.1'; const TELL = 'gh pr comment 5999';
  const name = (c: string[]) => c.slice(0, c[0] === 'gh' ? 4 : 5).join(' ');

  /** One world, one disk, several runs. `fail` makes the matching call throw, before or after the server applied it. */
  function operator(w: World, files: Record<string, string> = {}) {
    const f = fake(w); const d = disk(files);
    const runOnce = (o: { apply?: boolean; fail?: (call: string) => 'before' | 'after' | undefined } = {}) => {
      const from = f.calls.length; const lines: string[] = []; let thrown: { exitCode?: number; message: string } | undefined;
      const run = (cmd: string, args: string[]) => {
        const how = o.fail?.([cmd, ...args].join(' '));
        if (how === 'before') { f.calls.push([cmd, ...args]); throw new Error('503'); }
        const out = f.run(cmd, args);
        if (how === 'after') throw new Error('502');
        return out;
      };
      try { reject.rejectInvalidTasks(run, { fs: d.fs, home: HOME, operator: 'Maren', apply: o.apply ?? true, log: (s: string) => lines.push(s) }); } catch (e) { thrown = e as Error; }
      const seen = f.calls.slice(from);
      return { lines, thrown, writes: seen.map(name).filter((c) => [START, BACK, TELL].includes(c)), calls: seen.map((c) => c.join(' ')) };
    };
    const entries = () => (JOURNAL in d.store ? Object.keys(JSON.parse(d.store[JOURNAL]).entries) : []);
    return { ...f, ...d, runOnce, entries };
  }
  const on = (prefix: string, how: 'before' | 'after') => (call: string) => (call.startsWith(prefix) ? how : undefined);
  const ENTRY = { handle: 'AT0.7.3.1', n: 5999, handBackBefore: null, started: true, body: 'Merge task AT0.7.3.1 rejected: earlier text' };
  const journal = (entry: unknown = ENTRY) => ({ [JOURNAL]: JSON.stringify({ entries: { 'id-AT0.7.3.1': entry } }) });
  const started = (over: Partial<World> = {}) => world({ mine: [{ handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'STARTED' }], ...over });

  it('the entry is on disk before the start, and gone once the PR has its comment', () => {
    const o = operator(world()); let atStart: string[] = [];
    const r = o.runOnce({ fail: (c) => { if (c.startsWith(START)) atStart = o.entries(); return undefined; } });
    expect(r.thrown).toBeUndefined();
    expect(atStart).toEqual(['id-AT0.7.3.1']);
    expect(o.entries()).toEqual([]);
  });

  it('the hand-back failed: the next run hands back without a second start, comments once, and a third run does nothing', () => {
    const o = operator(world());
    const first = o.runOnce({ fail: on(BACK, 'before') });
    expect(first.writes).toEqual([START, BACK]);
    expect(first.thrown?.exitCode).toBe(6);
    expect(first.thrown?.message).toContain('#5999 AT0.7.3.1: started, the hand-back failed (503)');
    const second = o.runOnce();
    expect(second.thrown).toBeUndefined();
    expect(second.writes).toEqual([BACK, TELL]);
    expect(o.entries()).toEqual([]);
    expect(o.runOnce().writes).toEqual([]);
    expect(o.comments[5999]).toHaveLength(1);
  });

  it('the hand-back applied but its answer was lost: the next run reads the task by id and only comments', () => {
    const o = operator(world());
    expect(o.runOnce({ fail: on(BACK, 'after') }).writes).toEqual([START, BACK]);
    const second = o.runOnce();
    expect(second.calls).toContain('amalit team task get id-AT0.7.3.1 --json');
    expect(second.writes).toEqual([TELL]);
    expect(o.comments[5999][0]).toContain(`does not read READY at head ${HEAD}`);
    expect(o.entries()).toEqual([]);
  });

  it('an earlier hand-back of the same task is not taken for this one', () => {
    const before = { handedBackAt: '2026-12-01T00:00:00.000Z' };
    const o = operator(world({ mine: [{ handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'PENDING', handBack: before }] }));
    o.runOnce({ fail: on(BACK, 'before') });
    expect(o.runOnce().writes).toEqual([BACK, TELL]);
  });

  it('the start applied but its answer was lost: read back at once, and the reject is finished in the same run', () => {
    const o = operator(world());
    const r = o.runOnce({ fail: on(START, 'after') });
    expect(r.writes).toEqual([START, BACK, TELL]);
    expect(r.thrown).toBeUndefined();
    expect(o.entries()).toEqual([]);
  });

  it('the start never applied: the entry is forgotten and the ordinary pass judges the task afresh', () => {
    const o = operator(world());
    o.runOnce({ fail: on(START, 'before') });
    const second = o.runOnce();
    expect(second.writes).toEqual([START, BACK, TELL]);
    expect(second.thrown).toBeUndefined();
  });

  describe('only a start this script confirmed is ever handed back', () => {
    /** The operator starts the merge task on purpose, after the script's run and before the next one. */
    const startsIt = (o: ReturnType<typeof operator>) => { o.tasks.get('id-AT0.7.3.1')!.status = 'STARTED'; };
    const left = (o: ReturnType<typeof operator>) => {
      const next = o.runOnce();
      expect(next.writes).toEqual([]);
      expect(o.tasks.get('id-AT0.7.3.1')!.status).toBe('STARTED');
      expect(o.entries()).toEqual([]);
      return next;
    };

    it('the start failed and never applied: the entry goes at once, the run ends non-zero, and the operator\'s own start stays', () => {
      const o = operator(world());
      const first = o.runOnce({ fail: on(START, 'before') });
      expect(first.thrown?.exitCode).toBe(6);
      expect(o.entries()).toEqual([]);
      startsIt(o);
      expect(left(o).thrown).toBeUndefined();
    });

    it('the start was refused because the operator had just started it: left to the operator, now and later', () => {
      const o = operator(world());
      const first = o.runOnce({ fail: (c) => { if (c.startsWith(START)) startsIt(o); return undefined; } });
      expect(first.writes).toEqual([START]);
      expect(first.thrown?.message).toContain('already started');
      expect(o.entries()).toEqual([]);
      left(o);
    });

    it('the start failed and the task could not be read: a later STARTED is left to the operator and reported once', () => {
      const o = operator(world());
      o.runOnce({ fail: (c) => (c.startsWith(START) || c.startsWith('amalit team task get') ? 'before' : undefined) });
      expect(o.entries()).toEqual(['id-AT0.7.3.1']);
      startsIt(o);
      const next = left(o);
      expect(next.thrown?.exitCode).toBe(6);
      expect(next.thrown?.message).toContain('not known who started it');
      expect(o.runOnce().thrown).toBeUndefined();
    });
  });

  it('the start failed, the task could not be read, and it never applied: the next run judges it afresh and rejects it', () => {
    const o = operator(world());
    o.runOnce({ fail: (c) => (c.startsWith(START) || c.startsWith('amalit team task get') ? 'before' : undefined) });
    const next = o.runOnce();
    expect(next.writes).toEqual([START, BACK, TELL]);
    expect(next.thrown).toBeUndefined();
  });

  it('an entry kept because the task is unreadable by id: the ordinary pass of the same run does not reject it', () => {
    const o = operator(world(), journal());
    const r = o.runOnce({ fail: on('amalit team task get', 'before') });
    expect(r.writes).toEqual([]);
    expect(o.entries()).toEqual(['id-AT0.7.3.1']);
  });

  it('a hand-back made by hand is not announced as this script\'s reject', () => {
    const o = operator(world());
    o.runOnce({ fail: on(BACK, 'before') });
    Object.assign(o.tasks.get('id-AT0.7.3.1')!, { status: 'PENDING', assignee: null, handBack: { handedBackAt: '2026-12-21T11:00:00.000Z', text: 'wrong role for me' } });
    const next = o.runOnce();
    expect(next.writes).toEqual([]);
    expect(next.thrown).toBeUndefined();
    expect(o.entries()).toEqual([]);
  });

  it('the PR is told but the entry cannot be removed: reported, and the next task is still judged', () => {
    const o = operator(world({
      mine: [{ handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'PENDING' }, { handle: 'AT0.9.2.1', title: 'Merge hadron-server#6001', status: 'PENDING' }],
      prs: { 5999: { state: 'open', head: HEAD }, 6001: { state: 'open', head: HEAD } },
      carriers: { 5999: ['AT0.7'], 6001: ['AT0.9'] },
      readiness: { 'AT0.7': { ready: false }, 'AT0.9': { ready: true } },
    }));
    const write = o.fs.write;
    const r = o.runOnce({ fail: (c) => { if (c.startsWith(TELL)) o.fs.write = () => { o.fs.write = write; throw new Error('EROFS'); }; return undefined; } });
    expect(r.thrown?.exitCode).toBe(6);
    expect(r.thrown?.message).toContain('#5999 AT0.7.3.1: the PR is told, its entry could not be removed');
    expect(r.lines).toContain('leave   #6001 AT0.9.2.1: readiness true');
  });

  it('the comment failed: the next run posts it', () => {
    const o = operator(world());
    const first = o.runOnce({ fail: on(TELL, 'before') });
    expect(first.thrown?.exitCode).toBe(6);
    expect(first.lines.some((l) => l.includes('NOT POSTED on #5999') && l.includes('Merge task AT0.7.3.1 rejected:'))).toBe(true);
    expect(o.runOnce().writes).toEqual([TELL]);
    expect(o.comments[5999]).toHaveLength(1);
  });

  it('the comment was posted but its answer was lost: it is not posted twice', () => {
    const o = operator(world());
    o.runOnce({ fail: on(TELL, 'after') });
    const second = o.runOnce();
    expect(second.writes).toEqual([]);
    expect(second.thrown).toBeUndefined();
    expect(o.entries()).toEqual([]);
  });

  it('a comment about another task on the same PR is not mistaken for this one\'s', () => {
    const o = operator(world());
    o.comments[5999] = ['Merge task AT0.7.3.10 rejected: x', 'Merge task AT0.7.3 rejected: y'];
    o.runOnce({ fail: on(TELL, 'before') });
    expect(o.runOnce().writes).toEqual([TELL]);
  });

  it('unreadable PR comments: nothing is posted, the entry is kept', () => {
    const o = operator(world());
    o.runOnce({ fail: on(TELL, 'before') });
    const second = o.runOnce({ fail: on(`gh api repos/${REPO}/issues/5999/comments`, 'before') });
    expect(second.writes).toEqual([]);
    expect(second.thrown?.exitCode).toBe(6);
    expect(o.entries()).toEqual(['id-AT0.7.3.1']);
  });

  it('#8070: the run\'s own GitHub login unreadable: nothing is posted, the entry is kept', () => {
    const o = operator(world());
    o.runOnce({ fail: on(TELL, 'before') });
    const second = o.runOnce({ fail: on('gh api user --jq .login', 'before') });
    expect(second.writes).toEqual([]);
    expect(second.thrown?.exitCode).toBe(6);
    expect(o.entries()).toEqual(['id-AT0.7.3.1']);
  });

  it('handed back, but the PR closed before it was told: nothing is posted, the entry is forgotten', () => {
    const w = world(); const o = operator(w);
    o.runOnce({ fail: on(TELL, 'before') });
    w.prs[5999] = { state: 'closed', head: HEAD };
    const second = o.runOnce();
    expect(second.writes).toEqual([]);
    expect(second.thrown).toBeUndefined();
    expect(o.entries()).toEqual([]);
  });

  it('READY again: not handed back, left STARTED, the entry forgotten', () => {
    const o = operator(started({ readiness: { 'AT0.7': { ready: true, slots: [] } } }), journal());
    const r = o.runOnce();
    expect(r.writes).toEqual([]);
    expect(r.thrown).toBeUndefined();
    expect(r.lines.some((l) => l.includes('readiness true now: the task stays STARTED, yours'))).toBe(true);
    expect(o.entries()).toEqual([]);
  });

  const kept: [string, Partial<World>][] = [
    ['readiness', { readiness: {} }],
    ['the PR', { prs: { 5999: null } }],
    ['the task list', { carriers: { 5999: null } }],
  ];
  for (const [what, over] of kept) {
    it(`${what} unreadable on the retry: nothing is written and the entry is kept`, () => {
      const o = operator(started(over), journal());
      const r = o.runOnce();
      expect(r.writes).toEqual([]);
      expect(r.thrown?.exitCode).toBe(6);
      expect(o.entries()).toEqual(['id-AT0.7.3.1']);
    });
  }

  it('the task itself unreadable: nothing is written and the entry is kept', () => {
    const o = operator(started(), journal());
    const r = o.runOnce({ fail: on('amalit team task get', 'before') });
    expect(r.writes).toEqual([]);
    expect(r.thrown?.message).toContain('the task is unreadable');
    expect(o.entries()).toEqual(['id-AT0.7.3.1']);
  });

  const settled: [string, Partial<Task>, Partial<World>][] = [
    ['FINISHED', { status: 'FINISHED' }, {}],
    ['CANCELLED', { status: 'CANCELLED' }, {}],
    ['started by another operator', { assignee: 'Otto' }, {}],
    ['on a PR closed since', {}, { prs: { 5999: { state: 'closed', head: HEAD } } }],
  ];
  for (const [what, task, over] of settled) {
    it(`a task ${what}: nothing is written, the entry is forgotten`, () => {
      const o = operator(world({ mine: [{ handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'STARTED', ...task }], ...over }), journal());
      const r = o.runOnce();
      expect(r.writes).toEqual([]);
      expect(r.thrown).toBeUndefined();
      expect(o.entries()).toEqual([]);
    });
  }

  it('a STARTED task with no entry is never touched, whatever its readiness', () => {
    const o = operator(started());
    const r = o.runOnce();
    expect(r.writes).toEqual([]);
    expect(r.lines).toEqual(['no unstarted merge tasks']);
  });

  describe('the active train', () => {
    const train = (over: object) => ({ [TRAIN_JSON]: JSON.stringify({ train: 't', status: 'testing', prs: [5999, 6001], ...over }) });

    it('a PR on it: the task is left, the entry kept and reported', () => {
      const o = operator(started(), { ...journal(), ...train({}) });
      const r = o.runOnce();
      expect(r.writes).toEqual([]);
      expect(r.thrown?.exitCode).toBe(6);
      expect(r.thrown?.message).toContain('#5999 AT0.7.3.1: the PR is on the active train');
      expect(o.entries()).toEqual(['id-AT0.7.3.1']);
    });

    it('an entry kept for a task still PENDING: the ordinary pass of the same run does not reject it', () => {
      const o = operator(world(), { ...journal(), ...train({}) });
      const r = o.runOnce();
      expect(r.writes).toEqual([]);
      expect(r.thrown?.message).toMatch(/^1 reject\(s\) unfinished.*on the active train/);
      expect(o.entries()).toEqual(['id-AT0.7.3.1']);
    });

    it('the ordinary pass leaves a PENDING task whose PR is on it, or when train.json is unreadable', () => {
      for (const [file, why] of [[train({}), 'the PR is on the active train'], [{ [TRAIN_JSON]: '{"status":' }, 'train.json is unreadable']] as const) {
        const r = operator(world(), file).runOnce();
        expect(r.writes, why).toEqual([]);
        expect(r.lines.some((l) => l.startsWith('leave   #5999 AT0.7.3.1: ') && l.includes(why)), why).toBe(true);
      }
    });

    it('whatever its readiness: a READY PR on it keeps its entry too', () => {
      const o = operator(started({ readiness: { 'AT0.7': { ready: true } } }), { ...journal(), ...train({}) });
      o.runOnce();
      expect(o.entries()).toEqual(['id-AT0.7.3.1']);
    });

    it('a train that is done, or that does not list the PR, holds nothing back', () => {
      for (const over of [{ status: 'done' }, { prs: [6001] }]) {
        expect(operator(started(), { ...journal(), ...train(over) }).runOnce().writes, JSON.stringify(over)).toEqual([BACK, TELL]);
      }
    });

    it('an unreadable train.json is not "no train": the entry is kept', () => {
      const o = operator(started(), { ...journal(), [TRAIN_JSON]: '{"status":' });
      const r = o.runOnce();
      expect(r.writes).toEqual([]);
      expect(r.thrown?.message).toContain('train.json is unreadable');
    });
  });

  it('one task\'s failure does not stop the next one', () => {
    const o = operator(world({
      mine: [{ handle: 'AT0.7.3.1', title: 'Merge hadron-server#5999', status: 'PENDING' }, { handle: 'AT0.9.2.1', title: 'Merge hadron-server#6001', status: 'PENDING' }],
      prs: { 5999: { state: 'open', head: HEAD }, 6001: { state: 'open', head: HEAD } },
      carriers: { 5999: ['AT0.7'], 6001: ['AT0.9'] },
      readiness: { 'AT0.7': { ready: false }, 'AT0.9': { ready: false } },
    }));
    const r = o.runOnce({ fail: on(START, 'before') });
    expect(r.calls.some((c) => c.startsWith('amalit team task hand-back AT0.9.2.1'))).toBe(true);
    expect(r.thrown?.message).toMatch(/^1 reject\(s\) unfinished/);
    expect(o.entries()).toEqual([]);
  });

  it('a dry run says what it would settle and writes nothing, the journal and the lock included', () => {
    const o = operator(started(), journal());
    const r = o.runOnce({ apply: false });
    expect(r.writes).toEqual([]);
    expect(r.lines.some((l) => l.startsWith('would hand back #5999 AT0.7.3.1'))).toBe(true);
    expect(o.log).toEqual([]);
  });

  describe('the journal file', () => {
    for (const [what, text] of [['cut short', '{"entries": {'], ['of another shape', '[]'], ['holding a broken entry', '{"entries":{"x":{"n":1}}}']]) {
      it(`${what}: refused with exit 5, nothing remote is written, the file is left as it is and the lock is released`, () => {
        const o = operator(world(), { [JOURNAL]: text });
        const r = o.runOnce();
        expect(r.thrown?.exitCode).toBe(5);
        expect(r.thrown?.message).toContain('is damaged');
        expect(r.writes).toEqual([]);
        expect(o.store[JOURNAL]).toBe(text);
        expect(LOCK in o.store).toBe(false);
      });
    }

    it('unwritable: refused with exit 5 before the start', () => {
      const o = operator(world());
      o.fs.write = () => { throw new Error('EROFS'); };
      const r = o.runOnce();
      expect(r.thrown?.exitCode).toBe(5);
      expect(r.writes).toEqual([]);
    });

    it('is written to a temporary file and renamed, never in place', () => {
      const o = operator(world());
      o.runOnce();
      expect(o.log.filter((l) => l === `write ${JOURNAL}`)).toEqual([]);
      expect(o.log.filter((l) => l === `rename ${JOURNAL}`).length).toBeGreaterThan(0);
    });

    it('a second run at the same time is refused with exit 3, writes nothing and leaves the first run\'s lock', () => {
      const o = operator(started(), { ...journal(), [LOCK]: '4242\n' });
      const r = o.runOnce();
      expect(r.thrown?.exitCode).toBe(3);
      expect(r.thrown?.message).toContain('pid 4242');
      expect(r.calls).toEqual([]);
      expect(o.store[LOCK]).toBe('4242\n');
    });

    it('the lock is held during the writes and released after a run, a failed one included', () => {
      const o = operator(world()); let held = false;
      o.runOnce({ fail: (c) => { if (c.startsWith(BACK)) { held = LOCK in o.store; return 'before'; } return undefined; } });
      expect(held).toBe(true);
      expect(LOCK in o.store).toBe(false);
    });
  });

  it('main returns the stop\'s code and prints its message; any other error still throws', () => {
    const f = fake(started()); const d = disk({ ...journal(), [LOCK]: '4242\n' }); const errs: string[] = [];
    const deps = { fs: d.fs, env: { TRAIN_HOME: HOME }, log: () => {}, err: (s: string) => errs.push(s) };
    expect(reject.main(['--operator', 'Maren', '--apply'], { ...deps, run: f.run })).toBe(3);
    expect(errs[0]).toContain('another run holds');
    expect(() => reject.main(['--operator', 'Maren'], { ...deps, run: () => 'null' })).toThrow(/unbound session/);
  });

  it('parseArgs refuses an operator that is not a safe file name', () => {
    expect(reject.parseArgs(['--operator', '../x'])).toBeNull();
  });

  it('the real file system: the entry survives on disk between runs, no temporary file stays, and a held lock refuses', () => {
    const home = mkdtempSync(join(tmpdir(), 'mt-reject-7672-')); mkdirSync(join(home, 'state'));
    try {
      const f = fake(world()); const opts = { operator: 'Maren', apply: true, home, log: () => {} };
      const failing = (cmd: string, args: string[]) => { if (args[2] === 'hand-back') throw new Error('503'); return f.run(cmd, args); };
      expect(() => reject.rejectInvalidTasks(failing, opts)).toThrow('503');
      expect(readdirSync(join(home, 'state'))).toEqual(['reject-maren.json']);
      writeFileSync(join(home, 'state/reject-maren.json.lock'), '4242');
      expect(() => reject.rejectInvalidTasks(f.run, opts)).toThrow(/another run holds/);
      rmSync(join(home, 'state/reject-maren.json.lock'));
      reject.rejectInvalidTasks(f.run, opts);
      expect(f.comments[5999]).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(home, 'state/reject-maren.json'), 'utf8'))).toEqual({ entries: {} });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

/**
 * amalit-server#7750: the deferred P3s of #7723 (F2, F4, F7, F8, F9's CRLF pin). Each behaviour change is red on the
 * code before it; the CRLF pin holds behaviour that was already right and had no pin.
 */
describe('#7750 reject-invalid-tasks: reading JSON', () => {
  it('F2: many lines that open a bracket and never close it are a named refusal, not a quadratic scan', () => {
    const text = `${'[ an unbalanced note\n'.repeat(20000)}{"a":1}\n`;
    const t0 = Date.now();
    expect(() => reject.json(text)).toThrow(/no JSON in the answer within the scan budget/);
    // Wide on purpose (8062 BLIND P3): main's quadratic scan took about 15 s here; a loaded runner must not flake.
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('F2: a few unbalanced note lines before a large payload still parse', () => {
    const payload = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ handle: `AT0.${i}`, status: 'PENDING', title: 'x'.repeat(40) })));
    expect(reject.json(`[ note one\n{ note two\n${payload}\n`)).toHaveLength(5000);
  });

  it('F9: a CRLF payload, one line or pretty-printed, is read', () => {
    expect(reject.json('app: x\r\n{"a":1}\r\n')).toEqual({ a: 1 });
    expect(reject.json('[1] a note\r\n{\r\n  "a": [1, 2]\r\n}\r\n{"level":"info"}\r\n')).toEqual({ a: [1, 2] });
  });

  it('F4: a one-line list of non-tasks before the task list is not taken for it', () => {
    const f = fake(world()); const lines: string[] = [];
    const run = (cmd: string, args: string[]) => (args.join(' ') === 'team task mine --json' ? `[1]\n${f.run(cmd, args)}` : f.run(cmd, args));
    const r = reject.rejectInvalidTasks(run, { ...disk(), operator: 'Maren', apply: false, log: (s: string) => lines.push(s) });
    expect(r).toEqual({ checked: 1, rejected: 0, wouldReject: 1 });
  });
});

describe('#7750 reject-invalid-tasks: F7, the state file and its lock', () => {
  const opsBeforeStart = (o: ReturnType<typeof disk>, f: ReturnType<typeof fake>) => {
    let at: string[] = [];
    const run = (cmd: string, args: string[]) => { if (args.slice(0, 3).join(' ') === 'team task start' && !at.length) at = [...o.log]; return f.run(cmd, args); };
    reject.rejectInvalidTasks(run, { fs: o.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} });
    return at;
  };

  it('the entry is flushed to disk before the first remote write: the temporary file before the rename, the directory after', () => {
    const d = disk(); const f = fake(world());
    const at = opsBeforeStart(d, f);
    const tmp = at.find((l) => l.startsWith(`write ${JOURNAL}.`) && l.endsWith('.tmp'))?.slice(6);
    expect(tmp).toBeDefined();
    const i = (l: string) => at.indexOf(l);
    expect(i(`sync ${tmp}`)).toBeGreaterThan(i(`write ${tmp}`));
    expect(i(`rename ${JOURNAL}`)).toBeGreaterThan(i(`sync ${tmp}`));
    expect(i(`sync ${HOME}/state`)).toBeGreaterThan(i(`rename ${JOURNAL}`));
  });

  it('a failed rename leaves no temporary file, and refuses with exit 5 before the start', () => {
    const d = disk(); const f = fake(world());
    d.fs.rename = () => { throw new Error('EXDEV'); };
    let thrown: { exitCode?: number } | undefined;
    try { reject.rejectInvalidTasks(f.run, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} }); } catch (e) { thrown = e as { exitCode?: number }; }
    expect(thrown?.exitCode).toBe(5);
    expect(Object.keys(d.store).filter((k) => k.endsWith('.tmp'))).toEqual([]);
    expect(f.writes()).toEqual([]);
  });

  it('a lock is never taken over; the refusal says whether its process still runs', () => {
    for (const [runs, says] of [[false, 'no process 4242 runs on this host, so a killed run left it: remove the file'], [true, 'a process 4242 runs on this host; if it is not this script, remove the file']] as const) {
      const d = disk({ [LOCK]: '4242\n' }); const f = fake(world()); const asked: number[] = [];
      let thrown: { exitCode?: number; message: string } | undefined;
      try {
        reject.rejectInvalidTasks(f.run, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {}, pidRuns: (pid: number) => { asked.push(pid); return runs; } });
      } catch (e) { thrown = e as { exitCode?: number; message: string }; }
      expect(thrown?.exitCode, String(runs)).toBe(3);
      expect(thrown?.message).toContain(says);
      expect(asked).toEqual([4242]);
      expect(f.calls).toEqual([]);
      expect(d.store[LOCK]).toBe('4242\n');
    }
  });

  it('a pid this host cannot ask about gets the neutral refusal, never "no process runs" (8062 BLIND P3)', () => {
    const d = disk({ [LOCK]: '4242\n' }); const f = fake(world());
    let thrown: { exitCode?: number; message: string } | undefined;
    try { reject.rejectInvalidTasks(f.run, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {}, pidRuns: () => null }); } catch (e) { thrown = e as { exitCode?: number; message: string }; }
    expect(thrown?.exitCode).toBe(3);
    expect(thrown?.message).toContain('If no such process runs, remove the file and run again');
    expect(thrown?.message).not.toMatch(/no process 4242 runs|a process 4242 runs/);
    expect(d.store[LOCK]).toBe('4242\n');
  });

  it('pidRuns: true for a running process, false only when none runs (ESRCH), null when the host cannot say', () => {
    expect(reject.pidRuns(process.pid)).toBe(true);
    expect(reject.pidRuns(2147483647)).toBe(false); // ESRCH on Linux
    expect(reject.pidRuns(2 ** 31)).toBe(null); // out of range: process.kill refuses the argument, not ESRCH
  });

  it('#8070 (8062 LOCAL delta F2): pidRuns reads EPERM as a process that runs, as someone else', () => {
    const throwing = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
    expect(reject.pidRuns(4242, throwing('EPERM'))).toBe(true);
    expect(reject.pidRuns(4242, throwing('ESRCH'))).toBe(false);
    expect(reject.pidRuns(4242, throwing('EINVAL'))).toBe(null);
    const asked: unknown[][] = [];
    expect(reject.pidRuns(4242, (...a: unknown[]) => { asked.push(a); return true; })).toBe(true);
    expect(asked).toEqual([[4242, 0]]);
  });

  it('a directory flush that fails after the rename says the file was replaced, and still refuses before the start (8062 BLIND P3)', () => {
    const d = disk(); const f = fake(world());
    const sync = d.fs.sync;
    d.fs.sync = (p: string) => { if (p === `${HOME}/state`) throw new Error('EIO'); sync(p); };
    let thrown: { exitCode?: number; message: string } | undefined;
    try { reject.rejectInvalidTasks(f.run, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} }); } catch (e) { thrown = e as { exitCode?: number; message: string }; }
    expect(thrown?.exitCode).toBe(5);
    expect(thrown?.message).toContain(`${JOURNAL} was replaced, but ${HOME}/state could not be flushed (EIO)`);
    expect(thrown?.message).not.toContain('cannot be written');
    expect(f.writes()).toEqual([]);
  });

  it('$TRAIN_HOME/state is made when it is missing', () => {
    const home = mkdtempSync(join(tmpdir(), 'mt-reject-7750-'));
    try {
      const f = fake(world({ mine: [] }));
      expect(reject.rejectInvalidTasks(f.run, { operator: 'Maren', apply: true, home, log: () => {} })).toEqual({ checked: 0, rejected: 0, wouldReject: 0 });
      expect(readdirSync(join(home, 'state'))).toEqual([]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  for (const [what, id, handle] of [['a handle that reads as an option', 'id-AT0.7.3.1', '--help'], ['an id that reads as an option', '-x', 'AT0.7.3.1'], ['a handle with a space', 'id-AT0.7.3.1', 'AT0.7 --json']]) {
    it(`an entry with ${what} is damaged: refused before any call`, () => {
      const text = JSON.stringify({ entries: { [id]: { handle, n: 5999, handBackBefore: null, started: true, body: 'Merge task x rejected' } } });
      const d = disk({ [JOURNAL]: text }); const f = fake(world());
      let thrown: { exitCode?: number; message: string } | undefined;
      try { reject.rejectInvalidTasks(f.run, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} }); } catch (e) { thrown = e as { exitCode?: number; message: string }; }
      expect(thrown?.exitCode).toBe(5);
      expect(thrown?.message).toContain('is damaged');
      expect(f.calls).toEqual([]);
    });
  }
});

describe('#7750 reject-invalid-tasks: F8, telling the PR after a broken-off reject', () => {
  const TELL = 'gh pr comment 5999';
  /** A first run whose PR comment fails after the hand-back, then a second run on the same disk; the second's calls. */
  const twoRuns = (between: (f: ReturnType<typeof fake>) => void, secondOperator = 'Maren') => {
    const f = fake(world()); const d = disk();
    const failing = (cmd: string, args: string[]) => { if (cmd === 'gh' && args[0] === 'pr') { f.calls.push([cmd, ...args]); throw new Error('503'); } return f.run(cmd, args); };
    expect(() => reject.rejectInvalidTasks(failing, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} })).toThrow(/unfinished/);
    between(f);
    const from = f.calls.length;
    reject.rejectInvalidTasks(f.run, { fs: d.fs, home: HOME, operator: secondOperator, apply: true, log: () => {} });
    return { f, d, second: f.calls.slice(from) };
  };

  it('a comment that quotes the marker is not taken for the reject\'s own comment', () => {
    const { f, second } = twoRuns((w) => { w.comments[5999] = ['> Merge task AT0.7.3.1 rejected: `pr readiness` …\n\nWhy was this rejected?']; });
    expect(second.filter((c) => c.slice(0, 4).join(' ') === TELL)).toHaveLength(1);
    expect(f.comments[5999].at(-1)).toMatch(/^Merge task AT0\.7\.3\.1 rejected: /);
  });

  it('a signed comment that quotes the marker below its first line is not the reject\'s own (starts with, not contains)', () => {
    const { second } = twoRuns((w) => { w.comments[5999] = ['Re the reject:\n> Merge task AT0.7.3.1 rejected: earlier text\n\n— Maren, merge-train-operator']; });
    expect(second.filter((c) => c.slice(0, 4).join(' ') === TELL)).toHaveLength(1);
  });

  it('a comment that opens with the marker but lacks the script\'s signature is not the reject\'s own', () => {
    const { second } = twoRuns((w) => { w.comments[5999] = ['Merge task AT0.7.3.1 rejected: why? It reads READY now.\n\n— Byron']; });
    expect(second.filter((c) => c.slice(0, 4).join(' ') === TELL)).toHaveLength(1);
  });

  it('#8070: a comment with the marker and the signature from another login is not the reject\'s own', () => {
    const { f, second } = twoRuns((w) => { w.comments[5999] = [{ body: 'Merge task AT0.7.3.1 rejected: earlier text\n\n— Maren, merge-train-operator', login: 'byron-gh' }]; });
    expect(second.filter((c) => c.slice(0, 4).join(' ') === TELL)).toHaveLength(1);
    expect(f.comments[5999].at(-1)).toMatch(/^Merge task AT0\.7\.3\.1 rejected: /);
  });

  it('#8070 (8062 LOCAL delta F1): a comment that starts with the marker and quotes the signature mid-line is not the reject\'s own', () => {
    const { second } = twoRuns((w) => { w.comments[5999] = ['Merge task AT0.7.3.1 rejected: as "— Maren, merge-train-operator" wrote, but why?']; });
    expect(second.filter((c) => c.slice(0, 4).join(' ') === TELL)).toHaveLength(1);
  });

  it('the reject\'s own comment, signed, is still found: it is not posted twice', () => {
    const { second } = twoRuns((w) => { w.comments[5999] = ['Merge task AT0.7.3.1 rejected: earlier text\n\n— Maren, merge-train-operator']; });
    expect(second.filter((c) => c.slice(0, 4).join(' ') === TELL)).toEqual([]);
  });

  // 8062 BLIND P2: the journal is named by the lower-cased operator, so runs as Maren and maren share it; the
  // signature must be matched without case or the second run tells the PR twice.
  for (const second of ['maren', 'MAREN']) {
    it(`the reject's own comment signed "— Maren" is found by a run as ${second}: it is not posted twice`, () => {
      const { second: calls } = twoRuns((w) => { w.comments[5999] = ['Merge task AT0.7.3.1 rejected: earlier text\n\n— Maren, merge-train-operator']; }, second);
      expect(calls.filter((c) => c.slice(0, 4).join(' ') === TELL)).toEqual([]);
    });
  }

  it('a later run posting after the PR moved on says the head it names is no longer the PR\'s', () => {
    const NEW = 'f'.repeat(40);
    // A first run whose PR comment fails after the hand-back; the PR's head moves before the second run.
    const w = world(); const g = fake(w); const d = disk();
    const failing = (cmd: string, args: string[]) => { if (cmd === 'gh' && args[0] === 'pr') throw new Error('503'); return g.run(cmd, args); };
    expect(() => reject.rejectInvalidTasks(failing, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} })).toThrow(/unfinished/);
    w.prs[5999] = { state: 'open', head: NEW };
    reject.rejectInvalidTasks(g.run, { fs: d.fs, home: HOME, operator: 'Maren', apply: true, log: () => {} });
    const body = g.comments[5999].at(-1)!;
    expect(body).toMatch(new RegExp(`^Merge task AT0\\.7\\.3\\.1 rejected: .* at head ${HEAD}\\.`));
    expect(body).toContain(`Posted by a later run: the reject above was judged at the head it names; the PR head is now ${NEW}.`);
  });

  it('a later run posting at the same head adds no note', () => {
    const { f } = twoRuns(() => {});
    expect(f.comments[5999].at(-1)).not.toContain('Posted by a later run');
  });
});
