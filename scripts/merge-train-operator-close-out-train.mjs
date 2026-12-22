#!/usr/bin/env node
// Close out a pushed merge train (run-a-merge-train steps 9 to 12), the mechanical part. Dry run unless --apply.
// Run from your own bound worktree. Resumable: every step records itself in $TRAIN_HOME/state/closeout-<train>.json
// and is skipped when already done, so a second run after a failure (or a deploy 503) repeats nothing.
//
//   merge-train-operator-close-out-train.mjs --operator Maren --train train-20261203-7 --suite <suite json/log> \
//       --prs 5999,6021,... [--dropped 5932:conflict,...] [--worktree <path>] [--accept evidence-5114,...] [--apply]
//
// Does: (1) verifies every PR merged, is an ancestor of origin/main and its closing keywords closed their issues;
// (2) one comment per merged PR; (3) one evidence comment per issue the merge task says it closes (seats read from
// `pr readiness` at the merged head, known limits copied from the merge task); (4) finishes each merge task
// `delivered`; (5) creates the QA task; (6) posts the one chat line; (7) removes the train worktree, sets state done.
// Refuses (exit 5, before any write) unless $TRAIN_HOME/state/train.json is this train (same id, lists the PRs, its
// worktree is the one named), origin/main refreshes, and the suite's batch head is on it. The worktree is removed only
// if it is the record's, registered with git, not the one you run from and clean; never forced (#6498). The dry run
// still runs `git fetch origin main`, which refreshes that remote-tracking ref.
// Exit 6 means items are left UNRESOLVED: an issue that is not CLOSED, or a merge task FINISHED with another outcome.
// Settle each by hand and run again. One that reads so and stays so on purpose is named in --accept (evidence-<issue>, finish-<pr>):
// the script claims nothing about it, records the acceptance in its state file and goes on (#7672).
// Does NOT do (yours, by hand): dropped PRs (comment + `task hand-back --code refused`), closing Refs-only issues
// or a wrongly closed one, reading the QA outcome, and anything the merge task does not state.
// Writes wait for a stable API first (a push deploys; 503s for about a minute) and verify state before any retry.
//
// hadron-server#6052: authored by Maren (merge-train-operator) on 2026-12-03 at Holger's request and saved in
// tasks:set-up-the-merge-train with no source commit; moved here so it has one. The `git`, `gh` and `amalit` calls go
// through an injected runner (`run(cmd, args)` returns stdout and throws on a non-zero exit, as execFileSync does), and
// the file system and the sleep are injected too, so scripts/merge-train-operator-close-out-train6052.test.ts drives it
// with fake output.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_REPO, dedupeTasksById, isReadiness, isTask, isTaskList, jsonIn, mergeTaskTitle, pullRequestUrls, repositoryFullNames, SAFE_NAME, trainHome } from './merge-train-repo.mjs';

export { DEFAULT_REPO, trainHome };
export const RUNTASK = 'hrn:node:hadronmemory.com:merge-train-operator-system:tasks:run-a-merge-train';
export const USAGE = 'usage: merge-train-operator-close-out-train.mjs --operator <worker> --train <id> --suite <file> --prs <n,n,...> [--dropped n:reason,...] [--worktree <path>] [--accept <item,...>] [--apply]';

/** The real runner: stdout of the command, or a throw on a non-zero exit. */
export const execRunner = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
export const realFs = {
  exists: existsSync, read: (p) => readFileSync(p, 'utf8'), write: (p, s) => writeFileSync(p, s),
  realpath: (p) => realpathSync.native(p), // native: the other one collapses `link/..` before it follows the link
  /** True when `p` itself is a symbolic link, followed or not (#7750 F3): a dangling one has no real path. */
  isLink: (p) => { try { return lstatSync(p).isSymbolicLink(); } catch (e) { if (e?.code === 'ENOENT') return false; throw e; } },
};
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The JSON in a command's output (see merge-train-repo.mjs, shared with the reject script). */
export const json = jsonIn;
const rowsOf = (x) => (Array.isArray(x) ? x : x?.tasks ?? x?.items ?? []);

/**
 * The parsed flags, or null when a required one is missing or malformed (#6498): a flag given in place of a value, a
 * PR that is not a positive integer, a train or operator that is not a safe name, a dropped entry not `n:reason`,
 * an accepted item not `evidence-<n>` or `finish-<n>`. A dropped reason may hold colons, never a comma.
 */
