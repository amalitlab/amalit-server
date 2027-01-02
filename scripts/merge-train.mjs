#!/usr/bin/env node
/**
 * hadron-server#5901 — the local merge train, scripted. Slice 1 (#5903): the skeleton and `list`. Slice 2 (#5904): `build`.
 *
 * The merge-train operator (role `merge-train-operator`) merges ready PRs into `main` in local batches. This script does
 * the mechanical steps and leaves the operator only the judgement calls: which PRs go in, and whether to push. Slice 4 (#5906) adds guarded `push`; slice 5 (#5907) adds `record`.
 *
 * The operator contract (the receipts each step hands to the next, `historical` and `diagnostic`, scratch-worktree
 * ownership and cleanup, Git hooks and signing, the scratch directory) is in scripts/merge-train.md (#6044).
 *
 *   node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--json]
 *   TMPDIR=<short on-disk dir> node scripts/merge-train.mjs build <n>[@<sha>]... --operator <worker> [--json]
 *   TMPDIR=<short on-disk dir> node scripts/merge-train.mjs build <n>... --historical --base <commit> --no-push [--json]
 *   TMPDIR=<short on-disk dir> node scripts/merge-train.mjs test --worktree <absolute path> --operator <worker> [--workers <n>] [--test-slot] [--keep-failed-clone]
 *
 * A live `build` reads each PR's readiness again (`list` for that PR) and drops a PR that is not ELIGIBLE as NOT_READY,
 * naming every HELD code and its detail (#6651). A PR whose only code is MERGEABILITY_UNKNOWN is read again first, at
 * most `MERGEABILITY_REREADS` (3) times, `MERGEABILITY_REREAD_WAIT_MS` (5 s) apart; every other code drops at once. A
 * head that moved, on the first read or during that wait, drops the PR as HEAD_MOVED (#7215).
 *
 * The test default is 12 workers for the merge-train operator's explicitly authorized train only. Other full suites
 * on orca1 use `--workers 4 --test-slot`; the operator must confirm its current host-load grant before running 12.
 *
 * `list` reads every open non-draft PR (or the `--pr` ones), marks each ELIGIBLE or HELD with every reason, and plans
 * the next train. Never ELIGIBLE by default: a missing fact or a failed command is a HELD reason, not a pass.
 *
 * Holger's rulings of 2026-12-02 (#5901 comment 7341481885): a task asks for a work RESULT, not how it is done. So
 * there are no merge-time marker lines: the completion manager creates a MERGE task (a child of its own completion task)
 * that the platform assigns to a merge-train operator, with an optional priority; a hold is the operator's own act; a
 * production preflight is a fact about the PR (it carries a migration; Hugo's receipt at the head).
 *
 * ## Where each fact comes from (#5901 gate delta 1, each confirmed against live output on 2026-12-02)
 *
 * - Open PRs: `gh api repos/<repo>/pulls?state=open&per_page=100 --paginate` (REST: GraphQL quota runs out).
 * - Head SHA, `mergeable_state`, draft, open or closed: `gh api repos/<repo>/pulls/<n>`. A PR that is not open (closed or
 *   merged, e.g. named with `--pr`) is HELD, and so is every `mergeable_state` but `clean`.
 * - Changed files: `gh api repos/<repo>/pulls/<n>/files --paginate`, each entry's `filename` and, for a rename, its
 *   `previous_filename` (a migration renamed out of `prisma/migrations/` still counts). The endpoint lists at most 3000
 *   files, so a list of 3000 or more may be cut short and is HELD.
 * - PR comments (preflight receipts): `gh api repos/<repo>/issues/<n>/comments --paginate`.
 * - Tasks carrying the PR: `amalit team task list --ref <PR URL> --ref-kind pull-request` and
 *   `amalit team task list --source <PR URL>` (each `--limit 200 --json`), joined by id. Both are read because a task
 *   created with only `--source` has no pull-request reference (the completion task on hadron-server#5773, AT0.11999.14).
 * - The build task: among those tasks, the topmost one with a `pr.frozen` event for this PR, i.e. one with no frozen
 *   ancestor among them (#8484, `frozenBuildCandidates`; `amalit team events --task <id> --type pr.frozen --newest
 *   --limit 1 --json`; payload `{head, pullRequest}`). A tracker that carries the PR but never froze it does not hide its
 *   frozen child; a frozen task whose ancestor also froze is not a second build task. A seat is never read (it cannot
 *   freeze), nor a task under a frozen ancestor; every other carrying task is read once, and an unreadable event holds the PR
 *   (fail closed). The newest event is the frozen head. A replaced build task is left out (#7048, `buildTaskCandidacy`): a task
 *   row says `status` `CANCELLED`, or `FINISHED` with `result.outcome` exactly `superseded`, is not a candidate, since
 *   an ended task refuses edits and its pull-request reference cannot be taken off. Any other readable row stays a
 *   candidate; a row whose status, or a FINISHED row whose result, cannot be read is never left out and holds the PR.
 *   `list` and `record` pick the build task by this same rule. A FINISHED build with any other outcome that was then
 *   replaced is left out too (#9948, `replacedFinishedBuilds`), only when exactly two candidates remain, the other is
 *   OPEN and froze the SAME head, and the finished one has no open non-seat child; otherwise the PR stays ambiguous.
 * - Seats at the head: `amalit team pr readiness <build> --head <sha> --json` (`{ready, head, slots}`; exit 5 with
 *   PR_HEAD_NOT_FROZEN when the head is not the frozen one). Printed per seat (slot, verdict, seat task, counts).
 * - The ready call: `amalit team events --task <build> --type pr.ready --newest --limit 200 --json`, payload `{head}`.
 *   **`pr.ready` is the BUILD ASSIGNEE's ready call** (`recordReadyCall`, src/modules/proj/api/graphql/schema/resolvers.prProtocol.ts,
 *   which only the build task's assignee may call, at the frozen head, once readiness is READY). A coordinator's ready
 *   call is a different act and is not read as one (#5903, Xenophon's CHECKED condition; confirmed on AT0.12170.1,
 *   hadron-server#5860, whose `pr.ready` actor is the build assignee).
 * - The completion tasks: the OPEN (PENDING or STARTED) children of the build task that are not seats (a seat carries
 *   `properties["review.slot"]`), from `amalit team task list --parent <build> --limit 200 --json`. No title is read.
 * - The merge task (#5901: "created by the completion manager and assigned to a merge-train-operator"): an OPEN task
 *   carrying the PR (above) whose parent is one of those completion tasks, created by that completion task's assignee
 *   (compared by worker id; a missing id never matches), and assigned to the
 *   operator (`--operator <worker name>`, compared without case; without it every PR is HELD, never passed unchecked).
 *   No title is read. The invariant this rests on (Xenophon's Q1 (a) ruling on #5908): under its own completion task
 *   the completion manager gives the operator exactly ONE task carrying the PR, and that task is the merge task; other
 *   work for the operator goes in a task that does not carry the PR. Two such tasks are MERGE_TASK_AMBIGUOUS.
 * - The priority: the merge task's `properties.priority`, exactly `P1`, `P2`, `P3` or `P4`; absent or null is P4. Any
 *   other value is unreadable and HELD. (Only a coordinator may ask for P1 or P2; who wrote the property is not
 *   recorded on the task, so the script cannot check it, and the operator does.)
 * - A migration PR's preflight receipt (`judgePreflight`, shared with the #5906 push guard; Xenophon's ruling on #5903,
 *   runbook `hrn:node:hadronmemory.com:dev:ops:alpha:prod-preflight-receipts` §5 and §6): a comment on this PR by a
 *   repository member (author association OWNER, MEMBER or COLLABORATOR) whose first line is
 *   exactly `PROD PREFLIGHT RECEIPT — PASS`, with a line `PR: <repo name>#<n> at <full SHA>` (either repository name, #4534), a line `Main: <full SHA of main when it ran>` and one `<dir> sha256 <hash>` per
 *   migration. It is bound to the migrations, not the head: it holds at a later head while every listed hash equals
 *   the sha256 of that `migration.sql` at the PR head (`gh api repos/<repo>/contents/<path>?ref=<head>`, base64), and
 *   it lists every migration the PR adds or changes. HELD when: no such receipt (a FAIL one, one for another PR, or a
 *   non-member's is none); a hash changed or a migration is not listed; the receipt is over 72 hours old; or main has
 *   gained a migration since the receipt (a directory in main's `prisma/migrations` now that was not there at the
 *   SHA the receipt's `Main: <40-hex>` line records, which must be on main now: `gh api repos/<repo>/compare/main...<sha>`
 *   is `behind` or `identical`, then `gh api repos/<repo>/git/trees/<sha>:prisma/migrations`; a directory
 *   with the PR's own name counts too). A receipt with no full `Main:` SHA, one not on main, or one committed after
 *   the receipt was posted is HELD (PREFLIGHT_MAIN_SHA_INVALID): a merge base is not main at the receipt (#5908 gate
 *   Q2). The `Main:` line is the receipt's own word: an edit moving it to another main commit made before the receipt
 *   was posted is not detected (members write receipts; who may is out of #5914's scope). Only this PR's member
 *   receipts are looked up, and one whose lookup fails holds only itself. Whether that newer
 *   migration touches the same tables is the operator's call; the script never passes it. A change under
 *   `prisma/migrations/` that is not a present `migration.sql` (a removed or renamed-away migration, a lock file) has no
 *   hash to check and is HELD on its own.
 *
 * `push --worktree <path> --operator <worker> [--push|--no-push]` consumes the worktree git-dir build/test receipts.
 * Default no-push checks every guard without publishing. Explicit --push publishes the exact green 12-worker batch
 * to origin/main without force; it rechecks ready heads, current main and UTC :15-:27, then verifies remote main, PR
 * merges and closing issues. A verified atomic merge-train-push.json receipt is written only on complete success.
 * An actual push invalidates old receipts at its irreversible boundary under the shared test/push lock; dry-runs preserve them. --verify-only recovers missing receipts without another push, using GitHub merged_at as the publication timestamp. An unverified post-push outcome exits
 * nonzero and names --verify-only recovery; bounded backoff allows pending GitHub state to settle. Ambiguous nonzero git exits are checked against remote main and reported explicitly. No credentials or ruleset changes. Migration receipt/Main-SHA checks are shared with list (#5914); push requires its ELIGIBLE verdict plus receipt presence. No App schedule shape has been agreed: fixed UTC
 * :15-:27 remains the fallback. Historical/diagnostic test results and reduced-worker runs cannot be published.
 *
 * ## The train (#5903; Holger's rulings 5 and 6)
 *
 * `planTrain` boards ELIGIBLE PRs only: a P1 goes alone (the earliest P1 by its merge task's arrival); otherwise P2,
 * then P3, then P4, each by the arrival of its merge task, up to `TRAIN_CAP` (6). It never waits to fill.
 *
 * The blocked window (the hourly pg_dump) is the fixed :15-:27 until #5911 gives the App a merge schedule;
 * `inBlockedWindow` is the one function the push guard (#5906) uses.
 *
 * The script runs only `gh` and `amalit`, through an injectable runner, so the tests drive it with fake output. It
 * holds, reads and stores no credential.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_REPO, isRepositoryUnderSameOwner, pullRequestUrls, repositoryNames } from './merge-train-repo.mjs';

export { DEFAULT_REPO };

/** Every HELD reason `list` can give. Each one has a test that turns red when its check is removed. */
export const HELD = Object.freeze({
  NOT_OPEN: 'NOT_OPEN',
  DRAFT: 'DRAFT',
  CONFLICTING: 'CONFLICTING',
  MERGEABILITY_UNKNOWN: 'MERGEABILITY_UNKNOWN',
  NOT_CLEAN: 'NOT_CLEAN',
  NO_BUILD_TASK: 'NO_BUILD_TASK',
  BUILD_TASK_AMBIGUOUS: 'BUILD_TASK_AMBIGUOUS',
  HEAD_NOT_FROZEN: 'HEAD_NOT_FROZEN',
  NOT_READY: 'NOT_READY',
  ALREADY_INCLUDED: 'ALREADY_INCLUDED',
  NO_READY_CALL: 'NO_READY_CALL',
  NO_MERGE_TASK: 'NO_MERGE_TASK',
  MERGE_TASK_AMBIGUOUS: 'MERGE_TASK_AMBIGUOUS',
  MERGE_TASK_NOT_OPERATOR: 'MERGE_TASK_NOT_OPERATOR',
  MERGE_TASK_UNREADABLE: 'MERGE_TASK_UNREADABLE',
  PREFLIGHT_NO_RECEIPT: 'PREFLIGHT_NO_RECEIPT',
  PREFLIGHT_HASH_CHANGED: 'PREFLIGHT_HASH_CHANGED',
  PREFLIGHT_RECEIPT_STALE: 'PREFLIGHT_RECEIPT_STALE',
  PREFLIGHT_MAIN_MIGRATION: 'PREFLIGHT_MAIN_MIGRATION',
  PREFLIGHT_MAIN_SHA_INVALID: 'PREFLIGHT_MAIN_SHA_INVALID',
  MIGRATION_UNVERIFIABLE: 'MIGRATION_UNVERIFIABLE',
  DATA_UNAVAILABLE: 'DATA_UNAVAILABLE',
});

