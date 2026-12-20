#!/usr/bin/env node
// Close out a pushed merge train (run-a-merge-train steps 9 to 12), the mechanical part. Dry run unless --apply.
// Run from your own bound worktree. Resumable: every step records itself in $TRAIN_HOME/state/closeout-<train>.json
// and is skipped when already done, so a second run after a failure (or a deploy 503) repeats nothing.
//
//   merge-train-operator-close-out-train.mjs --operator Maren --train train-20261203-7 --suite <suite json/log> \
//       --prs 5999,6021,... [--dropped 5932:conflict,...] [--worktree <path>] [--apply]
//
// Does: (1) verifies every PR merged, is an ancestor of origin/main and its closing keywords closed their issues;
// (2) one comment per merged PR; (3) one evidence comment per issue the merge task says it closes (seats read from
// `pr readiness` at the merged head, known limits copied from the merge task); (4) finishes each merge task
// `delivered`; (5) creates the QA task; (6) posts the one chat line; (7) removes the train worktree, sets state done.
// Does NOT do (yours, by hand): dropped PRs (comment + `task hand-back --code refused`), closing Refs-only issues
// or a wrongly closed one, reading the QA outcome, and anything the merge task does not state.
// Writes wait for a stable API first (a push deploys; 503s for about a minute) and verify state before any retry.
//
// hadron-server#6052: authored by Maren (merge-train-operator) on 2026-12-03 at Holger's request and saved in
// tasks:set-up-the-merge-train with no source commit; moved here so it has one. The `git`, `gh` and `hadron` calls go
// through an injected runner (`run(cmd, args)` returns stdout and throws on a non-zero exit, as execFileSync does), and
// the file system and the sleep are injected too, so scripts/merge-train-operator-close-out-train6052.test.ts drives it
// with fake output.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { DEFAULT_REPO, pullRequestUrls } from './merge-train-repo.mjs';

export { DEFAULT_REPO };
export const RUNTASK = 'hrn:node:hadronmemory.com:merge-train-operator-system:tasks:run-a-merge-train';
export const USAGE = 'usage: merge-train-operator-close-out-train.mjs --operator <worker> --train <id> --suite <file> --prs <n,n,...> [--dropped n:reason,...] [--worktree <path>] [--apply]';

/** The real runner: stdout of the command, or a throw on a non-zero exit. */
export const execRunner = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
export const realFs = { exists: existsSync, read: (p) => readFileSync(p, 'utf8'), write: (p, s) => writeFileSync(p, s) };
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Where the state files live: $TRAIN_HOME, default /var/tmp/mt. */
export const trainHome = (env) => env.TRAIN_HOME ?? '/var/tmp/mt';

