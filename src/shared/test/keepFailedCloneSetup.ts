/**
 * vitest setupFile (#8502): with AMALIT_TEST_KEEP_FAILED_CLONE=1, tell globalSetup's teardown which worker clone a failing
 * test file ran on (see keepFailedClone.ts). With the flag unset, or in serial mode (no clones), it registers nothing.
 *
 * Its hooks land on every test file's root suite. A failed test, or a failed file (a hook that threw, a collection error),
 * writes the marker; only the first one of the run is kept. Nothing here can fail a test: every write swallows its error.
 */
import { afterAll, beforeEach, expect } from 'vitest';
import { PARALLEL_DBS, testRunId, workerDbName } from './dbWorkers.js';
import { runGraphRoot } from './graphRoot.js';
import { keepFailedCloneEnabled, recordPoolFile, writeFailureMarker } from './keepFailedClone.js';

type Task = { result?: { state?: string }; tasks?: Task[] };
const failed = (t: Task | undefined): boolean => !!t && (t.result?.state === 'fail' || (t.tasks ?? []).some(failed));

if (PARALLEL_DBS && keepFailedCloneEnabled()) {
  try {
    const poolId = process.env.VITEST_POOL_ID ?? '1';
    const file = expect.getState().testPath;
    const root = runGraphRoot(testRunId());
    recordPoolFile(root, poolId, file);
    const mark = () => {
      try {
        writeFailureMarker(root, { datname: workerDbName(poolId), poolId, file: file ?? '(unknown file)' });
      } catch {
        // Diagnosis only.
      }
    };
    // eslint-disable-next-line no-empty-pattern
    beforeEach(({ onTestFailed }) => { onTestFailed(mark); });
    // Both hooks take a destructuring pattern first: vitest parses the first parameter for fixtures and refuses any other spelling.
    // eslint-disable-next-line no-empty-pattern
    afterAll(({}, suite) => { if (failed(suite as unknown as Task)) mark(); });
  } catch {
    // Diagnosis only.
  }
}
