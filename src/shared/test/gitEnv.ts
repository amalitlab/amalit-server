/**
 * The environment variables that make `git` act on a repository other than the one in its working directory (#6573).
 * A test that runs `git` in a temporary directory gets them from whoever started it: a pre-commit hook, a wrapper or a
 * worktree script exports `GIT_DIR`, and every fixture commit, staged file and `git config` then lands in the caller's
 * repository. Drop them from the environment a child process inherits. The identity (`GIT_AUTHOR_*`), the global config
 * switches (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`) and `GIT_CEILING_DIRECTORIES` stay: tests set those on purpose,
 * and none of them chooses a repository.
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
  // Config injected through the environment reaches the repository's own settings just as a `git config` write does.
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];
/** `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`: the numbered entries `GIT_CONFIG_COUNT` announces. */
const NUMBERED_CONFIG = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;
const chooses = (name: string): boolean => REPO_SELECTING_GIT_VARS.includes(name) || NUMBERED_CONFIG.test(name);

/** A copy of `env` without the variables that choose a repository. */
export function withoutCallerGitRepo(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !chooses(name)));
}

/** The same, in place: for the environment of this process, which every child it spawns inherits. */
export function isolateGitEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) if (chooses(name)) delete env[name];
}