/** At most this many PRs board one train (Holger's ruling 6; raised if PRs pile up again). */
export const TRAIN_CAP = 6;

/** The pg_dump window, minutes past the hour, inclusive. Fixed until #5911 supplies the App's merge schedule. */
export const BLOCKED_WINDOW = Object.freeze({ fromMinute: 15, toMinute: 27 });

/** Whether `now` falls in the blocked window (:15:00 through :27:59, any hour). The push guard (#5906) calls this. */
export function inBlockedWindow(now = new Date()) {
  const m = now.getUTCMinutes();
  return m >= BLOCKED_WINDOW.fromMinute && m <= BLOCKED_WINDOW.toMinute;
}

const PRIORITIES = ['P1', 'P2', 'P3', 'P4'];
const DEFAULT_PRIORITY = 'P4';
/** The pull-request files endpoint lists at most this many files. */
const FILES_CAP = 3000;
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const OPEN = new Set(['PENDING', 'STARTED']);
/** A receipt older than this at merge is HELD (runbook §6). */
export const RECEIPT_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const MIGRATION_SQL = /^prisma\/migrations\/([^/]+)\/migration\.sql$/;

// ---------------------------------------------------------------------------------------------------------------------
// Facts read from a task or a comment
// ---------------------------------------------------------------------------------------------------------------------

/** The merge task's priority: `{ priority }` for P1-P4 (properties or priority absent or null is P4), `{ error }` for anything else. */
export function mergePriority(task) {
  const props = task?.properties;
  // #5954: the server serves `properties: null` for a task created without properties: no priority, so P4 ("P4 or
  // none", handle-a-priority-merge-task). Any other non-object stays unreadable.
  if (props === undefined || props === null) return { priority: DEFAULT_PRIORITY };
  if (typeof props !== 'object' || Array.isArray(props)) return { error: 'its properties are not an object' };
  const p = props.priority;
  if (p === undefined || p === null) return { priority: DEFAULT_PRIORITY };
  if (typeof p === 'string' && PRIORITIES.includes(p)) return { priority: p };
  return { error: `properties.priority is ${JSON.stringify(p)}, not one of ${PRIORITIES.join(', ')}` };
}

/**
 * Parse one comment body as a PASSING preflight receipt in the runbook's format (§5), or return null. First line
 * `PROD PREFLIGHT RECEIPT — PASS` (bold allowed); a line `PR: <repo name>#<n> at <40-hex SHA>` (the SHA may be in
 * backticks); each `<migration dir> sha256 <64-hex>` pair anywhere in the body (a `prisma/migrations/…/migration.sql`
 * path and backticks allowed). A quoted receipt is not one: the first line must be the header.
 * A line `Main: <40-hex SHA>` gives `main` (null when there is no such line, '' when it holds no full SHA).
 * Returns `{ repoName, number, sha, main, hashes: Map<dir, sha256> }`.
 */
export function parseReceipt(body) {
  const lines = String(body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = (lines[0] ?? '').replace(/^[*_#\s]+|[*_\s]+$/g, '');
  if (!/^PROD PREFLIGHT RECEIPT\s*[—–-]+\s*PASS$/.test(first)) return null;
  let pr = null;
  for (const l of lines) {
    const m = /^PR:\s*(\S+)#(\d+)\s+at\s+`?([0-9a-f]+)`?(?:\s|$)/.exec(l);
    if (m) { pr = m; break; }
  }
  if (!pr || !/^[0-9a-f]{40}$/.test(pr[3])) return null;
  // `Main: <SHA of origin/main when the preflight ran>`: null when absent, '' when not a full SHA. Hex in either case
  // is read lower-case; any other spelling of the line (bold, a list marker) is absent, and so HELD, never guessed.
  let main = null;
  for (const l of lines) {
    const m = /^Main:\s*`?([^`\s]*)`?(?:\s|$)/.exec(l);
    if (m) { main = /^[0-9a-f]{40}$/i.test(m[1]) ? m[1].toLowerCase() : ''; break; }
  }
  const hashes = new Map();
  for (const m of String(body).matchAll(/`?(?:prisma\/migrations\/)?(\d{14}_[A-Za-z0-9_-]+)(?:\/migration\.sql)?`?\s+sha256\s+`?([0-9a-f]{64})\b/g)) hashes.set(m[1], m[2]);
  return { repoName: pr[1], number: Number(pr[2]), sha: pr[3], main, hashes };
}

/** True when a parsed receipt is for PR `number` of `repo`, under any name the repository has had (#4534). */
const receiptIsFor = (r, repo, number) => r !== null && repositoryNames(repo).includes(r.repoName) && r.number === number;

/**
 * The preflight verdict for a migration PR (runbook §6, Xenophon's ruling on #5903); the #5906 push guard calls it too.
 * `p` is `{ repo, number, migrations: Map<dir, sha256 at the PR head>, unverifiable: [path], comments: [{id, url, assoc,
 * body, createdAt}], trees: Map<Main sha, Set<dir>> (main's migration dirs at each receipt's `Main:` SHA),
 * notOnMain: Map<Main sha, compare status> (a `Main:` SHA that is not on main), mainDates: Map<Main sha, committer
 * date> (of a `Main:` SHA on main), mainMigrations: Set<dir> (main's now), now }`. `trees`, `notOnMain` and `mainDates`
 * are required Maps: a caller that leaves one out is refused with a TypeError, never read as "on main" (#6038 BLIND).
 * A `Main:` SHA committed after the receipt was posted is not main when the preflight ran, and is HELD. Main's newer migrations are those on main now and not at the receipt's `Main:` SHA: the PR's own directories
 * are not excused, so a same-named directory main gained since is HELD (#5908 LOCAL F2).
 * Returns `{ migration, receipt, reasons: [{code, detail}] }`; no reasons means the receipt holds.
 */
export function judgePreflight(p) {
  for (const k of ['trees', 'notOnMain', 'mainDates']) if (!(p[k] instanceof Map)) throw new TypeError(`judgePreflight: ${k} must be a Map`);
  const reasons = [];
  const held = (code, detail) => reasons.push({ code, detail });
  const migration = p.migrations.size > 0 || p.unverifiable.length > 0;
  if (!migration) return { migration, receipt: null, reasons };
  for (const path of p.unverifiable) held(HELD.MIGRATION_UNVERIFIABLE, `${path} changes under prisma/migrations/ with no migration.sql at the head to hash: the operator decides`);
  if (p.migrations.size === 0) return { migration, receipt: null, reasons };

  const receipts = p.comments
    .filter((c) => TRUSTED_ASSOCIATIONS.has(c.assoc))
    .map((c) => ({ c, r: parseReceipt(c.body) }))
    .filter(({ r }) => receiptIsFor(r, p.repo, p.number))
    .sort((a, b) => b.c.id - a.c.id);
  if (receipts.length === 0) {
    held(HELD.PREFLIGHT_NO_RECEIPT, 'a migration PR with no member PASS preflight receipt for this PR');
    return { migration, receipt: null, reasons };
  }

  const problems = ({ c, r }) => {
    const out = [];
    for (const [dir, hash] of p.migrations) {
      const listed = r.hashes.get(dir);
      if (!listed) out.push({ code: HELD.PREFLIGHT_HASH_CHANGED, detail: `${dir} is not listed in the receipt` });
      else if (listed !== hash) out.push({ code: HELD.PREFLIGHT_HASH_CHANGED, detail: `${dir} sha256 is ${hash.slice(0, 12)} at the head, ${listed.slice(0, 12)} in the receipt` });
    }
    for (const dir of r.hashes.keys()) if (!p.migrations.has(dir)) out.push({ code: HELD.PREFLIGHT_HASH_CHANGED, detail: `the receipt lists ${dir}, which the PR no longer adds or changes` });
    const at = Date.parse(c.createdAt ?? '');
    if (!Number.isFinite(at)) out.push({ code: HELD.PREFLIGHT_RECEIPT_STALE, detail: 'the receipt has no readable time' });
    else if (p.now - at > RECEIPT_MAX_AGE_MS) out.push({ code: HELD.PREFLIGHT_RECEIPT_STALE, detail: `the receipt is ${Math.floor((p.now - at) / 3600000)} h old (over 72 h)` });
    const off = r.main ? p.notOnMain.get(r.main) : undefined;
    const then = r.main ? p.trees.get(r.main) : undefined;
    const committed = r.main ? Date.parse(p.mainDates.get(r.main) ?? '') : NaN;
    if (r.main === null) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: 'the receipt has no Main: line (main when the preflight ran)' });
    else if (!r.main) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: "the receipt's Main: line is not a full 40-hex SHA" });
    else if (off) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: `the receipt's Main: ${short(r.main)} is not on main (compare: ${off})` });
    else if (!then || !Number.isFinite(committed)) out.push({ code: HELD.DATA_UNAVAILABLE, detail: `main's migrations or commit date at the receipt's Main: ${short(r.main)} were not read` });
    else if (Number.isFinite(at) && committed > at) out.push({ code: HELD.PREFLIGHT_MAIN_SHA_INVALID, detail: `the receipt's Main: ${short(r.main)} was committed after the receipt was posted` });
    else {
      const newer = [...p.mainMigrations].filter((d) => !then.has(d)).sort();
      if (newer.length) out.push({ code: HELD.PREFLIGHT_MAIN_MIGRATION, detail: `main gained ${newer.join(', ')} since the receipt: same tables is the operator's call` });
    }
    return out;
  };
  const good = receipts.find((x) => problems(x).length === 0);
  if (good) return { migration, receipt: good.c.url, reasons };
  reasons.push(...problems(receipts[0]));
  return { migration, receipt: null, reasons };
}


// ---------------------------------------------------------------------------------------------------------------------
// Classification: pure, over the facts `collect` gathers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Decide ELIGIBLE or HELD for one PR. `facts` is what `collect` gathered; every missing fact is a HELD reason.
 */
export function classify(facts) {
  const reasons = [];
  const held = (code, detail) => reasons.push({ code, detail });
  for (const e of facts.errors ?? []) held(HELD.DATA_UNAVAILABLE, e);

  const pr = facts.pr;
  if (pr) {
    if (pr.prState !== 'open') held(HELD.NOT_OPEN, `the PR is ${pr.prState ?? 'in an unknown state'}, not open`);
    if (pr.draft) held(HELD.DRAFT, 'the PR is a draft');
    if (pr.state === 'dirty') held(HELD.CONFLICTING, 'mergeable_state is dirty: merge main first');
    else if (!pr.state || pr.state === 'unknown') held(HELD.MERGEABILITY_UNKNOWN, `mergeable_state is ${pr.state ?? 'missing'}: ask again`);
    else if (pr.state !== 'clean') held(HELD.NOT_CLEAN, `mergeable_state is ${pr.state}, not clean`);
  }
  const head = pr?.head;

  const builds = facts.buildTasks ?? [];
  if (builds.length === 0) {
    const left = facts.excludedBuilds ?? [];
    held(HELD.NO_BUILD_TASK, `no task carrying this PR has a pr.frozen event for it (a CANCELLED or superseded one is left out, #7048)${left.length ? `; left out: ${left.join(', ')}` : ''}`);
  }
  else if (builds.length > 1) held(HELD.BUILD_TASK_AMBIGUOUS, `${builds.length} tasks froze this PR: ${builds.map((b) => b.handle).join(', ')}`);
  const build = builds.length === 1 ? builds[0] : null;

  if (build) {
    if (!head || build.frozenHead !== head) held(HELD.HEAD_NOT_FROZEN, `frozen head ${short(build.frozenHead)} is not the PR head ${short(head)}`);
    if (facts.readiness?.ready !== true) held(HELD.NOT_READY, describeReadiness(facts.readiness));
    if (!head || !(facts.readyCalls ?? []).includes(head)) held(HELD.NO_READY_CALL, `no pr.ready (the build assignee's ready call) at ${short(head)}`);
  }

  // The merge task (#5901): open, carrying the PR, a child of an open child of the build task that is not a seat (the
  // completion task), and created by that completion task's assignee (the completion manager). No title is read.
  const completions = build ? (facts.children ?? []).filter((t) => t.parentTaskId === build.id && OPEN.has(t.status) && !isSeat(t)) : [];
  const completionById = new Map(completions.map((t) => [t.id, t]));
  const candidates = (facts.tasks ?? []).filter((t) => {
    const c = OPEN.has(t.status) ? completionById.get(t.parentTaskId) : undefined;
    return c !== undefined && sameWorker(t.createdBy, c.assignee);
  });
  let merge = null;
  if (build && candidates.length === 0) {
    held(HELD.NO_MERGE_TASK, `no open merge task carrying this PR under an open non-seat child of ${build.handle}, created by that child's assignee`);
  } else if (candidates.length > 0 && !facts.operator) {
    held(HELD.MERGE_TASK_NOT_OPERATOR, `no --operator given: the merge task's assignee (${names(candidates)}) is not checked`);
  } else if (candidates.length > 0) {
    const mine = candidates.filter((t) => (t.assignee?.name ?? '').toLowerCase() === facts.operator.toLowerCase());
    if (mine.length === 0) held(HELD.MERGE_TASK_NOT_OPERATOR, `${candidates.map((t) => t.handle).join(', ')} assigned to ${names(candidates)}, not ${facts.operator}`);
    else if (mine.length > 1) held(HELD.MERGE_TASK_AMBIGUOUS, `${mine.length} open merge tasks for ${facts.operator}: ${mine.map((t) => t.handle).join(', ')}`);
    else merge = mine[0];
  }

  let priority = null;
  if (merge) {
    const p = mergePriority(merge);
    if (p.error) held(HELD.MERGE_TASK_UNREADABLE, `${merge.handle}: ${p.error}`);
    else priority = p.priority;
  }

  if ((facts.fileEntries ?? 0) >= FILES_CAP) held(HELD.DATA_UNAVAILABLE, `files: ${facts.fileEntries} entries, at GitHub's ${FILES_CAP}-file cap, so the list may be cut short`);
  const pre = judgePreflight({
    repo: facts.repo, number: facts.number, comments: facts.comments ?? [], now: facts.now,
    migrations: facts.migrations ?? new Map(), unverifiable: facts.unverifiable ?? [],
    trees: facts.receiptTrees ?? new Map(), notOnMain: facts.notOnMain ?? new Map(), mainDates: facts.mainDates ?? new Map(), mainMigrations: facts.mainMigrations ?? new Set(),
  });
  for (const r of pre.reasons) held(r.code, r.detail);
  const { receipt } = pre;
  const migration = pre.migration || (facts.unreadableMigrations?.length ?? 0) > 0;

  const seats = (facts.readiness?.slots ?? []).map((x) => ({ slot: x.slot, verdict: x.verdict ?? null, state: x.state ?? null, task: x.currentTaskId ?? null, head: x.head ?? null, counts: x.counts === true }));
  return {
    status: reasons.length === 0 ? 'ELIGIBLE' : 'HELD',
    reasons,
    seats,
    build: build?.handle ?? null,
    completion: merge ? (completions.find((t) => t.id === merge.parentTaskId)?.handle ?? null) : null,
    merge: merge?.handle ?? null,
    priority,
    mergeCreatedAt: merge?.createdAt ?? null,
    migration,
    receipt,
  };
}

