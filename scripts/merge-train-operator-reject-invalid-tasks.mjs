#!/usr/bin/env node
// Reject my UNSTARTED (PENDING) merge tasks whose PR does not read READY. Fast: one `pr readiness` call per task.
// Own file; the saved merge-train scripts are not touched. Dry run unless --apply.
// Run from your own bound worktree (team commands answer null elsewhere).
//   merge-train-operator-reject-invalid-tasks.mjs --operator Maren [--apply]
// Per PENDING task "Merge amalit-server#<n>" (or, before the rename, "Merge hadron-server#<n>"): the PR must be open; the build task is the task carrying the PR whose
// handle is an ancestor of the merge task's handle; `pr readiness <build> --head <PR head> --json` must answer
// ready === false. Anything else (closed PR, no build task, an error, ready true, ready null) is left alone.
// The reject is `task hand-back --code refused` (an assignee cannot cancel): the task is started first, then
// handed back: the server clears the assignee and excludes this worker from re-matching, so it waits in the queue for
// another operator and never returns to this one (cor:agt:050:29; a hand-back is refused on a pending task, hence the
// start). A PR comment gives the reason, once the hand-back is confirmed.
//
// A reject is three remote writes (start, hand-back, comment) and any of them can fail. Your healthy merge tasks are
// STARTED too, so a STARTED task does not say that a reject broke off: before the start, the script writes the reject to
// $TRAIN_HOME/state/reject-<operator>.json and removes it only when the PR has its comment. Each run first settles what
// is left there, from the task's state now (#7672):
//   the start never applied            forgotten; the ordinary pass judges the task afresh
//   started, the hand-back is missing  readiness is read again: false hands back and comments, true leaves it started
//   started, nobody knows by whom      forgotten and reported: only a start this script CONFIRMED is ever handed back,
//                                      because you may have started the task on purpose since
//   handed back, the comment missing   comments, unless a PR comment already starts "Merge task <handle> rejected",
//                                      carries this script's signature line and was posted by the login `gh` runs as
//                                      (one that quotes it, or comes from another account, does not count); a comment
//                                      posted after the PR moved on says the head it names is no longer the PR's
//   handed back by hand                forgotten: that is not this script's reject
//   ended, or given to someone else    forgotten
//   unreadable                         kept for the next run
// An entry whose PR is on the active train (train.json lists it and is not `done`) is left, kept and reported, whatever
// its readiness, and a PENDING task whose PR is on it is left too: a task is never handed back from under a running
// train. Tasks left STARTED by runs before #7672 have no entry and are yours. The file is per host, written durably
// (flushed to disk) before each remote write; $TRAIN_HOME/state is made when missing. One run at a time: a lock file
// beside it refuses a second. A lock left by a killed run is not taken over: the refusal says whether its process
// still runs, and you remove it (#7750).
// Exit: 0 done; 2 usage; 3 another run holds the lock; 5 the state file or its lock cannot be read or written (nothing
// remote was written for the task at hand); 6 a reject is unfinished: each is named, with what happens to it next.
//
// hadron-server#6052: authored by Maren (merge-train-operator) on 2026-12-03 at Holger's request and saved in
// tasks:set-up-the-merge-train with no source commit; moved here so it has one. The `gh` and `amalit` calls go through
// an injected runner (`run(cmd, args)` returns stdout and throws on a non-zero exit, as execFileSync does), so
// scripts/merge-train-operator-reject-invalid-tasks6052.test.ts drives it with fake output.
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_REPO, dedupeTasksById, isReadiness, isTask, isTaskList, jsonIn, mergeTaskTitle, pullRequestUrls, SAFE_NAME, trainHome } from './merge-train-repo.mjs';

export { DEFAULT_REPO };
export const USAGE = 'usage: merge-train-operator-reject-invalid-tasks.mjs --operator <worker> [--apply]';

/** The real runner: stdout of the command, or a throw on a non-zero exit. */
export const execRunner = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

/** The JSON in a command's output (see merge-train-repo.mjs, shared with the close-out script). */
export const json = jsonIn;

