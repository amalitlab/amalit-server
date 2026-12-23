/**
 * The repository the merge-train scripts work on, and the owner names a PR URL may carry (hadron-internal#147).
 *
 * The GitHub org `hadron-memory` was renamed to `amalitlab` on 2026-12-19. GitHub's API answers only under the new
 * name, but every task reference, task source and `pr.frozen` payload recorded before the rename names the old owner,
 * and a frozen payload cannot be rewritten. So a PR's tasks are looked up under every name its owner has had, and a
 * `pr.frozen` payload matches when it names the PR under any of them. `gh` calls keep the one name the caller gave.
 *
 * The repository itself was renamed from `amalitlab/hadron-server` to `amalitlab/amalit-server` on 2026-12-21 (#4534), and
 * DEFAULT_REPO is the new name (#7594). What was recorded before keeps the old one, so the scripts read a PR URL, a
 * preflight receipt, a merge-task title and `origin` under either name; GitHub redirects the old name.
 */

export const DEFAULT_REPO = 'amalitlab/amalit-server';

/** Earlier names of a GitHub owner, keyed by its current name (lower case). */
export const FORMER_OWNERS = Object.freeze({ amalitlab: Object.freeze(['hadron-memory']) });

/**
 * Every full name one repository has had, newest first. Listed whole, not combined from owner and repository names, so
 * no lookup asks for a name that never existed (`hadron-memory/amalit-server`).
 */
export const REPOSITORY_HISTORY = Object.freeze([
  Object.freeze(['amalitlab/amalit-server', 'amalitlab/hadron-server', 'hadron-memory/hadron-server']),
]);

/** Every name `owner` answers to: `owner` itself first (as given), then its other names, current before former. */
export function ownerNames(owner) {
  const given = String(owner);
  const o = given.toLowerCase();
  for (const [current, former] of Object.entries(FORMER_OWNERS)) {
    if (o === current || former.includes(o)) return [given, ...[current, ...former].filter((n) => n !== o)];
  }
  return [given];
}

/** Every `owner/name` that `repo` answers to: `repo` itself first (as given), then its other names. */
export function repositoryFullNames(repo) {
  const given = String(repo);
  const history = REPOSITORY_HISTORY.find((names) => names.includes(given.toLowerCase()));
  if (history) return [given, ...history.filter((n) => n !== given.toLowerCase())];
  const [owner, name] = given.split('/');
  return ownerNames(owner).map((o) => `${o}/${name}`);
}

/** The names of `repo` without its owner, as receipts (`PR: <name>#<n>`) and merge-task titles write them. */
export function repositoryNames(repo) {
  return [...new Set(repositoryFullNames(repo).map((r) => r.split('/')[1]))];
}

/**
 * True when `candidate` (`owner/name`, or null) is `repo` or another name of it under the SAME owner, without case. For
 * where git fetches and pushes: the former org's name can be registered by anyone, so it never counts here.
 */
export function isRepositoryUnderSameOwner(candidate, repo) {
  if (typeof candidate !== 'string') return false;
  const owner = String(repo).split('/')[0].toLowerCase();
  const names = repositoryFullNames(repo).map((r) => r.toLowerCase()).filter((r) => r.split('/')[0] === owner);
  return names.includes(candidate.toLowerCase());
}

/**
 * A pattern for a merge-task title, `<verb> <repository name>#<number>`, under every name of `repo`. `verbs` and `number`
 * are regular-expression source; without `number` any PR number matches.
 */
export function mergeTaskTitle(repo, { verbs = 'Merge', number = '\\d+' } = {}) {
  const names = repositoryNames(repo).map((n) => n.replace(/[.]/g, '\\.')).join('|');
  return new RegExp(`^(?:${verbs}) (?:${names})#${number}\\b`);
}

/**
 * The URLs PR `number` of `repo` (`owner/name`) may be recorded under: the one `repo` names first, then one for each
 * other name of the repository. Every lookup by PR URL reads all of them; a `pr.frozen` payload matches if it names any of them.
 */