const isSeat = (t) => t.properties !== null && typeof t.properties === 'object' && t.properties['review.slot'] !== undefined;
/** Same worker by id; a missing id is never a match. */
const sameWorker = (a, b) => typeof a?.id === 'string' && a.id !== '' && a.id === b?.id;
const names = (tasks) => [...new Set(tasks.map((t) => t.assignee?.name ?? 'nobody'))].join(', ');

function describeReadiness(r) {
  if (!r) return 'readiness unavailable';
  if (r.error) return `readiness refused: ${r.error}`;
  const missing = (r.slots ?? []).filter((s) => !s.counts).map((s) => `${s.slot}=${s.verdict ?? s.state ?? '?'}`);
  return `not READY${missing.length ? ` (${missing.join(', ')})` : ''}`;
}

const short = (sha) => (sha ? String(sha).slice(0, 8) : '(none)');

// ---------------------------------------------------------------------------------------------------------------------
// The train plan
// ---------------------------------------------------------------------------------------------------------------------

const byArrival = (a, b) => String(a.mergeCreatedAt ?? '').localeCompare(String(b.mergeCreatedAt ?? '')) || a.number - b.number;

/**
 * The next train from `list`'s rows: ELIGIBLE only; a P1 alone; otherwise by priority, then the merge task's arrival,
 * up to `cap`. Returns `{ prs, rule, cap }`.
 */
export function planTrain(rows, { cap = TRAIN_CAP } = {}) {
  const eligible = rows.filter((r) => r.status === 'ELIGIBLE');
  const p1 = eligible.filter((r) => r.priority === 'P1').sort(byArrival);
  if (p1.length > 0) return { prs: [p1[0].number], rule: 'P1: merged alone', cap };
  const rank = (r) => PRIORITIES.indexOf(r.priority ?? DEFAULT_PRIORITY);
  const order = [...eligible].sort((a, b) => rank(a) - rank(b) || byArrival(a, b));
  return { prs: order.slice(0, cap).map((r) => r.number), rule: `by priority, then arrival, at most ${cap}`, cap };
}

/**
 * Match the tested result against the push receipt before the recorder can do any writes. A push receipt that carries a
 * `diagnostic` or `historical` key AT ALL is refused, whatever its value (`"true"`, `1`, `"yes"`, `false`, `null`): `pushTrain` never
 * writes either, so one is not ours, and an odd flag is not proof (#8001).
 */
export function recordInputs(result, receipt, signature) {
  const validSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
  const validPr = (p) => p && Number.isSafeInteger(p.number) && p.number > 0 && validSha(p.head);
  if (result?.version !== 1 || receipt?.version !== 1 || receipt.verified !== true || result.repo !== receipt.repo ||
      !validSha(result.batchHead) || result.batchHead !== receipt.batchHead || !validSha(result.baseMain) ||
      result.baseMain !== receipt.baseMain ||
      result.suite !== 'PASS' || result.historical !== false || result.diagnostic !== false || !Array.isArray(result.prs) || !result.prs.length ||
      receipt.diagnostic !== undefined || receipt.historical !== undefined || !Array.isArray(receipt.prs) || result.prs.some((p) => !validPr(p)) || receipt.prs.some((p) => !validPr(p)) ||
      !Array.isArray(result.dropped) || result.dropped.some((p) => !p || !Number.isSafeInteger(p.number) || p.number < 1))
    throw new DataError('invalid test result or push receipt');
  const key = (p) => `${p.number}:${p.head}`;
  const left = result.prs.map(key).sort();
  const right = receipt.prs.map(key).sort();
  if (new Set(result.prs.map((p) => p.number)).size !== result.prs.length ||
      new Set(receipt.prs.map((p) => p.number)).size !== receipt.prs.length ||
      left.length !== right.length || left.some((v, i) => v !== right[i]))
    throw new DataError('push receipt PRs do not match test result');
  return { repo: result.repo, head: result.batchHead, suite: result.suite, wallSeconds: result.wallSeconds,
    prs: result.prs.map((p) => p.number), prHeads: Object.fromEntries(result.prs.map((p) => [p.number, p.head])),
    dropped: result.dropped.map((p) => p.number), pushedAt: receipt.pushedAt, signature };
}

/**
 * #8484: the build-task candidates among the tasks that carry a PR: those with a `pr.frozen` for it and no frozen ancestor
 * among the carrying tasks (the topmost frozen task of each chain). The old rule took the roots of the carrying set, so a
 * tracker carrying the PR hid its frozen child (NO_BUILD_TASK, #7887). `readFrozen(task)` returns the newest `pr.frozen`
 * payload for this PR, or a falsy value when the task did not freeze it; a seat (`review.slot`) is never asked, it cannot
 * freeze. `buildTaskCandidacy` (#7048) and the one-build check are applied by the callers, unchanged, AFTER this choice: a
 * replaced (cancelled or superseded) topmost frozen task still stands for its chain, so a frozen descendant of it is not
 * promoted and the PR stays HELD as NO_BUILD_TASK. That is deliberate (fail closed, and the old roots-only rule held it too).
 */
export function frozenBuildCandidates(byId, readFrozen) {
  // Top-down, so a task under a frozen ancestor is never read: a failed read there cannot hold the PR, and the calls stay
  // one per task that could be a candidate. A chain is followed only through carrying tasks: a non-carrying task in the
  // middle ends it, so a frozen grandparent and grandchild are both candidates and the PR is ambiguous (fails safe).
  const depth = (t) => {
    let n = 0;
    for (let parent = t.parentTaskId; parent && byId.has(parent) && n <= byId.size; parent = byId.get(parent).parentTaskId) n += 1;
    return n;
  };
  const frozen = new Map();
  const hasFrozenAncestor = (t) => {
    for (let parent = t.parentTaskId, n = 0; parent && byId.has(parent) && n <= byId.size; parent = byId.get(parent).parentTaskId, n += 1) {
      if (frozen.has(parent)) return true;
    }
    return false;
  };
  const ordered = [...byId.values()].filter((t) => !t?.properties?.['review.slot']).sort((x, y) => depth(x) - depth(y));
  for (const t of ordered) {
    if (hasFrozenAncestor(t)) continue;
    const payload = readFrozen(t);
    if (payload) frozen.set(t.id, payload);
  }
  return [...frozen].map(([taskId, payload]) => ({ task: byId.get(taskId), payload }));
}

/**
 * #7048: whether a task that froze the PR is a build-task candidate, judged from its task row alone. Both pickers
 * use it: `collect` (for `list`) and `resolveRecordTask` (for `record`).
 *
 * - `{ excluded: true }` only when the row PROVES the task was replaced: `status` exactly `CANCELLED`, or `status` exactly
 *   `FINISHED` with `result.outcome` exactly `superseded` (no case folding or trimming).
 * - `{ excluded: false, unreadable: <why> }` when the status is not a non-empty string, or the task is FINISHED and its
 *   result has no string outcome. Such a row stays a candidate and the caller holds the PR on it: fail closed.
 * - `{ excluded: false, unreadable: null }` for every other row: a STARTED task (no result yet), a task FINISHED with
 *   any other outcome, any other status.
 */
export function buildTaskCandidacy(task) {
  const status = task?.status;
  if (typeof status !== 'string' || status === '') return { excluded: false, unreadable: `the status of ${task?.handle ?? task?.id ?? 'a task'} cannot be read` };
  if (status === 'CANCELLED') return { excluded: true, unreadable: null };
  if (status !== 'FINISHED') return { excluded: false, unreadable: null };
  const outcome = task.result !== null && typeof task.result === 'object' ? task.result.outcome : undefined;
  if (typeof outcome !== 'string') return { excluded: false, unreadable: `the result of the finished ${task.handle ?? task.id} cannot be read` };
  return { excluded: outcome === 'superseded', unreadable: null };
}

/**
 * #9948: a build task that FINISHED with an outcome other than `superseded` and was then replaced still holds its PR as
 * BUILD_TASK_AMBIGUOUS, and nothing can repair it (an ended task refuses `task update`). It leaves the candidates only when
 * the task rows PROVE it was replaced. ALL must hold, else the PR stays ambiguous (fail closed):
 * (1) exactly TWO candidates remain for the PR after {@link buildTaskCandidacy} (the finished one and exactly one other);
 * (2) the other one is OPEN (PENDING or STARTED);
 * (3) the other one froze the SAME head (its full SHA, equal to the finished one's; an empty or missing head never matches);
 * (4) the finished one has no open non-seat child of ANY kind, not only a completion child (the wider, fail-closed reading,
 *     #9989): every child that is not a review seat and is not FINISHED or CANCELLED holds the PR (a child whose status
 *     cannot be read counts as open); a seat child is never counted. Read with `readChildren(task)`, which throws when the read fails.
 * Two open candidates, two finished ones, different heads, a third candidate, or a finished one alone are not touched. No
 * override exists and no task is changed. Both pickers use it: `collect` (for `list`) and `resolveRecordTask` (for `record`).
 * `candidates` are `{ task, payload }` pairs that are readable and not already left out. Returns the pairs to leave out.
 */
export function replacedFinishedBuilds(candidates, readChildren) {
  if (candidates.length !== 2) return [];
  for (const [done, other] of [[candidates[0], candidates[1]], [candidates[1], candidates[0]]]) {
    const head = done.payload?.head;
    if (done.task?.status !== 'FINISHED' || !OPEN.has(other.task?.status)) continue;
    if (typeof head !== 'string' || head === '' || other.payload?.head !== head) continue;
    const openChild = readChildren(done.task).some((t) => !isSeat(t) && t?.status !== 'FINISHED' && t?.status !== 'CANCELLED');
    if (!openChild) return [done];
  }
  return [];
}

