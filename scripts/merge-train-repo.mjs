/**
 * The repository the merge-train scripts work on, and the owner names a PR URL may carry (hadron-internal#147).
 *
 * The GitHub org `hadron-memory` was renamed to `amalitlab` on 2026-12-19. GitHub's API answers only under the new
 * name, but every task reference, task source and `pr.frozen` payload recorded before the rename names the old owner,
 * and a frozen payload cannot be rewritten. So a PR's tasks are looked up under every name its owner has had, and a
 * `pr.frozen` payload matches when it names the PR under any of them. `gh` calls keep the one name the caller gave.
 *
 * The repository itself becomes `amalitlab/amalit-server` (hadron-server#4534). The scripts work on both sides of that
 * rename: they read a PR URL, a preflight receipt, a merge-task title and `origin` under either name. DEFAULT_REPO stays
 * the old name until GitHub has the new one (which answers 404 before the rename); after it, GitHub redirects the old
 * name, `--repo amalitlab/amalit-server` works at once, and the default changes in a pull request of its own.
 */

export const DEFAULT_REPO = 'amalitlab/hadron-server';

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
