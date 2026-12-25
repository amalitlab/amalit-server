/**
 * #6153: the folder move split each directory of the old flat tree (`src/mcp`, `src/lib/runner`, `src/api/graphql/schema`,
 * `src/test`) over the folders: `src/modules/<name>/...`, `src/shared/...`, `src/composition/...` and `src/tools/gh/...`.
 * A source scan that used to read one such directory reads every copy of it through these helpers, so it covers the files
 * it covered before the move. Paths come from this file's own location, never from the working directory.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root: this file is `<root>/src/shared/test/layout.ts`. */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const isDir = (repoPath: string): boolean => existsSync(join(REPO_ROOT, repoPath)) && statSync(join(REPO_ROOT, repoPath)).isDirectory();

/** Every folder that holds source, repo-relative with forward slashes: the modules, then shared, composition and tools/gh. */
export function folderRoots(): string[] {
  const modules = readdirSync(join(REPO_ROOT, 'src', 'modules')).sort().map((name) => `src/modules/${name}`).filter(isDir);
  return [...modules, 'src/shared', 'src/composition', 'src/tools/gh'];
}

/**
 * Every existing copy of the old `src/<sub>` directory, repo-relative (`dirsOf('mcp')`, `dirsOf('lib/runner')`). Throws,
 * naming this helper, when no folder has one: a scan of nothing must not read as a clean scan.
 */
export function dirsOf(sub: string): string[] {
  const found = folderRoots().map((root) => `${root}/${sub}`).filter(isDir);
  if (found.length === 0) throw new Error(`src/shared/test/layout.ts: no folder has a ${sub} directory`);
  return found;
}

/** {@link dirsOf} as absolute paths. */
export const absDirsOf = (sub: string): string[] => dirsOf(sub).map((dir) => join(REPO_ROOT, dir));

/** Matches a repo-relative path under a folder's `test/` directory (the old `src/test/`). */
export const IN_TEST_DIR = /^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//;

const walkSrc = (dir: string): string[] => readdirSync(join(REPO_ROOT, dir)).flatMap((name) => {
  if (name === 'node_modules' || name === 'generated') return [];
  const rel = `${dir}/${name}`;
  return statSync(join(REPO_ROOT, rel)).isDirectory() ? walkSrc(rel) : [rel];
});

/**
 * #6160: every file under `src/` whose repo-relative path ends in `/<suffix>` (`'teamAttentionPage.ts'`,
 * `'taskIntegrations/untracked.ts'`), in any folder. A guard that a retired file stays gone asks this, so the file
 * cannot come back in a module the guard never looked in. An empty answer is the guard passing, so the walk itself
 * throws, naming this helper, if it reads no files at all.
 */
export function sourceFilesEndingWith(suffix: string): string[] {
  const all = walkSrc('src');
  if (all.length === 0) throw new Error('src/shared/test/layout.ts: the walk of src/ read no files');
  return all.filter((rel) => rel.endsWith(`/${suffix}`));
}