/** `a` is an ancestor of `b` when `b` is under it in the handle tree (AT0.7 of AT0.7.3, never of AT0.73). */
export const isAncestor = (a, b) => b.startsWith(`${a}.`);

/** `{ operator, apply }`, or null when `--operator` is missing or not a safe name (it names the state file). */
export function parseArgs(argv) {
  const i = argv.indexOf('--operator');
  const operator = i >= 0 ? argv[i + 1] : undefined;
  if (!operator || !SAFE_NAME.test(operator)) return null;
  return { operator, apply: argv.includes('--apply') };
}

/** A stop with its own exit code: main prints the message and returns the code. */
export class Stop extends Error {
  constructor(exitCode, message) { super(message); this.exitCode = exitCode; }
}
const reason = (e) => String(e?.message ?? e).split('\n')[0];

/**
 * The file system the journal uses. `create` fails with EEXIST when the file is there (the lock). `sync` flushes a file
 * or a directory to disk; `mkdir` makes a directory and its parents, and is quiet when it is there.
 */
export const realFs = {
  exists: existsSync,
  read: (p) => readFileSync(p, 'utf8'),
  write: (p, s) => writeFileSync(p, s),
  rename: (a, b) => renameSync(a, b),
  create: (p, s) => writeFileSync(p, s, { flag: 'wx' }),
  remove: (p) => unlinkSync(p),
  sync: (p) => { const fd = openSync(p, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } },
  mkdir: (p) => { mkdirSync(p, { recursive: true }); },
};

/**
 * Whether a process with `pid` runs on this host: true when it does (EPERM: as someone else), false only when none does
 * (ESRCH), null when the host cannot say (an out-of-range pid, any other error). `kill` is `process.kill` unless a test
 * passes another (#8070).
 */
