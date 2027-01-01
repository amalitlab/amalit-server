/**
 * Which modules' test fillers a test file gets (hadron-server#6897, slice 33 of the #6153 remainder epic).
 *
 * `AMALIT_TEST_FILLERS` chooses, and only the auth+core CI lane sets it (D9):
 *
 * | Value | Level |
 * |---|---|
 * | unset, `all` | `all`: every module's fillers, as every test has had them so far. The default. |
 * | `core` | `core` for every test: `auth` and `core` fill what they provide, and the memory-only answers stand in for the slots a module above `core` fills |
 * | `folder` | `core` for a test under `src/modules/auth` or `src/modules/core`, `all` for any other test |
 *
 * `folder` is meant to become the default when the lane's count of failing tests is 0; until then the full level stays
 * the default, because `core`'s tests run today against `platform`'s real fillers and some of them test exactly that.
 */

/** `core` is `auth` and `core`'s own fillers and the memory-only answers; `all` adds every module above. */
export type FillerLevel = 'core' | 'all';

/** The folders whose tests the `folder` mode runs at the `core` level. */
const CORE_LEVEL_FOLDER = /(?:^|\/)src\/modules\/(?:auth|core)\//;

/**
 * The level for one test file. An unknown value is refused, never read as `all`: a lane that misspells the variable
 * must not pass by running the full level. The same holds for `folder` without a `testPath`.
 */
export function fillerLevelOf(mode: string | undefined, testPath: string | undefined): FillerLevel {
  if (mode === undefined || mode === '' || mode === 'all') return 'all';
  if (mode === 'core') return 'core';
  if (mode === 'folder') {
    // The setup reads the path from vitest while a setup file runs. Without one, every test would get the `all` level and
    // the lane would pass without running at the `core` level: refuse it instead (#7661).
    if (testPath === undefined || testPath === '') {
      throw new Error("AMALIT_TEST_FILLERS=folder needs the test file's path, and vitest gave the setup no testPath.");
    }
    return CORE_LEVEL_FOLDER.test(testPath.split('\\').join('/')) ? 'core' : 'all';
  }
  throw new Error(`AMALIT_TEST_FILLERS=${mode} is not one of: all, core, folder.`);
}
