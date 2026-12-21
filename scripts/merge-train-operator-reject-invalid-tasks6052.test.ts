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
// @ts-expect-error — plain .mjs script, no type declarations by design
import * as reject from './merge-train-operator-reject-invalid-tasks.mjs';

const REPO = 'amalitlab/amalit-server';
const HEAD = '7e25dab02fbdcac6f207b2cc62ea6ea45ea46581';
const COMMENT_URL = `https://github.com/${REPO}/pull/5999#issuecomment-1`;

type Task = { handle: string; title: string; status: string };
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

const WRITES = new Set(['pr comment', 'team task start', 'team task hand-back']);

function fake(w: World) {
  const calls: string[][] = [];
  const run = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    const a = args.join(' ');
    if (cmd === 'amalit' && a === 'team task mine --json') return JSON.stringify(w.mine);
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
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'comment') return `${COMMENT_URL}\n`;
    if (cmd === 'amalit' && a.startsWith('team task start ')) return '✓ started\n';
    if (cmd === 'amalit' && a.startsWith('team task hand-back ')) return '✓ handed back\n';
    throw new Error(`unexpected call: ${cmd} ${a}`);
  };
  const writes = () => calls.filter(([cmd, ...args]) => WRITES.has(cmd === 'gh' ? args.slice(0, 2).join(' ') : args.slice(0, 3).join(' ')));
  return { run, calls, writes };
}

function go(w: World, apply: boolean) {
  const f = fake(w);
  const lines: string[] = [];
  const result = reject.rejectInvalidTasks(f.run, { operator: 'Maren', apply, log: (s: string) => lines.push(s) });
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
    expect(reject.rejectInvalidTasks(run, { operator: 'Maren', apply: false, log: () => {} })).toEqual({ checked: 1, rejected: 0, wouldReject: 1 });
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
    expect(reject.main(['--apply'], { run: f.run, log: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err).toEqual(['usage: merge-train-operator-reject-invalid-tasks.mjs --operator <worker> [--apply]']);
    expect(f.calls).toEqual([]);
  });

  it('main: a run exits 0', () => {
    const f = fake(world());
    expect(reject.main(['--operator', 'Maren'], { run: f.run, log: () => {}, err: () => {} })).toBe(0);
    expect(f.writes()).toEqual([]);
  });
});

describe('#6498 reject-invalid-tasks: P2 rows', () => {
  it('a failed hand-back after a successful start posts no PR comment (no announcement of a rejection that did not happen)', () => {
    const w = world(); const f = fake(w);
    const run = (cmd: string, args: string[]) => { if (args.join(' ').startsWith('team task hand-back ')) throw new Error('503'); return f.run(cmd, args); };
    expect(() => reject.rejectInvalidTasks(run, { operator: 'Maren', apply: true, log: () => {} })).toThrow('503');
    expect(f.writes().map((c) => c.slice(0, c[0] === 'gh' ? 4 : 5).join(' '))).toEqual(['amalit team task start AT0.7.3.1']);
  });

  it('a failed start posts no PR comment either', () => {
    const w = world(); const f = fake(w);
    const run = (cmd: string, args: string[]) => { if (args.join(' ').startsWith('team task start ')) throw new Error('503'); return f.run(cmd, args); };
    expect(() => reject.rejectInvalidTasks(run, { operator: 'Maren', apply: true, log: () => {} })).toThrow('503');
    expect(f.calls.some((c) => c[0] === 'gh' && c[1] === 'pr')).toBe(false);
  });

  it('a literal null from an unbound session is a named error, not a SyntaxError', () => {
    expect(() => reject.rejectInvalidTasks(() => 'null', { operator: 'Maren', apply: false, log: () => {} })).toThrow(/unbound session/);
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
    expect(() => reject.rejectInvalidTasks(run, { operator: 'Maren', apply: true, log: (s: string) => lines.push(s) })).toThrow(/#5999.*not told/);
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
});