/** The JSON in a command's output or a suite log, skipping anything printed before it. */
const json = (s) => JSON.parse(s.slice(s.search(/[[{]/)));
const rowsOf = (x) => (Array.isArray(x) ? x : x?.tasks ?? x?.items ?? []);

/** The parsed flags, or null when a required one is missing. */
export function parseArgs(argv) {
  const arg = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const operator = arg('--operator'); const train = arg('--train'); const suitePath = arg('--suite');
  const prs = (arg('--prs') ?? '').split(',').filter(Boolean).map(Number);
  const dropped = (arg('--dropped') ?? '').split(',').filter(Boolean).map((x) => x.split(':'));
  const worktree = arg('--worktree'); const apply = argv.includes('--apply');
  if (!operator || !train || !suitePath || !prs.length) return null;
  return { operator, train, suitePath, prs, dropped, worktree, apply };
}

/**
 * Close out one train. Returns the exit code: 0 done (or dry run), 3 suite not PASS, 4 a PR not verifiably merged or
 * without a merge task of this operator. Both refusals come before any write. Throws when the API never reads stable
 * (before any write) or when a write fails (that step is not recorded, so the next run retries it).
 */
export function closeOutTrain(run, {
  operator, train, suitePath, prs, dropped = [], worktree, apply = false,
  repo = DEFAULT_REPO, home = trainHome(process.env), fs = realFs, sleep = sleepSync, log = console.log, err = console.error,
}) {
  const tryRun = (cmd, args) => { try { return run(cmd, args); } catch { return null; } };
  const sig = `— ${operator}, merge-train-operator`;

  // ---- facts ----
  const suite = json(fs.read(suitePath));
  const head = suite.batchHead; const base = suite.baseMain; const short = head.slice(0, 10);
  const minutes = Math.round(suite.wallSeconds / 60); const flaky = (suite.flaky ?? []).length;
  if (suite.suite !== 'PASS') { err(`suite is ${suite.suite}, not PASS: nothing to close out`); return 3; }

  const statePath = `${home}/state/closeout-${train}.json`;
  const state = fs.exists(statePath) ? JSON.parse(fs.read(statePath)) : { done: {} };
  const done = (k) => state.done[k] === true;
  const mark = (k) => { state.done[k] = true; if (apply) fs.write(statePath, JSON.stringify(state, null, 1)); };
  // already(): true when the world already holds the result (read-only), so a dry run shows what apply would really do.
  const act = (k, what, fn, already) => {
    if (done(k)) { log(`skip    ${k}`); return; }
    if (already?.()) { log(`skip    ${k} (already there)`); if (apply) mark(k); return; }
    log(`${apply ? 'DO     ' : 'would  '} ${k}: ${what}`);
    if (apply) { fn(); mark(k); }
  };

  // ---- read-only: main, merge commits, merge tasks ----
  tryRun('git', ['fetch', '-q', 'origin', 'main']);
  const mergeSha = (n) => (tryRun('git', ['log', 'origin/main', '--merges', '--format=%H', '--grep', `pull request #${n} `, '-1']) ?? '').trim();
  json(run('hadron', ['team', 'task', 'mine', '--json'])); // a failed read here stops the run before anything else
  // A PR's tasks under every name its owner has had (hadron-internal#147: refs recorded before the rename name hadron-memory).
  // A task listed under two names of the owner is one task: rows are deduped by task id (as merge-train.mjs does).
  const tasksByPr = (n) => [...new Map(pullRequestUrls(repo, n).flatMap((url) => {
    const lst = tryRun('hadron', ['team', 'task', 'list', '--ref', url, '--ref-kind', 'pull-request', '--json']);
    return rowsOf(lst ? json(lst) : []);
  }).map((t) => [t.id ?? t.handle, t])).values()];
  const info = [];
  for (const n of prs) {
    const ms = mergeSha(n);
    const merged = tryRun('gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{m:.merged,head:.head.sha}']);
    const p = merged ? json(merged) : { m: false };
    const anc = p.head && tryRun('git', ['merge-base', '--is-ancestor', p.head, 'origin/main']) !== null;
    // Found by PR reference, so a task already finished by an earlier (partial) run is found too.
    const cand = tasksByPr(n);
    const task = cand.filter((t) => new RegExp(`^(?:Merge|Land) hadron-server#${n}\\b`).test(t.title) && (t.assignee?.name ?? '').toLowerCase() === operator.toLowerCase()).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)))[0];
    const full = task ? json(run('hadron', ['team', 'task', 'get', task.handle, '--json'])) : null;
    const desc = full?.description ?? '';
    // Only issue numbers that FOLLOW the word Closes directly ("Closes #5114", "Closes: #1, #2"); "Closes no issue; Refs #5" is none.
    const closes = [...desc.matchAll(/\bCloses:?\s+((?:#\d+(?:\s*(?:,|;|and)\s*)?)+)/gi)].flatMap((m) => [...m[1].matchAll(/#(\d+)/g)].map((x) => Number(x[1])));
    const limits = (/Known limits:\s*([^\n]*)/i.exec(desc)?.[1] ?? 'none stated in the merge task').slice(0, 600);
    info.push({ n, ms, merged: p.m === true, anc, head: p.head, task: full, handle: task?.handle, closes: [...new Set(closes)], limits });
    const bad = !ms || !p.m || !anc || !task;
    log(`#${n}: merged=${p.m} ancestor=${anc ? 'y' : 'n'} merge=${ms.slice(0, 10) || 'none'} task=${task?.handle ?? 'NONE'} closes=[${[...new Set(closes)].join(',')}]${bad ? '   <-- PROBLEM' : ''}`);
  }
  const problems = info.filter((i) => !i.ms || !i.merged || !i.anc || !i.task);
  if (problems.length) { err(`stopping: ${problems.map((p) => '#' + p.n).join(' ')} not verifiably merged or has no merge task of yours`); return 4; }
  for (const i of info) for (const c of i.closes) {
    const st = tryRun('gh', ['issue', 'view', String(c), '-R', repo, '--json', 'state', '-q', '.state'])?.trim();
    if (st !== 'CLOSED') log(`WARNING #${c} (closed by #${i.n}) reads ${st ?? 'unreadable'}, not CLOSED: close it by hand with evidence`);
  }

  // ---- stable API before any write: four good reads in a row, ten seconds apart, for at most ten minutes ----
  const stable = () => { for (let ok = 0, i = 0; i < 60; i++) { if (tryRun('hadron', ['team', 'task', 'get', info[0].handle, '--json']) !== null) ok += 1; else ok = 0; if (ok >= 4) return; sleep(10000); } throw new Error('API not stable after 10 minutes'); };
  if (apply) stable();

  // ---- seats at the merged head, from the build task (the one whose handle is an ancestor of the merge task) ----
  const seatsOf = (i) => {
    const build = tasksByPr(i.n).map((x) => x.handle).filter((h) => h && i.handle.startsWith(`${h}.`)).sort((a, b) => a.length - b.length)[0];
    const rd = build ? tryRun('hadron', ['team', 'pr', 'readiness', build, '--head', i.head, '--json']) : null;
    const r = rd ? json(rd) : null;
    return (r?.slots ?? []).map((s) => `${s.slot} ${s.verdict ?? s.state}`).join(', ') || 'not readable from readiness; see the merge task';
  };

  // ---- (2) PR comments, (3) issue evidence, (4) finish tasks ----
  const prBody = (i) => `Landed on main in ${train}: batch head ${head} (base ${base.slice(0, 10)}), PRs ${prs.map((x) => '#' + x).join(' ')}; ${dropped.length ? 'dropped ' + dropped.map((d) => `#${d[0]} (${d[1]})`).join(', ') : 'none dropped'}. Full suite PASS on the batch head (0 failures${flaky ? `, ${flaky} flaky tests passed on rerun` : ''}), ${minutes} min. Merge ${i.ms.slice(0, 10)}. Pushed under the register row 'Merge-train operators (standing, by role)' in hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:authorizations.\n\n${sig}`;
  for (const i of info) {
    const bodies = (n) => tryRun('gh', ['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--jq', '.[].body']) ?? '';
    act(`pr-comment-${i.n}`, `comment on #${i.n}`, () => run('gh', ['pr', 'comment', String(i.n), '-R', repo, '--body', prBody(i)]),
      () => bodies(i.n).includes(`batch head ${head}`));
    for (const c of i.closes) {
      act(`evidence-${c}`, `evidence comment on issue #${c} (closed by #${i.n})`,
        () => run('gh', ['issue', 'comment', String(c), '-R', repo, '--body', `Closed by hadron-server#${i.n}, landed on main in merge ${i.ms.slice(0, 10)} (${train}, batch head ${short}, full suite PASS). Seats at the landed head: ${seatsOf(i)}. Known limits: ${i.limits}\n\n${sig}`]),
        () => bodies(c).includes(`merge ${i.ms.slice(0, 10)}`));
    }
    act(`finish-${i.n}`, `finish ${i.handle} delivered`, () => {
      const cur = json(run('hadron', ['team', 'task', 'get', i.handle, '--json']));
      if (cur.status === 'FINISHED') return; // re-read at the moment of acting (a retry after a 503 may find it applied)
      if (cur.status === 'PENDING') run('hadron', ['team', 'task', 'start', cur.id]);
      run('hadron', ['team', 'task', 'finish', cur.id, '--outcome', 'delivered', '--summary', `hadron-server#${i.n} landed on main, merge ${i.ms.slice(0, 10)} (${train})`, '--evidence', `https://github.com/${repo}/commit/${i.ms}`, '--worked-from', RUNTASK]);
    }, () => i.task.status === 'FINISHED');
  }

  // ---- (5) QA task, (6) chat line, (7) cleanup ----
  const qaTitle = `Check main at ${short} after merge train ${train}`;
  const qaExists = () => { const all = tryRun('hadron', ['team', 'task', 'list', '--creator', `worker:${operator}`, '--roots-only', '--limit', '200', '--json']); const rows = all ? json(all) : []; return rowsOf(rows).some((t) => t.title === qaTitle && t.status !== 'CANCELLED'); };
  act('qa-task', 'create the QA task', () => {
    run('hadron', ['team', 'task', 'create', qaTitle, '--require-role', 'qa-engineer', '--description', `Pushed head ${head} (base ${base.slice(0, 10)}). PRs: ${prs.map((x) => 'hadron-server#' + x).join(' ')}; ${dropped.length ? 'dropped ' + dropped.map((d) => `#${d[0]} (${d[1]})`).join(', ') : 'nothing dropped'}. Procedure: hrn:node:hadronmemory.com:merge-train-operator-system:tasks:check-main-after-a-train. Pushed under the register row 'Merge-train operators (standing, by role)' in hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:authorizations. Suite PASS, ${suite.wallSeconds | 0} s${flaky ? `, ${flaky} flaky passed on rerun` : ''}. Part 3 (production smoke) stays partial until Hugo names the grant placeholders.`]);
  }, qaExists);
  act('chat-line', 'post the train chat line', () => {
    run('hadron', ['team', 'chat', 'post', `${train}: ${prs.map((x) => '#' + x).join(' ')} pushed at ${short}, suite green, ${minutes} min${dropped.length ? '; dropped ' + dropped.map((d) => `#${d[0]} (${d[1]})`).join(' ') : '; none dropped'}.`]);
  });
  if (worktree) act('worktree', `remove ${worktree}`, () => { tryRun('git', ['worktree', 'remove', '--force', worktree]); tryRun('git', ['worktree', 'prune']); });
  act('state', 'set train.json status done', () => {
    const p = `${home}/state/train.json`; const t = fs.exists(p) ? JSON.parse(fs.read(p)) : {};
    t.status = 'done'; fs.write(p, JSON.stringify(t, null, 1));
  });
  log(apply ? 'close-out done; still by hand: dropped PRs, Refs-only issues, the QA outcome.' : 'dry run: nothing written. Add --apply.');
  return 0;
}

/** The command line: exit 2 on a usage error, otherwise closeOutTrain's code. */
export function main(argv, { run = execRunner, fs = realFs, sleep = sleepSync, log = console.log, err = console.error, env = process.env } = {}) {
  const opts = parseArgs(argv);
  if (!opts) { err(USAGE); return 2; }
  return closeOutTrain(run, { ...opts, home: trainHome(env), fs, sleep, log, err });
}

/** True when this file is the one node was started with, compared by real path: a symlinked or relative start
 * (an install in ~/.local/bin) is still the entry, where a URL comparison exited 0 having done nothing (#4348). */
const isEntry = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? ''); } catch { return false; } };

if (isEntry()) {
  process.exitCode = main(process.argv.slice(2));
}
