/**
 * A vitest setup file (#6573): runs in each test worker ahead of the test file and drops the variables that choose a
 * git repository (`GIT_DIR` and the rest, `gitEnv.ts`) from the worker's environment. A test that runs `git` in a temp
 * directory, directly or through a script it spawns, then acts on that directory whatever the caller exported. A test
 * that wants one of them sets it for itself (`vi.stubEnv`, or the `env` of its own spawn).
 */
import { isolateGitEnv } from './gitEnv.js';

isolateGitEnv();