export const pidRuns = (pid, kill = (p, sig) => process.kill(p, sig)) => {
  try { kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM' ? true : e?.code === 'ESRCH' ? false : null; }
};

/** A task id or handle as the journal must hold it: it goes to `amalit` as an argument (#7750 F7). */
const isArgName = (x) => typeof x === 'string' && SAFE_NAME.test(x);

/** The journal of unfinished rejects: entries by task id. Written to a temporary file and renamed, so never half a file. */
export function openJournal(fs, path) {
  let entries = {};
  if (fs.exists(path)) {
    try { entries = JSON.parse(fs.read(path)).entries; } catch { entries = null; }
    const ok = entries && typeof entries === 'object' && !Array.isArray(entries)
      && Object.entries(entries).every(([id, e]) => isArgName(id) && e && isArgName(e.handle) && Number.isSafeInteger(e.n) && typeof e.body === 'string' && typeof e.started === 'boolean' && 'handBackBefore' in e);
    if (!ok) throw new Stop(5, `refusing: ${path} is damaged, so it is not known which rejects are unfinished. Read it, settle its tasks by hand and remove it`);
  }
  // On disk before the remote write it records (#7750 F7): the temporary file is flushed before the rename, and the
  // directory after it, so a crash cannot leave an empty file or the old one. A failed write leaves no temporary file.
  const save = () => {
    const tmp = `${path}.${process.pid}.tmp`;
    try { fs.write(tmp, JSON.stringify({ entries }, null, 1)); fs.sync(tmp); fs.rename(tmp, path); } catch (e) {
      try { if (fs.exists(tmp)) fs.remove(tmp); } catch { /* the refusal below names the write that failed */ }
      throw new Stop(5, `refusing: ${path} cannot be written (${reason(e)})`);
    }
    // Linux and macOS only, as the train is: a directory cannot be opened for a flush on Windows.
    try { fs.sync(dirname(path)); } catch (e) {
      throw new Stop(5, `refusing: ${path} was replaced, but ${dirname(path)} could not be flushed (${reason(e)}), so a crash could still lose it`);
    }
  };
  return {
    list: () => Object.entries(entries).map(([id, e]) => ({ id, ...e })),
    has: (id) => id in entries,
    put: (id, entry) => { entries[id] = entry; save(); },
    drop: (id) => { delete entries[id]; save(); },
  };
}

/**
 * Run `fn` holding the lock file; a second run is refused, never waited for. A lock left by a killed run is NOT taken
 * over (#7750 F7): two runs that both found it stale could each remove it, and the second would remove the first's
 * fresh lock and run beside it. So the refusal stays, and says whether the recorded process still runs on this host.
 */
function withLock(fs, path, log, fn, runs = pidRuns) {
  try { fs.create(path, `${process.pid}\n`); } catch (e) {
    if (e?.code !== 'EEXIST') throw new Stop(5, `refusing: the lock ${path} cannot be made (${reason(e)})`);
    let pid = 'unknown'; try { pid = fs.read(path).trim(); } catch { /* it may have just gone */ }
    const n = /^\d+$/.test(pid) ? Number(pid) : NaN;
    const alive = Number.isSafeInteger(n) && n > 0 ? runs(n) : null;
    const now = alive === true ? `a process ${n} runs on this host; if it is not this script, remove the file and run again`
      : alive === false ? `no process ${n} runs on this host, so a killed run left it: remove the file and run again`
        : 'If no such process runs, remove the file and run again';
    throw new Stop(3, `refusing: another run holds ${path} (pid ${pid}). ${now}`);
  }
  try { return fn(); } finally { try { fs.remove(path); } catch (e) { log(`WARNING: the lock ${path} could not be removed (${reason(e)}); remove it by hand`); } }
}

/**
 * Settle the rejects earlier runs left unfinished, then check each of the operator's PENDING merge tasks and, with
 * `apply`, reject those whose PR reads `ready: false`. Returns `{ checked, rejected, wouldReject }` for the PENDING
 * tasks: `rejected` counts tasks actually handed back (apply), `wouldReject` the ones a dry run found not READY (#6498).
 * One task's failure does not stop the others; with `apply`, a reject left unfinished then throws, naming each (#7672).
 */
export function rejectInvalidTasks(run, opts) {
  const { operator, apply = false, home = trainHome(process.env), fs = realFs, log = console.log } = opts;
  const path = `${home}/state/reject-${operator.toLowerCase()}.json`;
  const go = () => rejectWith(run, { ...opts, apply, home, fs, log, journal: openJournal(fs, path) });
  if (!apply) return go();
  // The state directory is made when it is missing (#7750 F7): before, the lock could not be made and the run exited 5.
  try { fs.mkdir(`${home}/state`); } catch (e) { throw new Stop(5, `refusing: ${home}/state cannot be made (${reason(e)})`); }
  return withLock(fs, `${path}.lock`, log, go, opts.pidRuns);
}

function rejectWith(run, { operator, apply, repo = DEFAULT_REPO, home, fs, log, journal }) {
  const tryRun = (cmd, args) => { try { return run(cmd, args); } catch { return null; } };
  const tryJson = (cmd, args, fits) => { try { return json(run(cmd, args), fits); } catch { return null; } };
  const isPr = (x) => typeof x?.state === 'string';
  const unfinished = [];
  const keep = (e, why) => { unfinished.push(`#${e.n} ${e.handle}: ${why}; kept for the next run`); log(`KEPT    #${e.n} ${e.handle}: ${why}`); };
  /** Not done and not kept: the task is the operator's, or PENDING and judged afresh by the next run. */
  const giveUp = (e, why) => { unfinished.push(`#${e.n} ${e.handle}: ${why}`); log(`NOT DONE #${e.n} ${e.handle}: ${why}`); if (apply) journal.drop(e.id); };
  const taskNow = (e) => tryJson('amalit', ['team', 'task', 'get', e.id, '--json'], isTask); // by id: a handed-back task is no longer in `task mine`

  const record = ({ id, handle, n, handBackBefore, started, body }) => journal.put(id, { handle, n, handBackBefore, started, body });
  /**
   * How this script's hand-back text starts: a hand-back that reads otherwise was made by someone else. `judge` builds
   * every hand-back text from it, so the two cannot drift.
   */
  const handBackStart = (n) => `#${n} not READY at `;
  /**
   * The signature line of every PR comment this script posts (a later run's note may follow it). Matched without case:
   * the journal is named by the lower-cased operator, so runs as Maren and maren share it (#8062 BLIND P2).
   */
  const signature = `— ${operator}, merge-train-operator`;
  const signs = (body) => body.split('\n').some((l) => l.trim().toLowerCase() === signature.toLowerCase());
  /** What the PR and its build task say now: `{ reject, body, text }`, or `{ leave, ready?, closed? }`. */
  const judge = (n, handle) => {
    const p = tryJson('gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{state,head:.head.sha}'], isPr);
    if (!p || p.state !== 'open') return { leave: 'PR not open or unreadable', closed: p?.state === 'closed' };
    // Under every name the repository has had (hadron-internal#147, #4534: refs recorded before a rename keep the old
    // name). A task listed under two names is one task (dedupeTasksById).
    const rows = dedupeTasksById(pullRequestUrls(repo, n).flatMap((url) => {
      const all = tryJson('amalit', ['team', 'task', 'list', '--ref', url, '--ref-kind', 'pull-request', '--json'], isTaskList);
      return Array.isArray(all) ? all : all?.tasks ?? all?.items ?? [];
    }));
    const build = rows.map((x) => x.handle).filter((h) => h && isAncestor(h, handle)).sort((a, b) => a.length - b.length)[0];
    if (!build) return { leave: 'no build task found' };
    const r = tryJson('amalit', ['team', 'pr', 'readiness', build, '--head', p.head, '--json'], isReadiness);
    if (!r || r.ready !== false) return { leave: `readiness ${r ? r.ready : 'unreadable'}`, ready: r?.ready === true };
    const seats = (r.slots ?? []).map((s) => `${s.slot}=${s.verdict ?? s.state}@${(s.head ?? 'none').slice(0, 8)}${s.counts ? '' : ' (does not count)'}`).join(', ') || 'none';
    return {
      reject: `build ${build} head ${p.head.slice(0, 8)}: readiness false; seats: ${seats}`,
      // A comment that starts `Merge task <handle> rejected` and ends with the signature is what a later run looks for
      // before it comments again (prTold).
      body: `Merge task ${handle} rejected: \`pr readiness\` ${build} does not read READY at head ${p.head}. Seats: ${seats}. A PR with readiness false does not go on a train. Restore a READY reading at the head and a ready call; the work comes back as a new completion task.\n\n${signature}`,
      text: `${handBackStart(n)}${p.head.slice(0, 8)} (readiness ${build} false; seats: ${seats}).`.slice(0, 1900),
    };
  };
  // The hand-back comes before the PR comment (#6498): a failed one leaves no announcement of a reject that did not happen.
  const handBack = (e, text) => {
    try { run('amalit', ['team', 'task', 'hand-back', e.handle, '--code', 'refused', '--text', text]); return true; } catch (x) { keep(e, `started, the hand-back failed (${reason(x)})`); return false; }
  };
  const tell = (e) => {
    let url;
    try { url = run('gh', ['pr', 'comment', String(e.n), '-R', repo, '--body', e.body]).trim().split('\n').pop(); } catch (x) {
      keep(e, `handed back, the PR is not told (${reason(x)})`);
      log(`  NOT POSTED on #${e.n}; the next run posts it:\n${e.body}`);
      return;
    }
    log(`  rejected #${e.n}: ${url}`);
    try { journal.drop(e.id); } catch (x) { keep(e, `the PR is told, its entry could not be removed (${reason(x)})`); }
  };

  /** The PRs of the train now running, or null when train.json cannot be read. */
  const activeTrainPrs = () => {
    const path = `${home}/state/train.json`;
    if (!fs.exists(path)) return [];
    try { const t = JSON.parse(fs.read(path)); return t.status === 'done' ? [] : t.prs.map(Number); } catch { return null; }
  };
  /** Why the active train forbids touching this PR's task now, or null. */
  const trainHolds = (n) => {
    const onTrain = activeTrainPrs();
    if (!onTrain) return 'train.json is unreadable, so it is not known whether the PR is on the active train';
    return onTrain.includes(n) ? 'the PR is on the active train' : null;
  };
  /**
   * `task start` threw: did it apply? Read at once, before the operator can have started the task on purpose. True when the
   * start was this script's (its answer was lost); a task that cannot be read now is never handed back later.
   */
  const startApplied = (e, x) => {
    if (/TASK_INVALID_TRANSITION/.test(`${x?.message ?? ''}${x?.stderr ?? ''}`)) { giveUp(e, 'the start was refused, the task was already started: left to you'); return false; }
    const t = taskNow(e);
    if (t?.status === 'STARTED') return true;
    if (t) giveUp(e, `the start failed (${reason(x)}); the next run judges the task afresh`);
    else keep(e, `the start failed (${reason(x)}) and the task is unreadable`);
    return false;
  };
  const forgetter = (e) => (why) => { log(`${apply ? 'FORGET ' : 'would forget'} #${e.n} ${e.handle}: ${why}`); if (apply) journal.drop(e.id); };
  /** The GitHub login `gh` runs as, read once: the author of every comment this script posts; null when unreadable. */
  let ownLogin;
  const me = () => {
    if (ownLogin === undefined) { const out = tryRun('gh', ['api', 'user', '--jq', '.login']); ownLogin = out?.trim() || null; }
    return ownLogin;
  };
  /**
   * True when one of the PR's comments IS this reject's (#7750 F8): it starts with the marker, has this script's
   * signature as a line of its own, in any case, and was posted by the login this run's `gh` posts as (#8070). A
   * comment that quotes the marker (a reply, a review), or carries both from another account, does not count; null when
   * the comments or the login are unreadable.
   */
  const prTold = (e) => {
    const login = me();
    if (login === null) return null;
    const out = tryRun('gh', ['api', `repos/${repo}/issues/${e.n}/comments`, '--paginate', '--jq', '.[] | {login: .user.login, body} | @json']);
    if (out === null) return null;
    const rows = [];
    for (const line of out.split('\n').filter((l) => l.trim())) { try { rows.push(JSON.parse(line)); } catch { return null; } }
    return rows.some((c) => c?.login === login && typeof c.body === 'string' && c.body.startsWith(`Merge task ${e.handle} rejected`) && signs(c.body));
  };
  /** Settle an entry whose task was handed back since the entry was written: tell the PR if this script's hand-back has not. */
  const settleHandedBack = (e, t) => {
    const forget = forgetter(e);
    if (!String(t.handBack?.text ?? '').startsWith(handBackStart(e.n))) { forget('handed back, not by this script'); return; }
    const pr = tryJson('gh', ['api', `repos/${repo}/pulls/${e.n}`, '--jq', '{state,head:.head.sha}'], isPr);
    if (!pr) { keep(e, 'handed back; the PR is unreadable'); return; }
    if (pr.state !== 'open') { forget(`handed back; the PR is ${pr.state}`); return; }
    const told = prTold(e);
    if (told === null) { keep(e, 'handed back; the PR\'s comments are unreadable, so it is not known whether it was told'); return; }
    if (told) { forget('handed back and the PR already told'); return; }
    log(`${apply ? 'TELL   ' : 'would tell'} #${e.n} ${e.handle}: handed back by an earlier run, the PR not told`);
    // The body names the head the reject judged; a later run says so when the PR has moved on since (#7750 F8).
    const late = typeof pr.head === 'string' && !e.body.includes(`at head ${pr.head}`)
      ? `${e.body}\n\nPosted by a later run: the reject above was judged at the head it names; the PR head is now ${pr.head}.`
      : e.body;
    if (apply) tell({ ...e, body: late });
  };
  /** Settle an entry whose task was not handed back: hand back a start this script made, while readiness still reads false. */
  const settleStarted = (e, t) => {
    const forget = forgetter(e);
    if (t.status !== 'PENDING' && t.status !== 'STARTED') { forget(`the task is ${t.status}`); return; }
    if ((t.assignee?.name ?? '').toLowerCase() !== operator.toLowerCase()) { forget('the task is no longer yours'); return; }
    if (t.status === 'PENDING') { forget('the start never applied; judged afresh'); return; }
    if (!e.started) { giveUp(e, 'STARTED, and it is not known who started it: left to you'); return; }
    const v = judge(e.n, e.handle);
    if (!v.reject) {
      if (v.ready || v.closed) forget(`${v.ready ? 'readiness true now' : 'the PR is closed'}: the task stays STARTED, yours`);
      else keep(e, `started, not handed back: ${v.leave}`);
      return;
    }
    log(`${apply ? 'HAND BACK' : 'would hand back'} #${e.n} ${e.handle} (started by an earlier run) ${v.reject}`);
    if (!apply) return;
    const now = { ...e, body: v.body };
    record(now);
    if (handBack(now, v.text)) tell(now);
  };
  const settle = (e) => {
    const held = trainHolds(e.n);
    if (held) { keep(e, held); return; }
    const t = taskNow(e);
    if (!t) { keep(e, 'the task is unreadable'); return; }
    // Compared with its own earlier value, never with this host's clock.
    if ((t.handBack?.handedBackAt ?? null) !== e.handBackBefore) settleHandedBack(e, t);
    else settleStarted(e, t);
  };

  const mine = json(run('amalit', ['team', 'task', 'mine', '--json']), isTaskList); // a failed read here stops the run before any write
  for (const e of journal.list()) settle(e);

  const tasks = (Array.isArray(mine) ? mine : mine.tasks ?? mine.items ?? [])
    .filter((t) => t.status === 'PENDING' && mergeTaskTitle(repo).test(t.title));
  let rejected = 0; let wouldReject = 0;
  if (!tasks.length) log('no unstarted merge tasks');
  for (const t of tasks) {
    const n = Number(/#(\d+)/.exec(t.title)[1]);
    const id = t.id ?? t.handle;
    if (apply && journal.has(id)) continue; // kept above, and said so
    const held = trainHolds(n);
    if (held) { log(`leave   #${n} ${t.handle}: ${held}`); continue; }
    const v = judge(n, t.handle);
    if (!v.reject) { log(`leave   #${n} ${t.handle}: ${v.leave}`); continue; }
    log(`${apply ? 'REJECT' : 'would reject'} #${n} ${t.handle} ${v.reject}`);
    if (!apply) { wouldReject += 1; continue; }
    const e = { id, handle: t.handle, n, handBackBefore: t.handBack?.handedBackAt ?? null, started: false, body: v.body };
    record(e); // before the first remote write
    try { run('amalit', ['team', 'task', 'start', t.handle]); } catch (x) { if (!startApplied(e, x)) continue; }
    // From here a later run may hand it back. If this cannot be written, that run leaves the task to the operator instead.
    try { record({ ...e, started: true }); } catch (x) { log(`WARNING: ${reason(x)}`); }
    if (!handBack(e, v.text)) continue;
    rejected += 1;
    tell(e);
  }
  if (tasks.length) log(`${tasks.length} unstarted checked, ${apply ? rejected : wouldReject} ${apply ? 'rejected' : 'would be rejected'}`);
  if (apply && unfinished.length) throw new Stop(6, `${unfinished.length} reject(s) unfinished: ${unfinished.join('; ')}`);
  return { checked: tasks.length, rejected, wouldReject };
}

/** The command line: 2 on a usage error, 0 after a run, else the Stop's code (see the header). */
export function main(argv, { run = execRunner, fs = realFs, log = console.log, err = console.error, env = process.env } = {}) {
  const opts = parseArgs(argv);
  if (!opts) { err(USAGE); return 2; }
  try { rejectInvalidTasks(run, { ...opts, home: trainHome(env), fs, log }); } catch (e) {
    if (!(e instanceof Stop)) throw e;
    err(e.message); return e.exitCode;
  }
  return 0;
}

/** True when this file is the one node was started with, compared by real path: a symlinked or relative start
 * (an install in ~/.local/bin) is still the entry, where a URL comparison exited 0 having done nothing (#4348). */
const isEntry = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? ''); } catch { return false; } };

if (isEntry()) {
  process.exitCode = main(process.argv.slice(2));
}
