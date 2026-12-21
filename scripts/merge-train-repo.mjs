/**
 * The repository the merge-train scripts work on, and the owner names a PR URL may carry (hadron-internal#147).
 *
 * The GitHub org `hadron-memory` was renamed to `amalitlab` on 2026-12-19. GitHub's API answers only under the new
 * name, but every task reference, task source and `pr.frozen` payload recorded before the rename names the old owner,
 * and a frozen payload cannot be rewritten. So a PR's tasks are looked up under every name its owner has had, and a
 * `pr.frozen` payload matches when it names the PR under any of them. `gh` calls keep the one name the caller gave.
 */

export const DEFAULT_REPO = 'amalitlab/hadron-server';

/** Earlier names of a GitHub owner, keyed by its current name (lower case). */
export const FORMER_OWNERS = Object.freeze({ amalitlab: Object.freeze(['hadron-memory']) });

/** Every name `owner` answers to: `owner` itself first (as given), then its other names, current before former. */
export function ownerNames(owner) {
  const given = String(owner);
  const o = given.toLowerCase();
  for (const [current, former] of Object.entries(FORMER_OWNERS)) {
    if (o === current || former.includes(o)) return [given, ...[current, ...former].filter((n) => n !== o)];
  }
  return [given];
}

/**
 * The URLs PR `number` of `repo` (`owner/name`) may be recorded under: the one `repo` names first, then one for each
 * other name of its owner. Every lookup by PR URL reads all of them; a `pr.frozen` payload matches if it names any of them.
 */
export function pullRequestUrls(repo, number) {
  const [owner, name] = String(repo).split('/');
  return ownerNames(owner).map((o) => `https://github.com/${o}/${name}/pull/${number}`);
}

/**
 * One row per task from rows read under several names of the owner (a task listed under both is one task). The key is the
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