export function pullRequestUrls(repo, number) {
  return repositoryFullNames(repo).map((r) => `https://github.com/${r}/pull/${number}`);
}

/**
 * One row per task from rows read under several names of the repository (a task listed under both is one task). The key is the
 * task id, as `merge-train.mjs` keys them; a row without a string id is refused, never merged with another keyless row.
 */
export function dedupeTasksById(rows) {
  const byId = new Map();
  for (const t of rows) {
    if (typeof t?.id !== 'string' || !t.id) throw new Error(`task row without an id: ${JSON.stringify(t)}`);
    byId.set(t.id, t);
  }
  return [...byId.values()];
}

/**
 * The end (exclusive) of the bracketed value that starts at `from`, brackets inside strings not counted; -1 if none, and
 * -2 when the scan would pass `limit` (the scan budget left, #7750 F2).
 */
function endOfValue(text, from, limit) {
  let depth = 0; let inString = false;
  const stop = Math.min(text.length, from + limit);
  for (let i = from; i < stop; i += 1) {
    const c = text[i];
    if (inString) { if (c === '\\') i += 1; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth += 1;
    else if ((c === ']' || c === '}') && (depth -= 1) === 0) return i + 1;
  }
  return stop < text.length ? -2 : -1;
}

/**
 * How many characters `jsonIn` may scan in all, over every line it tries (#7750 F2). Each try scans from its line to
 * where its brackets balance, so many lines that open a bracket and never close it made the search quadratic (20,000
 * such lines took about 2 s). A few such note lines before a payload of any size stay well inside the budget.
 */
export const jsonScanBudget = (length) => 8 * length + (1 << 20);

/**
 * The JSON in a command's output or a suite log (the operator scripts): the whole text, else the FIRST complete value
 * that starts a line with `[` or `{` and ends its line. So a note line before the payload may hold a bracket (#6498),
 * and a structured log line after it is not taken for it (#7672). `fits` says what shape the caller expects, so a log line
 * before the payload is skipped too. A literal `null`, no JSON, or none that fits throws a named error.
 */
export function jsonIn(s, fits = () => true) {
  const text = String(s);
  let v; let found = false;
  try { v = JSON.parse(text); found = v === null || fits(v); } catch {
    let budget = jsonScanBudget(text.length);
    for (const m of text.matchAll(/^[[{]/gm)) {
      const end = endOfValue(text, m.index, budget);
      if (end === -2) throw new Error(`no JSON in the answer within the scan budget (${text.length} characters, too many lines open a bracket they do not close)`);
      if (end > 0) budget -= end - m.index; else budget -= text.length - m.index;
      if (end < 0 || !/^[ \t\r]*(?:\n|$)/.test(text.slice(end))) continue; // a note such as "[1] a note"
      try { v = JSON.parse(text.slice(m.index, end)); } catch { continue; }
      if (fits(v)) { found = true; break; }
    }
  }
  if (!found) throw new Error('no JSON in the answer');
  if (v === null) throw new Error('the answer is null (an unbound session answers null: run from your bound worktree)');
  return v;
}

/** A list of task rows: every row an object with a string handle, so a one-line `[1]` before the payload is not taken for it (#7750 F4). */
const isTaskRows = (rows) => Array.isArray(rows) && rows.every((t) => t !== null && typeof t === 'object' && typeof t.handle === 'string');
/** The shapes the operator scripts ask `jsonIn` for: a task list, one task, a readiness answer. */
export const isTaskList = (x) => isTaskRows(x) || isTaskRows(x?.tasks) || isTaskRows(x?.items);
export const isTask = (x) => typeof x?.handle === 'string' && typeof x?.status === 'string';
export const isReadiness = (x) => x !== null && typeof x === 'object' && 'ready' in x;

/** Where the operator scripts' state files live: $TRAIN_HOME, default /var/tmp/mt. */
export const trainHome = (env) => env.TRAIN_HOME ?? '/var/tmp/mt';

/** A name usable as a file-name component and an argument: no path separator, no leading dash. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
