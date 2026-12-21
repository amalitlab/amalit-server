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
// start). A PR comment gives the reason.
//
// hadron-server#6052: authored by Maren (merge-train-operator) on 2026-12-03 at Holger's request and saved in
// tasks:set-up-the-merge-train with no source commit; moved here so it has one. The `gh` and `amalit` calls go through
// an injected runner (`run(cmd, args)` returns stdout and throws on a non-zero exit, as execFileSync does), so
// scripts/merge-train-operator-reject-invalid-tasks6052.test.ts drives it with fake output.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { DEFAULT_REPO, dedupeTasksById, mergeTaskTitle, pullRequestUrls } from './merge-train-repo.mjs';

export { DEFAULT_REPO };
export const USAGE = 'usage: merge-train-operator-reject-invalid-tasks.mjs --operator <worker> [--apply]';

/** The real runner: stdout of the command, or a throw on a non-zero exit. */
export const execRunner = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * The JSON in a command's output: the whole text, else from the first line that STARTS with `[` or `{` (a note line
 * before it may itself contain a bracket, #6498). A literal `null` (an unbound session) or no JSON throws a named error.
 */
export const json = (s) => {
  const text = String(s);
  let v; let found = false;
  try { v = JSON.parse(text); found = true; } catch {
    // each line that starts with `[` or `{`, first to last: a bracketed note line fails to parse and the next is tried
    for (const m of text.matchAll(/^[[{]/gm)) {
      try { v = JSON.parse(text.slice(m.index)); found = true; break; } catch { /* try the next line */ }
    }
  }
  if (!found) throw new Error('no JSON in the answer');
  if (v === null) throw new Error('the answer is null (an unbound session answers null: run from your bound worktree)');
  return v;
};

/** `a` is an ancestor of `b` when `b` is under it in the handle tree (AT0.7 of AT0.7.3, never of AT0.73). */
export const isAncestor = (a, b) => b.startsWith(`${a}.`);

/** `{ operator, apply }`, or null when `--operator` is missing. */
export function parseArgs(argv) {
  const i = argv.indexOf('--operator');
  const operator = i >= 0 ? argv[i + 1] : undefined;
  if (!operator || operator.startsWith('--')) return null;
  return { operator, apply: argv.includes('--apply') };
}

/**
 * Check each of the operator's PENDING merge tasks and, with `apply`, reject those whose PR reads `ready: false`.
 * Returns `{ checked, rejected, wouldReject }`: `rejected` counts tasks actually rejected (apply), `wouldReject` the ones
 * a dry run found not READY (#6498).
 */
export function rejectInvalidTasks(run, { operator, apply = false, repo = DEFAULT_REPO, log = console.log }) {
  const tryRun = (cmd, args) => { try { return run(cmd, args); } catch { return null; } };

  const mine = json(run('amalit', ['team', 'task', 'mine', '--json']));
  const tasks = (Array.isArray(mine) ? mine : mine.tasks ?? mine.items ?? [])
    .filter((t) => t.status === 'PENDING' && mergeTaskTitle(repo).test(t.title));
  if (!tasks.length) { log('no unstarted merge tasks'); return { checked: 0, rejected: 0, wouldReject: 0 }; }

  let rejected = 0; let wouldReject = 0;
  for (const t of tasks) {
    const n = Number(/#(\d+)/.exec(t.title)[1]);
    const pr = tryRun('gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{state,head:.head.sha}']);
    const p = pr && json(pr);
    if (!p || p.state !== 'open') { log(`leave   #${n} ${t.handle}: PR not open or unreadable`); continue; }
    // Under every name the repository has had (hadron-internal#147, #4534: refs recorded before a rename keep the old
    // name). A task listed under two names is one task (dedupeTasksById).
    const rows = dedupeTasksById(pullRequestUrls(repo, n).flatMap((url) => {
      const list = tryRun('amalit', ['team', 'task', 'list', '--ref', url, '--ref-kind', 'pull-request', '--json']);
      const all = list ? json(list) : null;
      return Array.isArray(all) ? all : all?.tasks ?? all?.items ?? [];
    }));
    const build = rows.map((x) => x.handle).filter((h) => h && isAncestor(h, t.handle)).sort((a, b) => a.length - b.length)[0];
    if (!build) { log(`leave   #${n} ${t.handle}: no build task found`); continue; }
    const rd = tryRun('amalit', ['team', 'pr', 'readiness', build, '--head', p.head, '--json']);
    const r = rd ? json(rd) : null;
    if (!r || r.ready !== false) { log(`leave   #${n} ${t.handle}: readiness ${r ? r.ready : 'unreadable'}`); continue; }
    const seats = (r.slots ?? []).map((s) => `${s.slot}=${s.verdict ?? s.state}@${(s.head ?? 'none').slice(0, 8)}${s.counts ? '' : ' (does not count)'}`).join(', ') || 'none';
    log(`${apply ? 'REJECT' : 'would reject'} #${n} ${t.handle} build ${build} head ${p.head.slice(0, 8)}: readiness false; seats: ${seats}`);
    if (!apply) { wouldReject += 1; continue; }
    const body = `Merge task ${t.handle} rejected: \`pr readiness\` ${build} does not read READY at head ${p.head}. Seats: ${seats}. A PR with readiness false does not go on a train. Restore a READY reading at the head and a ready call; the work comes back as a new completion task.\n\n— ${operator}, merge-train-operator`;
    // The hand-back comes first and the PR comment after it is confirmed (#6498): a failed start or hand-back leaves no
    // announcement of a rejection that did not happen.
    run('amalit', ['team', 'task', 'start', t.handle]);
    run('amalit', ['team', 'task', 'hand-back', t.handle, '--code', 'refused', '--text', `#${n} not READY at ${p.head.slice(0, 8)} (readiness ${build} false; seats: ${seats}).`.slice(0, 1900)]);
    rejected += 1;
    const c = run('gh', ['pr', 'comment', String(n), '-R', repo, '--body', body]).trim().split('\n').pop();
    log(`  rejected #${n}: ${c}`);
  }
  log(`${tasks.length} unstarted checked, ${apply ? rejected : wouldReject} ${apply ? 'rejected' : 'would be rejected'}`);
  return { checked: tasks.length, rejected, wouldReject };
}

/** The command line: exit 2 on a usage error, 0 after a run. A failed write throws (the process exits non-zero). */
export function main(argv, { run = execRunner, log = console.log, err = console.error } = {}) {
  const opts = parseArgs(argv);
  if (!opts) { err(USAGE); return 2; }
  rejectInvalidTasks(run, { ...opts, log });
  return 0;
}

/** True when this file is the one node was started with, compared by real path: a symlinked or relative start
 * (an install in ~/.local/bin) is still the entry, where a URL comparison exited 0 having done nothing (#4348). */
const isEntry = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? ''); } catch { return false; } };

if (isEntry()) {
  process.exitCode = main(process.argv.slice(2));
}
