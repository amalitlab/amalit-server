/**
 * vitest setupFile (#8502): with AMALIT_TEST_KEEP_FAILED_CLONE=1, tell globalSetup's teardown which worker clone a failing
 * test file ran on (see keepFailedClone.ts). With the flag unset, or in serial mode (no clones), it registers nothing.
 *
 * Its hooks land on every test file's root suite. A failed test, or a failed file (a hook that threw), writes the marker
 * (a file that fails to import or collect may not reach these hooks, and is not kept; `onTestFailed` also fires for a
 * retried attempt that later passes, which costs one kept clone and nothing else); only the first one of the run is kept. Nothing here can fail a test: every write swallows its error.
 */
import { afterAll, beforeEach, expect } from 'vitest';
import { PARALLEL_DBS, testRunId, workerDbName } from './dbWorkers.js';
import { runGraphRoot } from './graphRoot.js';
import { keepFailedCloneEnabled, recordPoolFile, writeFailureMarker, writeFailureState } from './keepFailedClone.js';
import { snapshotVectorState } from './keepFailedCloneSnapshot.js';

type Task = { result?: { state?: string }; tasks?: Task[] };
const failed = (t: Task | undefined): boolean => !!t && (t.result?.state === 'fail' || (t.tasks ?? []).some(failed));

if (PARALLEL_DBS && keepFailedCloneEnabled()) {
  try {
    const poolId = process.env.VITEST_POOL_ID ?? '1';
    const file = expect.getState().testPath;
    const root = runGraphRoot(testRunId());
    recordPoolFile(root, poolId, file);
    // The first failure of the run writes the marker and then reads the clone's vector state, there and then: files that run
    // after it on this pool keep writing to the clone. Later failures write nothing and read nothing.
    const mark = async () => {
      try {
        if (writeFailureMarker(root, { datname: workerDbName(poolId), poolId, file: file ?? '(unknown file)' })) {
          writeFailureState(root, await snapshotVectorState());
        }
      } catch {
        // Diagnosis only.
      }
    };
    // eslint-disable-next-line no-empty-pattern
    beforeEach(({ onTestFailed }) => { onTestFailed(mark); });
    // Both hooks take a destructuring pattern first: vitest parses the first parameter for fixtures and refuses any other spelling.
    // eslint-disable-next-line no-empty-pattern
    // The promise is returned (awaited by vitest): a worker that exits first loses the failure-time state read.
    afterAll(async ({}, suite) => { if (failed(suite as unknown as Task)) await mark(); });
  } catch {
    // Diagnosis only.
  }
}