export function parseArgs(argv) {
  let bad = false;
  const arg = (f) => {
    const i = argv.indexOf(f);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { bad = true; return undefined; }
    return v;
  };
  const operator = arg('--operator'); const train = arg('--train'); const suitePath = arg('--suite');
  const prs = (arg('--prs') ?? '').split(',').filter(Boolean).map(Number);
  const dropped = (arg('--dropped') ?? '').split(',').filter(Boolean).map((x) => { const [n, ...reason] = x.split(':'); return [n, reason.join(':')]; });
  const accept = (arg('--accept') ?? '').split(',').filter(Boolean);
  const worktree = arg('--worktree'); const apply = argv.includes('--apply');
  if (bad || !operator || !train || !suitePath || !prs.length) return null;
  if (!SAFE_NAME.test(operator) || !SAFE_NAME.test(train)) return null;
  if (prs.some((n) => !Number.isSafeInteger(n) || n < 1)) return null;
  if (dropped.some((d) => !/^\d+$/.test(d[0]) || !d[1])) return null;
  if (accept.some((k) => !/^(?:evidence|finish)-\d+$/.test(k))) return null;
  return { operator, train, suitePath, prs, dropped, worktree, apply, accept };
}

/**
 * Close out one train. Returns the exit code: 0 done (or dry run), 3 suite not PASS, 4 a PR not verifiably merged or
 * without a merge task of this operator, 5 the inputs do not belong to the train record (#6498: the record's train id,
 * repository, base, PR set and worktree, the suite's head on main, a fresh `origin/main`) or the state file is damaged
 * (#7750), 6 done except for items left UNRESOLVED (train.json is then NOT marked done). The refusals come before any
 * write. Throws when the API never reads stable or a file cannot be read (both before any write), or when a write fails
 * (that step is not recorded, so the next run retries it).
 */