/** Find the one open merge task using the same build/completion/creator invariant as list. */
export function resolveRecordTask(run, repo, number, expectedHead, operator) {
  const urls = pullRequestUrls(repo, number);
  const page = (args) => {
    const v = runJson(run, 'amalit', ['team', 'task', 'list', ...args, '--limit', '200', '--json']).value;
    if (!Array.isArray(v?.tasks) || v.hasMore !== false) throw new DataError(`task list for #${number} incomplete`);
    return v.tasks;
  };
  const byId = new Map();
  for (const t of urls.flatMap((url) => [...page(['--ref', url, '--ref-kind', 'pull-request']), ...page(['--source', url])])) {
    if (typeof t?.id !== 'string' || !t.id) throw new DataError(`task identity for #${number} unavailable`);
    byId.set(t.id, t);
  }
  const builds = [];
  const excluded = [];
  const readFrozen = (t) => {
    const ev = runJson(run, 'amalit', ['team', 'events', '--task', t.id, '--type', 'pr.frozen', '--newest', '--limit', '1', '--json']).value;
    if (!Array.isArray(ev?.events)) throw new DataError(`frozen event for #${number} unavailable`);
    const payload = ev.events[0]?.payload;
    return urls.includes(payload?.pullRequest) ? payload : null;
  };
  const kept = [];
  for (const { task: t, payload } of frozenBuildCandidates(byId, readFrozen)) {
    const candidacy = buildTaskCandidacy(t);
    if (candidacy.unreadable) throw new DataError(`build task for #${number}: ${candidacy.unreadable}`);
    if (candidacy.excluded) excluded.push(t.handle ?? t.id);
    else kept.push({ task: t, payload });
  }
  // #9948: a replaced build that finished with another outcome; a failed children read throws (page), which holds the PR.
  const replaced = replacedFinishedBuilds(kept, (t) => page(['--parent', t.id]));
  for (const { task: t, payload } of kept) {
    if (replaced.some((r) => r.task === t)) excluded.push(t.handle ?? t.id);
    else builds.push({ id: t.id, handle: t.handle, frozenHead: payload.head });
  }
  // #7064: no candidate at all is not ambiguity; say which tasks were left out.
  if (builds.length === 0)
    throw new DataError(`no build task for #${number}${excluded.length ? ` (left out as superseded or cancelled: ${excluded.join(', ')})` : ''}`);
  if (builds.length !== 1 || builds[0].frozenHead !== expectedHead)
    throw new DataError(`build task or frozen head for #${number} is ambiguous`);
  const children = page(['--parent', builds[0].id]);
  const row = classify({ repo, number, operator, buildTasks: builds, children, tasks: [...byId.values()] });
  if (!row.merge) throw new DataError(`open merge task for #${number} cannot be identified`);
  const matches = [...byId.values()].filter((t) => t.handle === row.merge);
  if (matches.length !== 1 || !/^[0-9a-f]{32}$/.test(matches[0].id))
    throw new DataError(`merge task ID for #${number} unavailable`);
  return matches[0].id;
}

/**
 * #6180: where `record` takes its per-batch lock. `/run/lock` is the host's lock directory (FHS; world-writable with the
 * sticky bit, cleared at boot), so one lock there covers every worktree, clone, operator and OS user on the host.
 *
 * DEPLOYMENT DOMAIN: ONE HOST. The lock does not coordinate with another host: two hosts recording the same batch at
 * once can still both post. Trains run on orca1 only (scripts/merge-train.md, "Platforms and the scratch directory").
 * A host without a writable `/run/lock` fails closed: record refuses before any read.
 */
export const RECORD_LOCK_ROOT = '/run/lock';

/** #6180: the lock file's name for one batch: the repository (without case) and the batch head, hashed. */
export function recordLockName(repo, head) {
  return `hadron-merge-train-record-${createHash('sha256').update(`${repo.toLowerCase()}\n${head}`).digest('hex').slice(0, 32)}`;
}

const errCode = (e) => e?.code ?? 'unknown error';

/**
 * #6180: take the record lock for one batch, or refuse. The lock is a file created with one atomic exclusive open
 * (`O_CREAT|O_EXCL`), holding pid, host, repo, head and start time for the operator to inspect. An existing lock is
 * refused, never judged stale or taken over: it is a record still running, or one that was killed before it could
 * release (a SIGKILL, a crash), and only the operator can tell which. Any other failure to create it refuses too.
 *
 * Ownership is the file's identity (device and inode), not its contents, and the descriptor stays open until release so
 * the inode cannot be freed and reused meanwhile. Release ({@link releaseRecordLock}) deletes only a file it has just
 * checked is this run's (#6739 BLIND F1, QA F1, as ruled). Returns the held lock `{ path, fd, dev, ino }`.
 */
function takeRecordLock(lockRoot, repo, head) {
  const path = join(lockRoot, recordLockName(repo, head));
  let fd;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (e) {
    if (e?.code === 'EEXIST')
      throw new DataError(`batch ${head} is already being recorded on this host, or its lock needs operator inspection: ${path} (remove it only once no record for this batch is running)`);
    throw new DataError(`cannot take the record lock ${path} (${errCode(e)}); refusing before any read or write`);
  }
  let identity;
  try { identity = fstatSync(fd); }
  catch (e) {
    try { closeSync(fd); } catch { /* the refusal below is what the operator needs */ }
    throw new DataError(`cannot identify the record lock ${path} just created (${errCode(e)}); left it in place for operator inspection; refusing before any read or write`);
  }
  const lock = { path, fd, dev: identity.dev, ino: identity.ino };
  try {
    // #6739 BLIND N2: writeFileSync on a descriptor writes until every byte is out (writeSync may write fewer).
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, host: hostname(), repo, head, startedAt: new Date().toISOString() })}\n`);
  } catch (e) {
    let cleanup = 'removed it';
    try { releaseRecordLock(lock); } catch (r) { cleanup = r.message; }
    throw new DataError(`cannot write the record lock ${path} (${errCode(e)}); ${cleanup}; refusing before any read or write`);
  }
  return lock;
}

/**
 * #6180: release a held record lock. Ruled by Bruce on #6739 (team chat #184704, option a): check, then delete, so the
 * lock's path stays occupied until this run's own file is removed and exclusion is never weakened. The file at the path
 * is deleted only when it is this run's (same device and inode, the descriptor still held); a file that is not (the
 * lock was removed and taken again during the run) is left in place and reported, and a missing one is reported.
 *
 * RESIDUAL (stated in scripts/merge-train.md, "The record lock"): between the identity check and the unlink, someone
 * else deleting this run's lock and creating a new one would have that new lock deleted. That needs a held lock removed
 * by hand mid-run, which merge-train.md forbids, inside a window of two system calls. Closing it needs an OS-managed
 * lock, a host dependency left to the project lead (the follow-up issue named in the PR).
 *
 * Every failure is a DataError naming the path and the error code (#6739 BLIND F3). The descriptor is closed in every case.
 */
function releaseRecordLock({ path, fd, dev, ino }) {
  try {
    let current;
    try { current = statSync(path); }
    catch (e) {
      if (e?.code === 'ENOENT') throw new DataError(`record lock ${path} was removed by someone else during the run`);
      throw new DataError(`cannot check the record lock ${path} (${errCode(e)}); left it in place: remove it once no record for this batch is running`);
    }
    if (current.dev !== dev || current.ino !== ino)
      throw new DataError(`record lock ownership changed during the run; left ${path} in place for operator inspection`);
    try { unlinkSync(path); }
    catch (e) { throw new DataError(`cannot remove the record lock ${path} (${errCode(e)}); remove it once no record for this batch is running`); }
  } finally {
    try { closeSync(fd); } catch { /* the descriptor is this process's own; the lock state is what was reported */ }
  }
}

/**
 * #6180: run `fn` while holding the batch's record lock. Released after `fn` on success and on every thrown error. A
 * failed run keeps its own error, and a release problem is added on stderr; after a successful run a release problem is
 * a stderr warning saying the recording completed, and the result is still returned, so the operator still gets the
 * finish commands (#6739 BLIND F3).
 */
export function withRecordLock(recordLockRoot, repo, head, fn) {
  const lock = takeRecordLock(recordLockRoot, repo, head);
  let result;
  try { result = fn(); }
  catch (e) {
    try { releaseRecordLock(lock); }
    catch (r) { process.stderr.write(`record lock: ${r.message}\n`); }
    throw e;
  }
  try { releaseRecordLock(lock); }
  catch (r) { process.stderr.write(`recording completed, but ${r.message}\n`); }
  return result;
}

/** recordTrain's input check: the shape of a batch, before any lock or remote call. */
function assertRecordBatch(batch, repo) {
  const { head, prs, suite, wallSeconds, dropped, pushedAt, signature, mergeTasks, prHeads } = batch ?? {};
  if (!/^[0-9a-f]{40}$/.test(head ?? '') || !Array.isArray(prs) || !prs.length ||
      prs.some((n) => !Number.isSafeInteger(n) || n < 1) || new Set(prs).size !== prs.length ||
      suite !== 'PASS' || !Number.isFinite(wallSeconds) || wallSeconds < 0 || !Array.isArray(dropped) ||
      dropped.some((n) => !Number.isSafeInteger(n) || n < 1) || (!Number.isFinite(Date.parse(pushedAt ?? '')) || Date.parse(pushedAt) > Date.now()) ||
      typeof signature !== 'string' || !/^— \S[^\n]*$/.test(signature) || typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
      !mergeTasks || prs.some((n) => !/^(?:AT\d+(?:\.\d+)+|[a-f0-9]{32})$/.test(mergeTasks[n] ?? '')) ||
      !prHeads || prs.some((n) => !/^[0-9a-f]{40}$/.test(prHeads[n] ?? '')))
    throw new DataError('invalid batch result');
}

/**
 * Record one verified pushed batch. Reads the actual remote before the first write.
 *
 * #6180: the whole run holds the batch's host lock ({@link withRecordLock}), taken before the first remote read and
 * released after the last attempted write, on success and on every thrown error. A second record of the same repo and
 * head on this host refuses without reading or writing; a later run re-reads the history and posts only what is missing.
 * The `record` command takes the lock earlier still, before its identity and task reads, and calls the body directly.
 */
export function recordTrain(run, batch, repo = DEFAULT_REPO, { recordLockRoot = RECORD_LOCK_ROOT } = {}) {
  assertRecordBatch(batch, repo);
  return withRecordLock(recordLockRoot, repo, batch.head, () => recordUnderLock(run, repo, batch));
}

/** The body of {@link recordTrain}, run while the batch's record lock is held. */
function recordUnderLock(run, repo, { head, prs, suite, wallSeconds, dropped, pushedAt, mergeTasks, prHeads, signature }) {
  const comparison = runJson(run, 'gh', ['api', `repos/${repo}/compare/${head}...main`]).value;
  if (comparison.behind_by !== 0 || !['ahead', 'identical'].includes(comparison.status))
    throw new DataError('batch head is not proven pushed to main');
  for (const n of prs) {
    const pr = runJson(run, 'gh', ['api', `repos/${repo}/pulls/${n}`]).value;
    if (pr.head?.sha !== prHeads[n]) throw new DataError(`PR #${n} head does not match the batch`);
    if (pr.merged !== true || !/^[0-9a-f]{40}$/.test(pr.merge_commit_sha ?? '')) throw new DataError(`PR #${n} is not merged`);
    const relation = runJson(run, 'gh', ['api', `repos/${repo}/compare/${pr.merge_commit_sha}...${head}`]).value;
    if (relation.behind_by !== 0 || !['ahead', 'identical'].includes(relation.status))
      throw new DataError(`PR #${n} is not in this batch`);
  }
  // Read every comment page before writing; an unavailable page must never look like an empty one.
  const commentPath = (n) => `repos/${repo}/issues/${n}/comments`;
  const prior = new Map(prs.map((n) => [n, runJsonLines(run, 'gh', ['api', commentPath(n), '--paginate', '--jq', '.[] | {body, assoc: .author_association}']).flat()]));
  if ([...prior.values()].some((comments) => comments.some((c) => !c || typeof c.body !== 'string' || typeof c.assoc !== 'string')))
    throw new DataError('batch comment history malformed');
  const marker = `Merge train batch ${head}`;
  // Scan the chat backwards until a page holds this batch's announcement or a message older than the push.
  // The first call is the newest-page read with no cursor; each later call passes the previous page's prevBefore
  // as --before. Per `amalit team chat read --help` (read in CLI 0.67.0 and 1.1.1, both from before the rename to `amalit`), both kinds of read mark nothing and leave the
  // worktree's rendering cache alone, so the scan never moves the worker's read position. The CLI still sends the
  // worker session, so each read counts as activity. A newest page is not a read watermark either
  // (hrn:node:hadronmemory.com:hadron-server:findings:newest-chat-page-is-not-a-read-watermark).
  // A stale newest-page read (the CLI exits 5, or readState.suspectedStale is not false) fails the scan instead of
  // reading as "not announced", which would post the announcement a second time.
  let before = null;
  let announced = false;
  do {
    const args = ['team', 'chat', 'read', '--limit', '200', '--json'];
    if (before !== null) args.push('--before', String(before));
    const page = runJson(run, 'amalit', args).value;
    if (!Array.isArray(page.messages) || page.readState?.suspectedStale !== false || !Object.hasOwn(page, 'prevBefore') ||
        page.messages.some((m) => !m || typeof m.body !== 'string'))
      throw new DataError('batch chat history unavailable');
    if (page.messages.some((m) => m.body?.startsWith(marker))) announced = true;
    const times = page.messages.map((m) => Date.parse(m.at));
    if (times.some((n) => !Number.isFinite(n))) throw new DataError('batch chat time unavailable');
    const past = times.some((n) => n < Date.parse(pushedAt));
    const next = page.prevBefore ?? null;
    if (next !== null && (!Number.isSafeInteger(next) || next <= 0 || (before !== null && next >= before)))
      throw new DataError('batch chat pagination failed');
    before = announced || past ? null : next;
  } while (before !== null);
  const summary = `${marker}\nSuite: ${suite}; wall time: ${wallSeconds} seconds; dropped: ${dropped.length ? dropped.map((n) => `#${n}`).join(', ') : 'none'}.`;
  for (const n of prs) {
    // #6178: an editor may have turned the stored receipt's line endings into CRLF; normalise them for recognition only
    // (the stored comment is never rewritten), so the retry is recognised and no second receipt is posted.
    if (prior.get(n).some((c) => {
      const body = c.body.replace(/\r\n/g, '\n');
      return ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.assoc) && body.startsWith(`${marker}\n`) && /\n\n— \S[^\n]*$/.test(body);
    })) continue;
    const result = run('gh', ['api', commentPath(n), '--method', 'POST', '-f', `body=${summary}\n\n${signature}`]);
    if (result.code !== 0) throw new DataError(`comment on #${n} failed`);
  }
  if (!announced) {
    const line = `${marker}: ${prs.map((n) => `#${n}`).join(' ')}; suite ${suite}; ${wallSeconds}s; dropped ${dropped.length ? dropped.map((n) => `#${n}`).join(' ') : 'none'}`;
    if (run('amalit', ['team', 'chat', 'post', line]).code !== 0) throw new DataError('batch announcement failed');
  }
  const evidence = `https://github.com/${repo}/commit/${head}`;
  const finishCommands = prs.map((n) => `amalit team task finish ${mergeTasks[n]} --outcome delivered --summary ${head} --evidence ${evidence} --worked-from hrn:node:hadronmemory.com:merge-train-operator-system:tasks:run-a-merge-train`);
  return { head, prs, finishCommands };
}

