/**
 * The environment variables that make `git` act on a repository other than the one in its working directory (#6573).
 * A test that runs `git` in a temporary directory gets them from whoever started it: a pre-commit hook, a wrapper or a
 * worktree script exports `GIT_DIR`, and every fixture commit, staged file and `git config` then lands in the caller's
 * repository. Drop them from the environment a child process inherits.
 *
 * What stays, on purpose: the identity (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`) and `GIT_CEILING_DIRECTORIES`, which tests set
 * for themselves; and everything that only reads configuration (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`,
 * `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`, `GIT_CONFIG_PARAMETERS`): none of them chooses a repository or writes one, and a run
 * may inject `safe.directory`, `protocol.file.allow` or credential settings that its fixtures need. The global config is
 * not pointed at `/dev/null` either: no test under `scripts/` runs `git config --global` or `--system`, and forcing it would
 * change the identity every other test's git sees. A denylist, not an allowlist, for the same reason: an allowlist of what
 * tests set would drop what a CI run injects on purpose. A variable git adds later that chooses a repository is added here.
 */
export const REPO_SELECTING_GIT_VARS: readonly string[] = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_QUARANTINE_PATH',
  'GIT_REPLACE_REF_BASE',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_INTERNAL_SUPER_PREFIX', // set by a superproject's `git submodule` for the git it runs in the submodule
];
const chooses = (name: string): boolean => REPO_SELECTING_GIT_VARS.includes(name);

/** A copy of `env` without the variables that choose a repository. */
export function withoutCallerGitRepo(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !chooses(name)));
}

/** The same, in place: for the environment of this process, which every child it spawns inherits. */
export function isolateGitEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) if (chooses(name)) delete env[name];
}