export function closeOutTrain(run, {
  operator, train, suitePath, prs, dropped = [], worktree, apply = false, accept = [],
  repo = DEFAULT_REPO, home = trainHome(process.env), fs = realFs, sleep = sleepSync, log = console.log, err = console.error,
  cwd = process.cwd(),
}) {
  const tryRun = (cmd, args) => { try { return run(cmd, args); } catch { return null; } };
  const sig = `— ${operator}, merge-train-operator`;
  const name = repo.split('/')[1];

  // ---- facts ----
  let suite;
  try { suite = json(fs.read(suitePath), (x) => typeof x?.suite === 'string'); } catch (e) {
    if (e?.code) throw e; // the file cannot be read: the system's own error names it
    err(`refusing: the suite file ${suitePath} holds no suite result (no JSON, or null): name the file merge-train.mjs record wrote`); return 5;
  }
  if (suite.suite !== 'PASS') { err(`suite is ${suite.suite}, not PASS: nothing to close out`); return 3; }
  const sha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
  if (!sha(suite.batchHead) || !sha(suite.baseMain) || !Number.isFinite(suite.wallSeconds) || typeof suite.repo !== 'string' || !Array.isArray(suite.prs)) {
    err('the suite file is malformed: batchHead and baseMain must be 40-hex SHAs, wallSeconds a number, repo a string and prs a list (merge-train.mjs record writes all of them)'); return 5;
  }
  if (!repositoryFullNames(repo).some((n) => n.toLowerCase() === suite.repo.toLowerCase())) { err(`refusing: the suite file is for ${suite.repo}, not ${repo}`); return 5; }
  const head = suite.batchHead; const base = suite.baseMain; const short = head.slice(0, 10);
  const minutes = Math.round(suite.wallSeconds / 60); const flaky = (suite.flaky ?? []).length;

  // ---- the train record (#6498 P1 2): the suite file and --prs are claims; $TRAIN_HOME/state/train.json is the record ----
  const trainPath = `${home}/state/train.json`;
  let record;
  try { record = fs.exists(trainPath) ? JSON.parse(fs.read(trainPath)) : null; } catch { record = null; }
  if (!record || typeof record !== 'object') { err(`refusing: ${trainPath} is missing or unreadable, so no train record vouches for ${train}`); return 5; }
  if (record.train !== train) { err(`refusing: ${trainPath} holds train ${record.train ?? 'none'}, not ${train}`); return 5; }
  const recordPrs = Array.isArray(record.prs) ? record.prs.map(Number) : [];
  const unlisted = prs.filter((n) => !recordPrs.includes(n));
  if (unlisted.length) { err(`refusing: ${unlisted.map((n) => '#' + n).join(' ')} not in the train record's PR list`); return 5; }
  const accounted = [...prs, ...dropped.map((d) => Number(d[0]))];
  const left = recordPrs.filter((n) => !accounted.includes(n));
  if (left.length) { err(`refusing: ${left.map((n) => '#' + n).join(' ')} in the train record but neither in --prs nor in --dropped`); return 5; }
  if (typeof record.base !== 'string' || record.base.length < 7 || !suite.baseMain.startsWith(record.base)) { err(`refusing: the suite's base ${suite.baseMain.slice(0, 10)} is not the train record's base (${record.base ?? 'none'})`); return 5; }
  const inSuite = suite.prs.map((x) => Number(x?.number ?? x));
  const notInSuite = prs.filter((n) => !inSuite.includes(n));
  if (notInSuite.length) { err(`refusing: ${notInSuite.map((n) => '#' + n).join(' ')} not in the suite file's PR list`); return 5; }
  if (suite.train !== undefined && suite.train !== train) { err(`refusing: the suite file is for train ${suite.train}, not ${train}`); return 5; }
  // The ONLY worktree this script removes is the record's own, registered with git, not the caller's, and clean.
  // Compared by real path (#7672): a relative path, `..` segments and symlinks all name the directory they lead to. A
  // path that does not exist (a worktree already removed) is resolved as far as its parents go.
  // One that exists but cannot be resolved throws: names are never compared in its place. So does a symbolic link
  // whose target is missing (#7750 F3): it exists, and its own name is not where it leads.
  const realDir = (p) => {
    const abs = isAbsolute(p) ? p : `${cwd}/${p}`; // not resolve(): it would collapse `link/..` by name
    try { return fs.realpath(abs); } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      if (fs.isLink(abs)) throw new Error(`${abs} is a symbolic link whose target is missing`);
      const up = dirname(abs); return up === abs ? abs : join(realDir(up), basename(abs));
    }
  };
  const sameDir = (a, b) => realDir(a) === realDir(b);
  let worktreeDir;
  if (worktree) {
    let isRecords; let runsInside;
    try {
      worktreeDir = realDir(worktree);
      isRecords = Boolean(record.worktree) && sameDir(record.worktree, worktree);
      runsInside = `${realDir(cwd)}/`.startsWith(`${worktreeDir}/`);
    } catch (e) { err(`refusing: --worktree ${worktree} cannot be compared by real path (${e?.message ?? e})`); return 5; }
    if (!isRecords) { err(`refusing: --worktree ${worktree} is not the train record's worktree (${record.worktree ?? 'none'})`); return 5; }
    if (runsInside) { err(`refusing: --worktree ${worktree} is the directory you run from`); return 5; }
  }

  const statePath = `${home}/state/closeout-${train}.json`;
  // A damaged state file is refused by name (#7750 F5): what it held decides which steps are skipped as done and which
  // items are accepted, so it is never guessed at. `accepted` must be a list of item names: a string would answer
  // `includes` by substring.
  let state = { done: {} };
  if (fs.exists(statePath)) {
    try { state = JSON.parse(fs.read(statePath)); } catch (e) {
      if (e?.code) throw e; // the file cannot be read: the system's own error names it
      state = null;
    }
    const isMap = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
    const ok = isMap(state) && isMap(state.done)
      && (state.accepted === undefined || (Array.isArray(state.accepted) && state.accepted.every((k) => typeof k === 'string')));
    if (!ok) { err(`refusing: ${statePath} is damaged (not JSON, or its done is not a map or its accepted not a list of items), so it is not known which steps are done. Read it, then mend or remove it`); return 5; }
  }
  const done = (k) => state.done[k] === true;
  // An unresolved item the operator accepts as it is, now or in an earlier run (#7672). Only asked about an item that IS
  // unresolved, so naming any other item changes nothing.
  const accepted = (k) => {
    const before = state.accepted ?? [];
    if (!before.includes(k)) {
      if (!accept.includes(k)) return false;
      state.accepted = [...before, k];
      if (apply) fs.write(statePath, JSON.stringify(state, null, 1));
    }
    return true;
  };
  const mark = (k) => { state.done[k] = true; if (apply) fs.write(statePath, JSON.stringify(state, null, 1)); };
  // already(): true when the world already holds the result (read-only), so a dry run shows what apply would really do.
  const act = (k, what, fn, already) => {
    if (done(k)) { log(`skip    ${k}`); return; }
    if (already?.()) { log(`skip    ${k} (already there)`); if (apply) mark(k); return; }
    log(`${apply ? 'DO     ' : 'would  '} ${k}: ${what}`);
    if (apply) { fn(); mark(k); }
  };

  // ---- read-only: main, merge commits, merge tasks ----
  try { run('git', ['fetch', '-q', 'origin', 'main']); } catch { err('refusing: git fetch origin main failed, so origin/main may be stale'); return 5; }
  if (tryRun('git', ['merge-base', '--is-ancestor', head, 'origin/main']) === null) { err(`refusing: the suite's batch head ${short} is not on origin/main`); return 5; }
  // Not through tryRun: a listing that cannot be read is not "not registered" (that would skip the clean check and the removal).
  // `w` is a real path already. A listed worktree that cannot be resolved is another one: this one could be.
  const isDir = (p, w) => { try { return realDir(p) === w; } catch { return false; } };
  const registered = (w) => run('git', ['worktree', 'list', '--porcelain']).split('\n').some((l) => l.startsWith('worktree ') && isDir(l.slice(9), w));
  let isRegistered = false;
  if (worktree) { try { isRegistered = registered(worktreeDir); } catch { err('refusing: git worktree list failed, so it is not known whether the worktree exists'); return 5; } }
  if (worktree && isRegistered) {
    const dirty = tryRun('git', ['-C', worktreeDir, 'status', '--porcelain']);
    if (dirty === null) { err(`refusing: cannot read the state of ${worktree}`); return 5; }
    if (dirty.trim()) { err(`refusing: ${worktree} is not clean:\n${dirty.trim()}`); return 5; }
  }
  const mergeSha = (n) => (tryRun('git', ['log', 'origin/main', '--merges', '--format=%H', '--grep', `pull request #${n} `, '-1']) ?? '').trim();
  json(run('amalit', ['team', 'task', 'mine', '--json']), isTaskList); // a failed read here stops the run before anything else
  // A PR's tasks under every name the repository has had (hadron-internal#147, #4534: refs recorded before a rename keep
  // the old name). A task listed under two names is one task (dedupeTasksById).
  const tasksByPr = (n) => dedupeTasksById(pullRequestUrls(repo, n).flatMap((url) => {
    const lst = tryRun('amalit', ['team', 'task', 'list', '--ref', url, '--ref-kind', 'pull-request', '--json']);
    return rowsOf(lst ? json(lst, isTaskList) : []);
  }));
  const info = [];
  const unresolved = [];
  // An item whose step cannot run: counted as unresolved unless the operator has accepted it. One whose state could not
  // be read (`known` null or undefined) cannot be accepted: nobody knows yet what would be accepted, and a rerun reads it.
  const leave = (k, known, why) => {
    const acceptable = known != null;
    if (acceptable && accepted(k)) { log(`ACCEPTED ${k}: ${why}`); return; }
    if (!unresolved.some((u) => u.k === k)) unresolved.push({ k, acceptable }); // two PRs may close one issue
    log(`UNRESOLVED ${k}: ${why}`);
  };
  for (const n of prs) {
    const ms = mergeSha(n);
    const merged = tryRun('gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{m:.merged,head:.head.sha}']);
    const p = merged ? json(merged, (x) => 'm' in x) : { m: false };
    const anc = p.head && tryRun('git', ['merge-base', '--is-ancestor', p.head, 'origin/main']) !== null;
    // Found by PR reference, so a task already finished by an earlier (partial) run is found too.
    const cand = tasksByPr(n);
    const task = cand.filter((t) => mergeTaskTitle(repo, { verbs: 'Merge|Land', number: n }).test(t.title) && (t.assignee?.name ?? '').toLowerCase() === operator.toLowerCase()).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)))[0];
    const full = task ? json(run('amalit', ['team', 'task', 'get', task.handle, '--json']), isTask) : null;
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
    const issueState = tryRun('gh', ['issue', 'view', String(c), '-R', repo, '--json', 'state', '-q', '.state'])?.trim();
    if (issueState !== 'CLOSED') log(`WARNING #${c} (closed by #${i.n}) reads ${issueState ?? 'unreadable'}, not CLOSED: close it by hand with evidence`);
  }

  // ---- stable API before any write: four good reads in a row, ten seconds apart, for at most ten minutes ----
  const stable = () => { for (let ok = 0, i = 0; i < 60; i++) { if (tryRun('amalit', ['team', 'task', 'get', info[0].handle, '--json']) !== null) ok += 1; else ok = 0; if (ok >= 4) return; sleep(10000); } throw new Error('API not stable after 10 minutes'); };
  if (apply) {
    stable();
    fs.write(statePath, JSON.stringify(state, null, 1)); // the checkpoint must be writable before the first remote write
  }

  // ---- seats at the merged head, from the build task (the one whose handle is an ancestor of the merge task) ----
  const seatsOf = (i) => {
    const build = tasksByPr(i.n).map((x) => x.handle).filter((h) => h && i.handle.startsWith(`${h}.`)).sort((a, b) => a.length - b.length)[0];
    const rd = build ? tryRun('amalit', ['team', 'pr', 'readiness', build, '--head', i.head, '--json']) : null;
    const r = rd ? json(rd, isReadiness) : null;
    return (r?.slots ?? []).map((s) => `${s.slot} ${s.verdict ?? s.state}`).join(', ') || 'not readable from readiness; see the merge task';
  };

  // ---- (2) PR comments, (3) issue evidence, (4) finish tasks ----
  const prBody = (i) => `Landed on main in ${train}: batch head ${head} (base ${base.slice(0, 10)}), PRs ${prs.map((x) => '#' + x).join(' ')}; ${dropped.length ? 'dropped ' + dropped.map((d) => `#${d[0]} (${d[1]})`).join(', ') : 'none dropped'}. Full suite PASS on the batch head (0 failures${flaky ? `, ${flaky} flaky tests passed on rerun` : ''}), ${minutes} min. Merge ${i.ms.slice(0, 10)}. Pushed under the register row 'Merge-train operators (standing, by role)' in hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:authorizations.\n\n${sig}`;
  for (const i of info) {
    const bodies = (n) => tryRun('gh', ['api', `repos/${repo}/issues/${n}/comments`, '--paginate', '--jq', '.[].body']) ?? '';
    act(`pr-comment-${i.n}`, `comment on #${i.n}`, () => run('gh', ['pr', 'comment', String(i.n), '-R', repo, '--body', prBody(i)]),
      () => bodies(i.n).includes(`batch head ${head}`));
    for (const c of i.closes) {
      const issueState = tryRun('gh', ['issue', 'view', String(c), '-R', repo, '--json', 'state', '-q', '.state'])?.trim();
      if (issueState !== 'CLOSED' && !done(`evidence-${c}`)) { leave(`evidence-${c}`, issueState, `issue #${c} reads ${issueState ?? 'unreadable'}, not CLOSED; no closure claimed (close it by hand with evidence)`); continue; }
      act(`evidence-${c}`, `evidence comment on issue #${c} (closed by #${i.n})`,
        () => run('gh', ['issue', 'comment', String(c), '-R', repo, '--body', `Closed by ${name}#${i.n}, landed on main in merge ${i.ms.slice(0, 10)} (${train}, batch head ${short}, full suite PASS). Seats at the landed head: ${seatsOf(i)}. Known limits: ${i.limits}\n\n${sig}`]),
        () => bodies(c).includes(`merge ${i.ms.slice(0, 10)}`));
    }
    if (i.task.status === 'FINISHED' && i.task.result?.outcome !== 'delivered' && !done(`finish-${i.n}`)) {
      leave(`finish-${i.n}`, i.task.result?.outcome, `${i.handle} is FINISHED with outcome ${i.task.result?.outcome ?? 'unreadable'}, not delivered; left for you`);
      continue;
    }
    act(`finish-${i.n}`, `finish ${i.handle} delivered`, () => {
      const cur = json(run('amalit', ['team', 'task', 'get', i.handle, '--json']), isTask);
      if (cur.status === 'FINISHED') { // re-read at the moment of acting (a retry after a 503 may find it applied)
        if (cur.result?.outcome !== 'delivered') throw new Error(`${i.handle} is FINISHED with outcome ${cur.result?.outcome ?? 'unreadable'}, not delivered: not recorded`);
        return;
      }
      if (cur.status === 'PENDING') run('amalit', ['team', 'task', 'start', cur.id]);
      run('amalit', ['team', 'task', 'finish', cur.id, '--outcome', 'delivered', '--summary', `${name}#${i.n} landed on main, merge ${i.ms.slice(0, 10)} (${train})`, '--evidence', `https://github.com/${repo}/commit/${i.ms}`, '--worked-from', RUNTASK]);
    }, () => i.task.status === 'FINISHED' && i.task.result?.outcome === 'delivered');
  }

  // ---- (5) QA task, (6) chat line, (7) cleanup ----
  const qaTitle = `Check main at ${short} after merge train ${train}`;
  const qaExists = () => { const all = tryRun('amalit', ['team', 'task', 'list', '--creator', `worker:${operator}`, '--roots-only', '--limit', '200', '--json']); const rows = all ? json(all, isTaskList) : []; return rowsOf(rows).some((t) => t.title === qaTitle && t.status !== 'CANCELLED'); };
  act('qa-task', 'create the QA task', () => {
    run('amalit', ['team', 'task', 'create', qaTitle, '--require-role', 'qa-engineer', '--description', `Pushed head ${head} (base ${base.slice(0, 10)}). PRs: ${prs.map((x) => `${name}#${x}`).join(' ')}; ${dropped.length ? 'dropped ' + dropped.map((d) => `#${d[0]} (${d[1]})`).join(', ') : 'nothing dropped'}. Procedure: hrn:node:hadronmemory.com:merge-train-operator-system:tasks:check-main-after-a-train. Pushed under the register row 'Merge-train operators (standing, by role)' in hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:authorizations. Suite PASS, ${suite.wallSeconds | 0} s${flaky ? `, ${flaky} flaky passed on rerun` : ''}. Part 3 (production smoke) stays partial until Hugo names the grant placeholders.`]);
  }, qaExists);
  act('chat-line', 'post the train chat line', () => {
    run('amalit', ['team', 'chat', 'post', `${train}: ${prs.map((x) => '#' + x).join(' ')} pushed at ${short}, suite green, ${minutes} min${dropped.length ? '; dropped ' + dropped.map((d) => `#${d[0]} (${d[1]})`).join(' ') : '; none dropped'}.`]);
  });
  // Never forced, and a failed removal throws: the step is not recorded and train.json is not marked done (#6498 P1 1).
  // Re-read just before the removal and again before the write: another train may have become the active one since the checks.
  const activeRecord = (what) => {
    const cur = fs.exists(trainPath) ? JSON.parse(fs.read(trainPath)) : null;
    if (!cur || cur.train !== train) throw new Error(`${trainPath} now holds train ${cur?.train ?? 'none'}, not ${train}: ${what}`);
    return cur;
  };
  if (worktree) act('worktree', `remove ${worktree}`, () => { activeRecord('worktree not removed'); run('git', ['worktree', 'remove', worktreeDir]); tryRun('git', ['worktree', 'prune']); },
    () => !registered(worktreeDir));
  if (unresolved.length) {
    const acceptable = unresolved.filter((u) => u.acceptable).map((u) => u.k);
    err(`${unresolved.length} item(s) UNRESOLVED above: train.json is NOT marked done. Settle them by hand, then run again.${acceptable.length ? ` For one that stays as it is on purpose, add --accept ${acceptable.join(',')} (it is recorded, and nothing is claimed).` : ''}`);
    return 6;
  }
  act('state', 'set train.json status done', () => {
    const cur = activeRecord('not marked done');
    cur.status = 'done'; fs.write(trainPath, JSON.stringify(cur, null, 1));
  });
  log(apply ? 'close-out done; still by hand: dropped PRs, Refs-only issues, the QA outcome.' : 'dry run: nothing written (git fetch refreshed origin/main). Add --apply.');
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