// ---------------------------------------------------------------------------------------------------------------------
// Collection: the commands, through an injectable runner
// ---------------------------------------------------------------------------------------------------------------------

/**
 * #5976 item 4: settings every git of the train runs with, as command-line configuration (GIT_CONFIG_COUNT outranks every
 * file): a git directory a batch reached could otherwise name a command for git to run as the operator.
 */
export const TRAIN_GIT_CONFIG = [['core.fsmonitor', 'false'], ['core.untrackedCache', 'false']];
export function trainGitEnv(from = process.env) {
  const n = Number.parseInt(from.GIT_CONFIG_COUNT ?? '0', 10);
  const base = Number.isSafeInteger(n) && n > 0 ? n : 0;
  const env = { ...from, GIT_CONFIG_COUNT: String(base + TRAIN_GIT_CONFIG.length) };
  TRAIN_GIT_CONFIG.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${base + i}`] = k; env[`GIT_CONFIG_VALUE_${base + i}`] = v; });
  return env;
}

/** The default runner: run a command without a shell. Returns `{ code, stdout, stderr }`. */
export function spawnRunner(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(cmd === 'git' ? { env: trainGitEnv() } : {}) });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') };
}

class DataError extends Error {}

/**
 * #6208: `origin` must name the batch repository. Git fetches the base and each `refs/pull/<n>/head` from, and pushes the
 * batch to, `origin`, while GitHub is read through `--repo` / `batch.repo`; nothing else links the two (#6041). So every
 * fetch URL and every push URL (`remote.origin.pushurl` can differ, and several are all pushed to) must be a github.com
 * URL for the repository: https (userinfo allowed, never printed), scp-style ssh or `ssh://git@`, owner and name compared
 * without case. The repository's other name under the same owner counts too (#4534: GitHub redirects a renamed
 * repository); a former owner's name does not, because anyone can register it. A local path, `file://` mirror, other host, fork or anything unparsable is refused: a mirror origin is not
 * a supported configuration. `get-url` already applies `insteadOf` rewrites, so what is judged is what git will use.
 */
const GITHUB_URL_FORMS = [
  /^https:\/\/(?:[^/@\s]*@)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
];
/** `owner/name` (lower case) of a supported github.com URL, else null. */
export function githubRepoOfUrl(url) {
  for (const form of GITHUB_URL_FORMS) {
    const m = form.exec(url);
    if (m) return `${m[1]}/${m[2]}`.toLowerCase();
  }
  return null;
}
/**
 * What an error message may show of a refused URL. The URL's own text is shown in one of two shapes only:
 * - a supported github.com URL, as its normalized `github.com/<owner>/<name>`, so userinfo, query and port are gone;
 * - a plain local path, or `scheme://host`, optionally followed by `/path`: letters, digits, `.`, `-` in the host,
 *   `\w . / -` in the path, and no `@`, no `?`, no `#`, and no `:` after the scheme (so a `host:port` or a `user:token`
 *   pair is not plain).
 * The plain shape keeps the URL as written, so it can still carry a secret in a path segment or a host label
 * (`https://host/<token>/x.git`): it excludes the usual credential carriers (userinfo, query, fragment), not every
 * secret. Anything else, however it looks, is withheld: an unparsable URL can hold a secret anywhere (`https://user:token`).
 */
function describeUrl(url) {
  const repo = githubRepoOfUrl(url);
  if (repo) return `github.com/${repo}`;
  const plain = /^(?:[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]*)?\/[\w.\/-]*$/i.test(url) || /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(?:\/[\w.\/-]*)?$/i.test(url);
  return plain ? url.slice(0, 200) : '(not shown)';
}
const ACCEPTED_FORMS = 'accepted: https://github.com/<owner>/<name>, git@github.com:<owner>/<name>, ssh://git@github.com/<owner>/<name>';
/**
 * Refuse unless every fetch URL and every push URL of origin (as git resolves them, insteadOf applied) is a github.com URL
 * for repo. Throws a DataError naming the label, what describeUrl allows and repo; never a credential (#6208).
 */
export function assertOriginIsRepo(run, dir, repo) {
  if (typeof repo !== 'string' || repo === '') throw new DataError('the batch repository is not set; cannot check that origin names it');
  for (const [label, extra] of [['fetch', []], ['push', ['--push']]]) {
    const r = run('git', ['-C', dir, 'remote', 'get-url', '--all', ...extra, 'origin']);
    const urls = r.code === 0 ? r.stdout.split('\n').map((u) => u.replace(/\r$/, '')).filter((u) => u !== '') : [];
    if (urls.length === 0) throw new DataError(`origin ${label} URL could not be read (git remote get-url exited ${r.code}); origin does not name ${repo}`);
    for (const url of urls) {
      if (!isRepositoryUnderSameOwner(githubRepoOfUrl(url), repo)) {
        throw new DataError(`origin ${label} URL ${describeUrl(url)} does not name ${repo}; refusing before any fetch or push (origin must be the batch repository; ${ACCEPTED_FORMS})`);
      }
    }
  }
}

/** #5954: what a final exit 7 adds to its DATA_UNAVAILABLE detail, so the operator knows to run again. */
const exitNote = (code) => (code === TRANSPORT_EXIT ? ` (transport error after ${READ_TRIES} tries; run again)` : '');

/** #5954: `amalit`'s transport/unavailable exit code (`amalit agentic-usage`), the one code a read is retried on. */
export const TRANSPORT_EXIT = 7;
/** #5954: tries in all for a read that exits {@link TRANSPORT_EXIT}: the first and at most two more. */
export const READ_TRIES = 3;
/** #5954: the fixed wait before each retry. */
export const READ_RETRY_WAIT_MS = 2000;

/** Block for `ms` (the script is synchronous). */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * #5954 — `run`, with a command that exits {@link TRANSPORT_EXIT} run again after `wait(READ_RETRY_WAIT_MS)`, at most
 * {@link READ_TRIES} tries in all; the last answer is returned as it is, so a third 7 still fails the read with its exit
 * code. Every other code is returned at once. Safe only because every command `list` runs is a read (`gh api` GETs,
 * `amalit team task list`, `team events`, `team pr readiness`): a write must never go through this. `build` runs its
 * git commands (worktree, fetch, merge, abort) on the runner it was given, never on this wrapper; its two reads retry:
 * the `gh api pulls/<n>` head read (wrapped where it is made) and the readiness check, which calls `list`.
 */
export function retryingReads(run, wait = sleepSync) {
  return (cmd, args) => {
    let r = run(cmd, args);
    for (let tries = 1; r.code === TRANSPORT_EXIT && tries < READ_TRIES; tries += 1) {
      wait(READ_RETRY_WAIT_MS);
      r = run(cmd, args);
    }
    return r;
  };
}

function runJson(run, cmd, args, { allowCodes = [0] } = {}) {
  const r = run(cmd, args);
  if (!allowCodes.includes(r.code)) throw new DataError(`${cmd} ${args.slice(0, 4).join(' ')} exited ${r.code}${exitNote(r.code)}`);
  try {
    return { code: r.code, value: JSON.parse(r.stdout) };
  } catch {
    throw new DataError(`${cmd} ${args.slice(0, 4).join(' ')} printed no JSON`);
  }
}

/** `gh api … --jq '.[] | …'` prints one JSON value per line. */
function runJsonLines(run, cmd, args) {
  const r = run(cmd, args);
  if (r.code !== 0) throw new DataError(`${cmd} ${args.slice(0, 3).join(' ')} exited ${r.code}${exitNote(r.code)}`);
  try {
    return r.stdout.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    throw new DataError(`${cmd} ${args.slice(0, 3).join(' ')} printed a line that is not JSON`);
  }
}

/** The open PR numbers, drafts included (classify holds a draft; `list` leaves them out). */
export function openPulls(run, repo) {
  return runJsonLines(run, 'gh', ['api', `repos/${repo}/pulls?state=open&per_page=100`, '--paginate', '--jq', '.[] | {number, draft}']);
}

/** Gather the facts for one PR. A failed command becomes an error in `facts.errors`, never a silent pass. */
export function collect(run, repo, number, operator, now = Date.now()) {
  const url = `https://github.com/${repo}/pull/${number}`;
  const facts = { repo, number, url, operator: operator ?? null, now, errors: [] };
  const step = (what, fn) => {
    try { return fn(); } catch (e) {
      if (!(e instanceof DataError)) throw e;
      facts.errors.push(`${what}: ${e.message}`);
      return undefined;
    }
  };
  const page = (what, args) => {
    const v = step(what, () => runJson(run, 'amalit', ['team', 'task', 'list', ...args, '--limit', '200', '--json']).value);
    if (v?.hasMore) facts.errors.push(`${what}: more than 200 tasks`);
    return v?.tasks ?? [];
  };

  facts.pr = step('pull', () => runJson(run, 'gh', ['api', `repos/${repo}/pulls/${number}`, '--jq', '{draft, head: .head.sha, ref: .head.ref, state: .mergeable_state, prState: .state}']).value);
  const entries = step('files', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/pulls/${number}/files?per_page=100`, '--paginate', '--jq', '.[] | {f: .filename, p: .previous_filename, s: .status}']));
  facts.fileEntries = entries?.length;
  facts.comments = step('comments', () => runJsonLines(run, 'gh', ['api', `repos/${repo}/issues/${number}/comments?per_page=100`, '--paginate', '--jq', '.[] | {id, url: .html_url, assoc: .author_association, createdAt: .created_at, body}']));
  collectMigrations(run, repo, facts, entries ?? [], step);

  const byId = new Map();
  const urls = pullRequestUrls(repo, number);
  for (const u of urls) for (const t of [...page('tasks by reference', ['--ref', u, '--ref-kind', 'pull-request']), ...page('tasks by source', ['--source', u])]) byId.set(t.id, t);
  facts.tasks = [...byId.values()];

  facts.buildTasks = [];
  facts.excludedBuilds = [];
  const readFrozen = (t) => {
    const ev = step(`pr.frozen of ${t.handle}`, () => runJson(run, 'amalit', ['team', 'events', '--task', t.id, '--type', 'pr.frozen', '--newest', '--limit', '1', '--json']).value);
    if (ev !== undefined && !Array.isArray(ev?.events)) { facts.errors.push(`pr.frozen of ${t.handle}: no events array`); return null; } // #8484: as in record, a malformed reply is an error, not 'not frozen'
    const last = ev?.events?.[0];
    return last && urls.includes(last.payload?.pullRequest) ? last.payload : null;
  };
  const kept = [];
  let unreadableBuild = false;
  for (const { task: t, payload } of frozenBuildCandidates(byId, readFrozen)) {
    const candidacy = buildTaskCandidacy(t);
    if (candidacy.unreadable) { facts.errors.push(`build task: ${candidacy.unreadable}`); unreadableBuild = true; }
    if (candidacy.excluded) facts.excludedBuilds.push(t.handle ?? t.id);
    else kept.push({ task: t, payload });
  }
  // #9948: a replaced build that finished with another outcome leaves only on the task rows' proof; an unreadable row or a
  // failed children read keeps both candidates (and the read error holds the PR in any case).
  let replaced = [];
  if (!unreadableBuild) {
    try {
      replaced = replacedFinishedBuilds(kept, (t) => {
        // As `record` reads it: a reply without a tasks array, or with more than one page, is an unreadable read (fail closed),
        // never "no children". The error holds the PR; the throw keeps both candidates.
        const what = `children of the finished build ${t.handle}`;
        const v = step(what, () => runJson(run, 'amalit', ['team', 'task', 'list', '--parent', t.id, '--limit', '200', '--json']).value);
        if (v === undefined) throw new DataError(`${what} unreadable`); // `step` already recorded why
        if (!Array.isArray(v?.tasks) || v.hasMore !== false) {
          facts.errors.push(`${what}: the reply has no complete task list`);
          throw new DataError(`${what} unreadable`);
        }
        return v.tasks;
      });
    } catch (e) {
      if (!(e instanceof DataError)) throw e; // the read error is already in facts.errors, which holds the PR
    }
  }
  for (const { task: t, payload } of kept) {
    if (replaced.some((r) => r.task === t)) facts.excludedBuilds.push(t.handle ?? t.id);
    else facts.buildTasks.push({ id: t.id, handle: t.handle, frozenHead: payload.head });
  }

  if (facts.buildTasks.length === 1) {
    const build = facts.buildTasks[0];
    if (facts.pr?.head) {
      facts.readiness = step('readiness', () => {
        const r = runJson(run, 'amalit', ['team', 'pr', 'readiness', build.id, '--head', facts.pr.head, '--json'], { allowCodes: [0, 5] });
        return r.value?.error ? { ready: false, error: r.value.error.serverCode ?? r.value.error.message } : r.value;
      });
      const ready = step('pr.ready', () => runJson(run, 'amalit', ['team', 'events', '--task', build.id, '--type', 'pr.ready', '--newest', '--limit', '200', '--json']).value);
      facts.readyCalls = (ready?.events ?? []).filter((e) => e.type === 'pr.ready').map((e) => e.payload?.head).filter(Boolean);
    }
    facts.children = page('children of the build task', ['--parent', build.id]);
  }
  return facts;
}

/**
 * The migration facts `judgePreflight` needs: the sha256 of each present `migration.sql` the PR adds or changes, at the
 * PR head; the other paths under `prisma/migrations/` (unverifiable); and, when there is a migration, the migration
 * directories on main now and at each member receipt's SHA.
 */
function collectMigrations(run, repo, facts, entries, step) {
  facts.migrations = new Map();
  facts.unverifiable = [];
  facts.unreadableMigrations = [];
  for (const e of entries) {
    for (const path of [e.f, e.p]) {
      if (typeof path !== 'string' || !path.startsWith('prisma/migrations/')) continue;
      const m = MIGRATION_SQL.exec(path);
      if (m && path === e.f && e.s !== 'removed') facts.migrations.set(m[1], null);
      else if (!facts.unverifiable.includes(path)) facts.unverifiable.push(path);
    }
  }
  if (facts.migrations.size === 0) return;
  const head = facts.pr?.head;
  for (const dir of [...facts.migrations.keys()]) {
    const hash = head ? step(`sha256 of ${dir}`, () => {
      const r = runJson(run, 'gh', ['api', `repos/${repo}/contents/prisma/migrations/${dir}/migration.sql?ref=${head}`, '--jq', '{encoding, content}']).value;
      if (r?.encoding !== 'base64' || typeof r.content !== 'string') throw new DataError(`gh api contents of ${dir} gave no base64 content`);
      return createHash('sha256').update(Buffer.from(r.content.replace(/\s/g, ''), 'base64')).digest('hex');
    }) : undefined;
    if (hash) facts.migrations.set(dir, hash);
    else {
      // The PR is HELD DATA_UNAVAILABLE (the step recorded why), and the row still says it carries a migration (#5908 LOCAL F2).
      facts.migrations.delete(dir);
      facts.unreadableMigrations.push(dir);
      if (!head) facts.errors.push(`sha256 of ${dir}: no PR head`);
    }
  }
  const dirs = (ref) => {
    const r = runJson(run, 'gh', ['api', `repos/${repo}/git/trees/${ref}:prisma/migrations`, '--jq', '{truncated, dirs: [.tree[] | select(.type == "tree") | .path]}']).value;
    if (r?.truncated !== false || !Array.isArray(r.dirs)) throw new DataError(`gh api trees of ${ref} is truncated or unreadable`);
    return new Set(r.dirs);
  };
  facts.mainMigrations = step('migrations on main', () => dirs('main'));
  // Main as it stood at each of THIS PR's member receipts: the SHA its `Main:` line records, which must be on main now
  // (compare status behind or identical). A lookup that fails holds only its own receipt (judgePreflight reports it if
  // no other receipt holds), never the whole PR.
  facts.receiptTrees = new Map();
  facts.notOnMain = new Map();
  facts.mainDates = new Map();
  for (const c of facts.comments ?? []) {
    if (!TRUSTED_ASSOCIATIONS.has(c.assoc)) continue;
    const r = parseReceipt(c.body);
    if (!receiptIsFor(r, repo, facts.number) || !r.main) continue;
    if (facts.receiptTrees.has(r.main) || facts.notOnMain.has(r.main)) continue;
    try {
      // behind or identical: the merge base IS the `Main:` commit, so its committer date comes with the same read
      const cmp = runJson(run, 'gh', ['api', `repos/${repo}/compare/main...${r.main}`, '--jq', '{status, base: .merge_base_commit.sha, date: .merge_base_commit.commit.committer.date}']).value;
      const status = cmp?.status;
      if (status === 'ahead' || status === 'diverged') facts.notOnMain.set(r.main, status);
      else if ((status === 'behind' || status === 'identical') && cmp.base === r.main) {
        facts.receiptTrees.set(r.main, dirs(r.main));
        if (typeof cmp.date === 'string') facts.mainDates.set(r.main, cmp.date);
      }
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
    }
  }
}

/** `list`: one row per PR. */
export function list(rawRun, { repo = DEFAULT_REPO, prs = [], operator = null, now = Date.now(), wait = sleepSync } = {}) {
  const run = retryingReads(rawRun, wait);
  let numbers = prs;
  if (numbers.length === 0) numbers = openPulls(run, repo).filter((p) => !p.draft).map((p) => p.number);
  return numbers.map((n) => {
    const facts = collect(run, repo, n, operator, now);
    return { number: n, head: facts.pr?.head ?? null, mergeableState: facts.pr?.state ?? null, ...classify(facts) };
  });
}

function render(rows, plan) {
  const lines = [];
  for (const r of rows) {
    lines.push(`#${r.number}  ${r.status}  head ${short(r.head)}  ${r.mergeableState ?? '?'}  build ${r.build ?? '-'}  completion ${r.completion ?? '-'}  merge ${r.merge ?? '-'} ${r.priority ?? '-'}`);
    if (r.seats?.length) lines.push(`    seats: ${r.seats.map((x) => `${x.slot}=${x.verdict ?? x.state ?? '?'} (${x.task ?? 'no seat'}, ${x.counts ? 'counts' : 'does not count'})`).join('; ')}`);
    if (r.migration) lines.push(`    migration: preflight receipt ${r.receipt ?? 'none at this head'}`);
    for (const x of r.reasons) lines.push(`    HELD ${x.code}: ${x.detail}`);
  }
  const eligible = rows.filter((r) => r.status === 'ELIGIBLE').length;
  lines.push(`${eligible} ELIGIBLE, ${rows.length - eligible} HELD`);
  lines.push(`next train: ${plan.prs.length ? plan.prs.map((n) => `#${n}`).join(' ') : '(none)'}  (${plan.rule})`);
  lines.push(`blocked window: :${BLOCKED_WINDOW.fromMinute}-:${BLOCKED_WINDOW.toMinute}${inBlockedWindow() ? ' (NOW)' : ''}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// build (#5904): the batch, merged in a throwaway worktree
// ---------------------------------------------------------------------------------------------------------------------

/** Why `build` left a PR out of the batch. The rest of the batch continues. */
export const DROP = Object.freeze({
  /** `git merge` stopped on a conflict; the merge was aborted and the worktree is back at the commit before it. */
  CONFLICT: 'CONFLICT',
  /**
   * A live build only: `list`'s verdict for the PR, read again at build time, was not ELIGIBLE, or could not be read
   * (the detail then says `readiness unavailable: ...`). The detail names every HELD code with its detail, as `list`
   * prints them (#6651). A PR whose only code is MERGEABILITY_UNKNOWN is read again first, at most
   * {@link MERGEABILITY_REREADS} times. A historical build skips this check.
   */
  NOT_READY: 'NOT_READY',
  /** The fetched PR head is already an ancestor of the batch so far: merging it would add no commit. */
  ALREADY_INCLUDED: 'ALREADY_INCLUDED',
  /** `git fetch origin pull/<n>/head` failed (no such PR, or the fetch itself). */
  FETCH_FAILED: 'FETCH_FAILED',
  /** GitHub's PR record (head label and SHA, for the merge message) could not be read. */
  PR_UNREADABLE: 'PR_UNREADABLE',
  /** The fetched head is not the head the operator pinned (`<n>@<sha>`), or not the head GitHub reports for the PR. */
  HEAD_MOVED: 'HEAD_MOVED',
});

/**
 * #6651: how many more times `build` reads a PR's readiness when its only HELD code is MERGEABILITY_UNKNOWN (GitHub is
 * still computing `mergeable_state`), before it drops the PR. No other code is read again: DATA_UNAVAILABLE's failed
 * reads were already retried inside `list` ({@link retryingReads}), and it also covers holds a new read does not clear
 * (the file cap).
 */
export const MERGEABILITY_REREADS = 3;
/** #6651: the fixed wait before each of those re-reads. */
export const MERGEABILITY_REREAD_WAIT_MS = 5000;

/** #6651: a HELD row whose every reason is MERGEABILITY_UNKNOWN (and that has at least one). */
function onlyMergeabilityUnknown(row) {
  const reasons = row?.reasons;
  return row?.status !== 'ELIGIBLE' && Array.isArray(reasons) && reasons.length > 0 && reasons.every((x) => x?.code === HELD.MERGEABILITY_UNKNOWN);
}

/** #6651: the NOT_READY drop detail: every HELD code and its detail, in `list`'s order. */
function describeHolds(row) {
  if (!row) return 'readiness unavailable: the check returned no row for the PR';
  const reasons = Array.isArray(row.reasons) ? row.reasons : [];
  if (reasons.length === 0) return `not eligible at build time (status ${row.status ?? 'missing'}, no reason given)`;
  return `not eligible at build time: ${reasons.map((x) => `${x?.code ?? '?'}: ${x?.detail ?? '(no detail)'}`).join('; ')}`;
}

/**
 * The longest Unix socket path Postgres accepts: `sun_path` is 108 bytes with its NUL (UNIXSOCK_PATH_BUFLEN).
 * A longer TMPDIR fails the suites that start a private cluster under it (`restoreRefusal4118`, `eventKeyRebase4111`
 * through scripts/ops/privateCluster.ts) and the consent rendering test (run-a-merge-train, "A long path breaks Postgres").
 */
export const SOCKET_PATH_MAX_BYTES = 107;
/**
 * What `startPrivateCluster` puts after TMPDIR: `/pgc-<name>-XXXXXX/.s.PGSQL.<port>`, budgeted for a name of up to 12
 * characters (today's are 7: `src4111`, `dst4111`) and a five-digit port.
 */
const SOCKET_SUFFIX = `/pgc-${'n'.repeat(12)}-XXXXXX/.s.PGSQL.65535`;
/** The longest TMPDIR `build` accepts, in bytes (68). */
export const TMPDIR_MAX_BYTES = SOCKET_PATH_MAX_BYTES - Buffer.byteLength(SOCKET_SUFFIX);
/** What `build` built, written in the new worktree's own git dir (never in the merged tree) for `test` and `push`. */
export const BUILD_STATE_FILE = 'merge-train-build.json';

/** `<n>` or `<n>@<40-hex sha>`: a PR, and optionally the head the operator verified (a different fetched head drops it). */
export function parsePrSpec(s) {
  const m = /^([1-9]\d*)(?:@([0-9a-f]{40}))?$/.exec(s ?? '');
  if (!m) throw new UsageError(`not a PR: ${JSON.stringify(s)} (want <n> or <n>@<full sha>)`);
  return { number: Number(m[1]), head: m[2] ?? null };
}

/** Refuse a TMPDIR that is unset, relative, not a directory, or too long for the suite's Postgres sockets. */
export function checkTmpdir(dir) {
  if (typeof dir !== 'string' || dir === '') throw new DataError('TMPDIR is not set: set it to a short directory on disk (not /tmp\'s tmpfs) before build');
  if (!isAbsolute(dir)) throw new DataError(`TMPDIR ${dir} is not an absolute path`);
  let st;
  try { st = statSync(dir); } catch { throw new DataError(`TMPDIR ${dir} does not exist`); }
  if (!st.isDirectory()) throw new DataError(`TMPDIR ${dir} is not a directory`);
  let resolved;
  try { resolved = realpathSync(dir); } catch { throw new DataError(`TMPDIR ${dir} cannot be resolved`); }
  const bytes = Math.max(Buffer.byteLength(dir), Buffer.byteLength(resolved));
  if (bytes > TMPDIR_MAX_BYTES) {
    throw new DataError(`TMPDIR ${dir} is ${bytes} bytes; at most ${TMPDIR_MAX_BYTES} keep the test suite's Postgres socket path within ${SOCKET_PATH_MAX_BYTES} bytes`);
  }
  if (process.platform === 'linux') {
    let fsType;
    try { fsType = statfsSync(resolved).type; } catch { throw new DataError('cannot verify TMPDIR filesystem'); }
    if (fsType === 0x01021994 || fsType === 0x858458f6) throw new DataError('TMPDIR must be on disk, not tmpfs or ramfs');
  }
}

const firstLine = (s) => String(s ?? '').trim().split('\n')[0] || '(no output)';

/**
 * Run git in `dir`; throw a DataError naming `what` on a non-zero exit. Returns trimmed stdout. `where`, when given, is
 * appended as `; <where>` (#5958: a failure inside the scratch worktree names its path, as the merge errors already do).
 */
function gitOk(run, dir, args, what, where = null) {
  const r = run('git', ['-C', dir, ...args]);
  if (r.code !== 0) throw new DataError(`${what}: git ${args[0]} exited ${r.code}: ${firstLine(r.stderr)}${where ? `; ${where}` : ''}`);
  return r.stdout.trim();
}

/**
 * #5958: after a failed `git worktree add` of `worktree` (a directory this invocation just made with mkdtemp), remove it
 * only when that is provably safe: git does not list it as a worktree of `repoDir` AND it is empty, removed with
 * `rmdir`, which itself refuses a directory that is not empty. Anything else is preserved: a registered worktree, a
 * directory with content, or a state that could not be read. Returns the sentence the build's error carries.
 */
function settleFailedAdd(run, repoDir, worktree) {
  const q = shellQuote(worktree);
  const removeWt = `git -C ${shellQuote(repoDir)} worktree remove --force ${q}`;
  const keep = (why, how) => `left ${worktree} in place (${why}); this build created it and nothing else will remove it: ${how}`;
  // NUL-delimited (#6098 blind P2): a path with a newline, or one git would C-quote, still compares byte for byte.
  const list = run('git', ['-C', repoDir, 'worktree', 'list', '--porcelain', '-z']);
  if (list.code !== 0) return keep(`could not check whether git registered it: git worktree list exited ${list.code}`, `check \`git -C ${shellQuote(repoDir)} worktree list\`, then \`${removeWt}\` or \`rmdir ${q}\``);
  let real = worktree;
  try { real = realpathSync(worktree); } catch { /* compare the path as given */ }
  const listed = parseWorktreeListZ(list.stdout);
  if (listed === null) return keep('could not check whether git registered it: git worktree list gave an unreadable listing', `check \`git -C ${shellQuote(repoDir)} worktree list\`, then \`${removeWt}\` or \`rmdir ${q}\``);
  if (listed.includes(worktree) || listed.includes(real)) return keep('git registered it', `\`${removeWt}\``);
  let entries;
  try { entries = readdirSync(worktree); } catch (e) { return keep(`could not read it: ${e.code ?? 'error'}`, `\`rmdir ${q}\` once it is safe`); }
  if (entries.length !== 0) return keep('not empty', `inspect it, then \`rm -r ${q}\``);
  try { rmdirSync(worktree); } catch (e) { return keep(`could not remove it: ${e.code ?? 'error'}`, `\`rmdir ${q}\``); }
  return `removed the empty scratch directory ${worktree}`;
}

/**
 * The worktree paths in `git worktree list --porcelain -z` output, or null when the output is not that format (#6098
 * blind delta): records of NUL-terminated fields, each record ended by an empty field, each first field
 * `worktree <absolute path>` and no later field a `worktree` one (#6098 blind delta 2), at least one record (the main worktree). A listing git could only have truncated or
 * garbled is never read as "not registered"; the caller then keeps the directory.
 */
export function parseWorktreeListZ(out) {
  if (typeof out !== 'string' || !out.endsWith('\0\0')) return null;
  const records = out.slice(0, -2).split('\0\0');
  const paths = [];
  for (const rec of records) {
    const [first, ...rest] = rec.split('\0');
    if (!first.startsWith('worktree /') || first.length <= 'worktree /'.length) return null;
    // A later `worktree` field is a lost record separator: the record it starts would be read as part of this one.
    if (rest.some((f) => f === '' || f.startsWith('worktree'))) return null;
    paths.push(first.slice('worktree '.length));
  }
  return paths;
}

/** A POSIX shell word for `s`: single-quoted, each `'` written as `'\\''`, so a printed command can be pasted as is. */
export function shellQuote(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`;
}

/**
 * `build`: a NEW worktree (mkdtemp under TMPDIR, so never one it did not create) detached at fresh `origin/main` (or
 * `base`), then for each PR in order: fetch `pull/<n>/head`, check it is the head pinned and the head GitHub reports,
 * and `git merge --no-ff` it with `Merge pull request #<n> from <owner>/<head ref>`. A conflict is aborted and dropped;
 * any other git failure stops the build. It never pushes. Returns (and records in the worktree's git dir as
 * BUILD_STATE_FILE, the receipt `test` and `push` read) `{ repo, base, head, worktree, merged: [{number, head, ref,
 * commit}], dropped: [{number, reason, detail}], historical, diagnostic, builtAt }`:
 * - `base`: the commit the worktree started from (fresh `origin/main`, or `base` when given); `head`: the batch head.
 * - `merged[].commit`: the PR's merge commit, whose parents are checked to be exactly the batch before it and the PR head.
 * - `dropped[].reason`: one of DROP.
 * - `historical`: a replay on an explicit base with no readiness check (`--historical --base <commit> --no-push`).
 * - `diagnostic`: a bisect subset rebuilt by `merge-train-test.mjs`'s `makeDiagnosticRebuilder`, the one caller in the
 *   scripts that passes it; the command-line parser has no option for it.
 * `push` reads a build receipt with either flag set and refuses it, and `push` and `record` refuse a test result with
 * either set; `test` is the only command that accepts such a build. The rest of the contract is in scripts/merge-train.md.
 */
export function build(run, { repo = DEFAULT_REPO, repoDir = process.cwd(), tmpdir, base = null, prs = [], now = new Date(), operator = null, historical = false, diagnostic = false, wait = sleepSync, checkReady = (r, repoName, n, who) => list(r, { repo: repoName, prs: [n], operator: who })[0] } = {}) {
  if (historical && !base) throw new UsageError('historical build requires an explicit base');
  if (diagnostic && !base) throw new UsageError('diagnostic rebuild requires the original base');
  if (!historical && !diagnostic && base) throw new UsageError('--base is only allowed for a historical build');
  if (!historical && !operator) throw new UsageError('live build requires --operator');
  if (prs.length === 0 && !diagnostic) throw new UsageError('build needs at least one PR');
  checkTmpdir(tmpdir);
  assertOriginIsRepo(run, repoDir, repo);
  let baseSha;
  if (base) {
    baseSha = gitOk(run, repoDir, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], `base ${base} is not a commit here`);
  } else {
    gitOk(run, repoDir, ['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 'fetching origin main');
    baseSha = gitOk(run, repoDir, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], 'reading origin/main');
  }

  const worktree = mkdtempSync(join(tmpdir, 'mt-'));
  const add = run('git', ['-C', repoDir, 'worktree', 'add', '--detach', '--quiet', worktree, baseSha]);
  if (add.code !== 0) {
    throw new DataError(`adding the worktree ${worktree}: git worktree exited ${add.code}: ${firstLine(add.stderr)}; ${settleFailedAdd(run, repoDir, worktree)}`);
  }
  const wt = (args, what) => gitOk(run, worktree, args, what, `worktree ${worktree}`);

  const merged = [];
  const dropped = [];
  const drop = (number, reason, detail) => dropped.push({ number, reason, detail });
  for (const { number: n, head: pinned } of prs) {
    const fetch = run('git', ['-C', worktree, 'fetch', '--no-tags', '--quiet', 'origin', `refs/pull/${n}/head`]);
    if (fetch.code !== 0) { drop(n, DROP.FETCH_FAILED, `git fetch origin pull/${n}/head: ${firstLine(fetch.stderr)}`); continue; }
    const fetched = wt(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], `reading the fetched head of #${n}`);

    let info;
    try {
      // #5954: a read, so it retries an exit 7 like `list`'s reads (and the "after 3 tries" note is true); git never does.
      info = runJson(retryingReads(run, wait), 'gh', ['api', `repos/${repo}/pulls/${n}`, '--jq', '{label: .head.label, head: .head.sha}']).value;
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      drop(n, DROP.PR_UNREADABLE, e.message);
      continue;
    }
    if (typeof info?.label !== 'string' || !info.label.includes(':') || typeof info.head !== 'string') {
      drop(n, DROP.PR_UNREADABLE, `gh api pulls/${n} gave no head label and SHA`);
      continue;
    }
    if (pinned && fetched !== pinned) { drop(n, DROP.HEAD_MOVED, `pull/${n}/head is ${short(fetched)}, not the pinned ${short(pinned)}`); continue; }
    if (info.head !== fetched) { drop(n, DROP.HEAD_MOVED, `GitHub reports head ${short(info.head)}, pull/${n}/head fetched ${short(fetched)}`); continue; }

    if (!historical) {
      const read = () => { try { return { row: checkReady(run, repo, n, operator) }; } catch (e) { return { error: e }; } };
      // #6651: only a sole MERGEABILITY_UNKNOWN, at the fetched head, is read again; a moved head stops the wait.
      let r = read();
      let rereads = 0;
      while (!r.error && onlyMergeabilityUnknown(r.row) && r.row.head === fetched && rereads < MERGEABILITY_REREADS) {
        wait(MERGEABILITY_REREAD_WAIT_MS);
        rereads += 1;
        r = read();
      }
      // #7215: a re-read happens only when the first read was a sole MERGEABILITY_UNKNOWN, so the suffix says that, not
      // that the last hold was about mergeability.
      const after = rereads ? ` (after ${rereads} re-read${rereads === 1 ? '' : 's'}, first read ${HELD.MERGEABILITY_UNKNOWN}, ${MERGEABILITY_REREAD_WAIT_MS / 1000} s apart)` : '';
      if (r.error) { drop(n, DROP.NOT_READY, `readiness unavailable: ${r.error.message}${after}`); continue; }
      const ready = r.row;
      // #7215: the head is compared before the hold is judged, on the first read too: a PR whose head moved is HEAD_MOVED.
      if (ready?.head ? ready.head !== fetched : rereads > 0) { drop(n, DROP.HEAD_MOVED, `GitHub reports head ${short(ready?.head)}${rereads ? ' after the wait' : ''}, pull/${n}/head fetched ${short(fetched)}${after}`); continue; }
      if (ready?.status !== 'ELIGIBLE') { drop(n, DROP.NOT_READY, `${describeHolds(ready)}${after}`); continue; }
      if (ready.head !== fetched) { drop(n, DROP.HEAD_MOVED, 'readiness was checked at a different head'); continue; }
    }

    const ref = info.label.replace(':', '/');
    const before = wt(['rev-parse', 'HEAD'], 'reading HEAD');
    const ancestor = run('git', ['-C', worktree, 'merge-base', '--is-ancestor', fetched, before]);
    if (ancestor.code === 0) { drop(n, DROP.ALREADY_INCLUDED, 'PR head is already an ancestor of the batch'); continue; }
    if (ancestor.code !== 1) throw new DataError(`checking ancestry of #${n} failed (exit ${ancestor.code}); worktree ${worktree}`);
    const m = run('git', ['-C', worktree, 'merge', '--no-ff', '--no-edit', '-m', `Merge pull request #${n} from ${ref}`, fetched]);
    if (m.code === 0) {
      const commit = wt(['rev-parse', 'HEAD'], 'reading HEAD');
      const parents = wt(['show', '-s', '--format=%P', commit], `reading #${n}'s merge parents`).split(' ');
      if (parents.length !== 2 || parents[0] !== before || parents[1] !== fetched) {
        throw new DataError(`merge of #${n} did not create the expected merge commit; worktree ${worktree}`);
      }
      merged.push({ number: n, head: fetched, ref, commit });
      continue;
    }
    // MERGE_HEAD is necessary but not sufficient: a failed commit hook can leave it with no unresolved files.
    if (run('git', ['-C', worktree, 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD']).code !== 0) {
      throw new DataError(`git merge of #${n} failed without a conflict (exit ${m.code}): ${firstLine(m.stderr || m.stdout)}; worktree ${worktree}`);
    }
    const files = wt(['diff', '--name-only', '--diff-filter=U'], `listing #${n}'s conflicts`).split('\n').filter(Boolean);
    if (files.length === 0) throw new DataError(`git merge of #${n} failed without a conflict (exit ${m.code}): ${firstLine(m.stderr || m.stdout)}; worktree ${worktree}`);
    wt(['merge', '--abort'], `aborting #${n}'s merge`);
    if (wt(['rev-parse', 'HEAD'], 'reading HEAD') !== before || wt(['status', '--porcelain'], 'reading the worktree status') !== '') {
      throw new DataError(`aborting #${n}'s merge did not restore ${short(before)} cleanly; worktree ${worktree}`);
    }
    drop(n, DROP.CONFLICT, `conflicts in ${files.length ? files.join(', ') : '(no file listed)'}`);
  }

  const result = { repo, base: baseSha, head: wt(['rev-parse', 'HEAD'], 'reading HEAD'), worktree, merged, dropped, historical, diagnostic, builtAt: now.toISOString() };
  writeFileSync(join(wt(['rev-parse', '--absolute-git-dir'], 'reading the worktree git dir'), BUILD_STATE_FILE), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

function renderBuild(b) {
  const lines = [`worktree ${b.worktree}`, `base ${b.base}`, `batch head ${b.head}`, `historical: ${b.historical ? "yes (dry run only)" : "no"}`];
  lines.push(`merged: ${b.merged.length ? b.merged.map((m) => `#${m.number}`).join(' ') : '(none)'}`);
  if (b.dropped.length === 0) lines.push('dropped: (none)');
  for (const d of b.dropped) lines.push(`dropped: #${d.number} ${d.reason}: ${d.detail}`);
  lines.push('nothing was pushed');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, json: false, prs: [], specs: [], operator: null, repo: DEFAULT_REPO, base: null, historical: false, noPush: false, worktree: null, workers: null, testSlot: false, keepFailedClone: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') opts.json = true;
    else if (a === '--pr' && command === 'list') opts.prs.push(positiveInt(rest[++i], '--pr'));
    else if (a === '--operator') opts.operator = required(rest[++i], '--operator');
    else if (a === '--repo' && !['test', 'push'].includes(command)) opts.repo = required(rest[++i], '--repo');
    else if (command === 'record' && a === '--result') opts.result = required(rest[++i], '--result');
    else if (command === 'record' && a === '--signature') opts.signature = required(rest[++i], '--signature');
    else if (['test', 'push'].includes(command) && a === '--worktree') opts.worktree = required(rest[++i], '--worktree');
    else if (command === 'push' && ['--push', '--no-push', '--verify-only'].includes(a)) {
      if (opts.pushMode && opts.pushMode !== a) throw new UsageError('push modes are mutually exclusive');
      opts.pushMode = a;
    }
    else if (command === 'test' && a === '--workers') opts.workers = positiveInt(rest[++i], '--workers');
    else if (command === 'test' && a === '--test-slot') opts.testSlot = true;
    else if (command === 'test' && a === '--keep-failed-clone') opts.keepFailedClone = true;
    else if (command === 'build' && a === '--base') opts.base = required(rest[++i], '--base');
    else if (command === 'build' && a === '--no-push') opts.noPush = true;
    else if (command === 'build' && a === '--historical') opts.historical = true;
    else if (command === 'build' && a === '--push') throw new UsageError('build never pushes: push is its own command');
    else if (command === 'build' && !a.startsWith('--')) opts.specs.push(parsePrSpec(a));
    else throw new UsageError(`unknown argument: ${a}`);
  }
  if (command === 'build' && opts.specs.length === 0) throw new UsageError('build needs at least one PR');
  if (command === 'build' && opts.historical && (!opts.base || !opts.noPush)) throw new UsageError('--historical requires --base and --no-push');
  if (command === 'build' && !opts.historical && opts.base) throw new UsageError('--base is only allowed for a historical build');
  if (command === 'build' && !opts.historical && !opts.operator) throw new UsageError('live build requires --operator');
  if (['test', 'push'].includes(command) && !opts.worktree) throw new UsageError(`${command} requires --worktree`);
  return opts;
}

class UsageError extends Error {}
const required = (v, flag) => { if (!v || v.startsWith('--')) throw new UsageError(`${flag} needs a value`); return v; };
const positiveInt = (v, flag) => { if (!/^[1-9]\d*$/.test(v ?? '')) throw new UsageError(`${flag} needs a PR number`); return Number(v); };

const COMMANDS = {
  record: (run, opts, { recordLockRoot = RECORD_LOCK_ROOT } = {}) => {
    if (!opts.result || !opts.signature) throw new DataError('record requires --result and --signature');
    let result, receipt;
    try {
      result = JSON.parse(readFileSync(opts.result, 'utf8'));
      receipt = JSON.parse(readFileSync(join(dirname(opts.result), 'merge-train-push.json'), 'utf8'));
    } catch { throw new DataError('cannot read test result and push receipt'); }
    const batch = recordInputs(result, receipt, opts.signature);
    if (batch.repo !== opts.repo) throw new DataError('result repository does not match --repo');
    // #6182: the signature's shape needs no identity read, so a malformed one (a second line, say) is refused before any
    // external call; whether it names the bound worker is checked against the worker read below.
    const signature = /^— \[[^\]\r\n]+\]\(([^()\s]+)\) · \S[^\r\n]*$/.exec(opts.signature);
    if (!signature) throw new DataError('signature does not identify the bound worker');
    // #6180 (#6739 LOCAL F1, BLIND F2): the batch lock is taken here, before the first external read (the session,
    // worker and task reads below), and held through the last write. A record of a batch that is already being recorded
    // on this host refuses with no external call at all.
    return withRecordLock(recordLockRoot, batch.repo, batch.head, () => {
      const session = runJson(run, 'amalit', ['team', 'session', 'whoami', '--check', '--json']).value;
      if (session?.checked !== true || session?.active !== true || typeof session?.workerName !== 'string' || !session.workerName.trim() ||
          typeof session?.workerId !== 'string' || !session.workerId ||
          (opts.operator && opts.operator.toLowerCase() !== session.workerName.toLowerCase()))
        throw new DataError('bound operator session unavailable or mismatched');
      // #6179: the session supplies the worker ID; the server's worker read supplies
      // its canonical URN and portal URL. Do not derive identity from the display name.
      // #4534: a server writes `ama:` from the switch on, an older one `hrn:`; the train takes either.
      const worker = runJson(run, 'amalit', ['team', 'worker', 'get', session.workerId, '--json']).value;
      if (worker?.id !== session.workerId || typeof worker?.urn !== 'string' || !/^(?:ama|hrn):worker:/.test(worker.urn) ||
          typeof worker.portalUrl !== 'string' || signature[1] !== worker.portalUrl)
        throw new DataError('signature does not identify the bound worker');
      let target;
      try { target = new URL(worker.portalUrl); } catch { throw new DataError('bound worker URL unavailable'); }
      let path;
      try { path = decodeURIComponent(target.pathname); } catch { throw new DataError('bound worker URL unavailable'); }
      if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password || target.search || target.hash ||
          path !== `/app/u/${worker.urn}`)
        throw new DataError('bound worker URL does not match worker URN');
      batch.mergeTasks = Object.fromEntries(batch.prs.map((n) => [n, resolveRecordTask(run, batch.repo, n, batch.prHeads[n], session.workerName)]));
      assertRecordBatch(batch, batch.repo);
      return recordUnderLock(run, batch.repo, batch).finishCommands.join('\n');
    });
  },
  list: (run, opts) => {
    const rows = list(run, opts);
    const plan = planTrain(rows);
    return opts.json ? JSON.stringify({ rows, train: plan, blockedWindow: BLOCKED_WINDOW }, null, 2) : render(rows, plan);
  },
  build: (run, opts, { cwd, env, checkReady }) => {
    const b = build(run, { repo: opts.repo, repoDir: cwd, tmpdir: env.TMPDIR, base: opts.base, prs: opts.specs, operator: opts.operator, historical: opts.historical, checkReady });
    return opts.json ? JSON.stringify(b, null, 2) : renderBuild(b);
  },
};

export const USAGE = [
  'usage: node scripts/merge-train.mjs list --operator <worker name> [--pr <n>]... [--repo <owner/name>] [--json]',
  '       node scripts/merge-train.mjs push --worktree <absolute path> --operator <worker> [--push|--no-push|--verify-only]',
  `       TMPDIR=<short on-disk dir, at most ${TMPDIR_MAX_BYTES} bytes> node scripts/merge-train.mjs build <n>[@<full sha>]... --operator <worker> [--repo <owner/name>] [--json]\n       historical: build <n>... --historical --base <commit> --no-push`,
  '       node scripts/merge-train.mjs test --worktree <absolute path> [--operator <worker>] [--workers <1-12>] [--test-slot] [--keep-failed-clone]',
  '       node scripts/merge-train.mjs record --result <path> --signature <signed operator> [--repo <owner/name>]',
].join('\n');

export const HELP = [
  USAGE,
  '',
  'record reads the test result and merge-train-push.json in the same git directory, verifies the batch on main, posts the',
  'per-PR receipts and one batch message, then prints task-finish commands. --signature must be a single line',
  '— [name, role](worker portal URL) · model, linking to the current bound worker’s server-provided URL.',
  'record holds a lock in /run/lock for the repo and batch head for its whole run: a second record of the same batch on',
  'this host refuses while one runs. The lock covers ONE host; run record on the train host only.',
  '',
  'build and push refuse unless every origin fetch and push URL names the batch repository on github.com, by its current',
  'name or its other name under the same owner (hadron-server, amalit-server).',
  'Operator preconditions: the local checkout/test receipts are operator-controlled.',
  'Invoke the canonical script path. --verify-only checks an already-published batch and reconstructs its receipt without pushing.',
  '',
  'A migration PR boards only on a member PASS receipt for it whose hashes match the head. Main at the receipt is the',
  'SHA its "Main:" line records, which must be a full SHA on main now; a migration on main now and not at that SHA is',
  'HELD (PREFLIGHT_MAIN_MIGRATION). A receipt with no such line, or one whose SHA is not on main, is HELD',
  '(PREFLIGHT_MAIN_SHA_INVALID), and so is one whose SHA was committed after the receipt was posted. Whether a newer',
  'migration on main touches the same tables is the operator\'s call. Residual: the Main: line is what the receipt',
  'says; an edit that moves it to another main commit made before the receipt was posted is not detected.',
  '',
  'push judges a PR\'s readiness by that same list verdict, not by a rule of its own: before it pushes it reads each PR again through',
  'list and refuses unless the row is ELIGIBLE at the head that was tested, twice (the second time after its slow reads). Its other',
  'checks (the migration receipts, fresh main, the clock window) are separate.',

].join('\n');

/** Run the command line; returns the exit code. */
export function main(argv, { run = spawnRunner, out = console.log, err = console.error, cwd = process.cwd(), env = process.env, checkReady, recordLockRoot } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${e.message}\n${USAGE}`);
    return 2;
  }
  const command = COMMANDS[opts.command];
  if (opts.command === '--help' || opts.command === 'help') { out(HELP); return 0; }
  if (opts.command === 'push') {
    const args = [fileURLToPath(new URL('./merge-train-push.mjs', import.meta.url)), '--worktree', opts.worktree];
    if (opts.operator) args.push('--operator', opts.operator);
    args.push(opts.pushMode ?? '--no-push');
    const result = run(process.execPath, args);
    if (result.stdout) out(result.stdout.trimEnd());
    if (result.stderr) err(result.stderr.trimEnd());
    return result.code;
  }
  if (opts.command === 'test') {
    const args = [fileURLToPath(new URL('./merge-train-test.mjs', import.meta.url)), '--worktree', opts.worktree];
    if (opts.operator) args.push('--operator', opts.operator);
    if (opts.workers !== null) args.push('--workers', String(opts.workers));
    if (opts.testSlot) args.push('--test-slot');
    if (opts.keepFailedClone) args.push('--keep-failed-clone');
    const result = run(process.execPath, args);
    if (result.stdout) out(result.stdout.trimEnd());
    if (result.stderr) err(result.stderr.trimEnd());
    return result.code;
  }
  if (!command) { err(USAGE); return 2; }
  try {
    out(command(run, opts, { cwd, env, checkReady, recordLockRoot }));
    return 0;
  } catch (e) {
    if (!(e instanceof DataError)) throw e;
    err(e.message);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
