/**
 * #6011: a Vitest reporter that records how many unhandled errors the run caught. Vitest's JSON report has no such field
 * (a test can pass while a thrown exception it scheduled escapes, and the run still exits 1), so the merge-train runner
 * loads this beside the JSON reporter and reads the file named by AMALIT_TRAIN_UNHANDLED_FILE. No file means the run did
 * not finish reporting, which the runner treats as an error, never as a pass.
 *
 * #6482: it also writes the run's progress to the file named by AMALIT_TRAIN_PROGRESS_FILE while the suite runs: the files
 * the run set out to do, how many finished, how many test results came in, and the files still open. The runner reads it
 * to show the operator that the run moves and to tell a stalled run from a slow one. The batch writes this file (in the
 * run directory it can already write), so the runner reads it as a file the batch made and only ever lets it keep a run
 * alive for longer; it can never make a result a pass.
 */
import { renameSync, writeFileSync } from 'node:fs';

/** At most one write a second for test results; a file finishing always writes. */
const RESULT_WRITE_INTERVAL_MS = 1000;

export default class UnhandledErrorReporter {
  open = new Set();
  running = new Set();
  total = 0;
  finished = 0;
  tests = 0;
  lastWrite = 0;

  writeProgress() {
    const path = process.env.AMALIT_TRAIN_PROGRESS_FILE;
    if (!path) return;
    this.lastWrite = Date.now();
    try {
      const temporary = `${path}.${process.pid}`;
      writeFileSync(temporary, JSON.stringify({ version: 1, total: this.total, finished: this.finished, tests: this.tests, open: [...this.open], running: [...this.running], updatedAt: this.lastWrite }));
      renameSync(temporary, path);
    } catch { /* progress is for the operator's eyes; a failed write must not fail the run */ }
  }

  onTestRunStart(specifications) {
    this.open = new Set((specifications ?? []).map((s) => s.moduleId).filter((id) => typeof id === 'string'));
    this.total = this.open.size;
    this.finished = 0;
    this.tests = 0;
    this.writeProgress();
  }

  onTestModuleStart(testModule) {
    if (this.open.has(testModule?.moduleId)) this.running.add(testModule.moduleId);
    this.writeProgress();
  }

  onTestCaseResult() {
    this.tests += 1;
    if (Date.now() - this.lastWrite >= RESULT_WRITE_INTERVAL_MS) this.writeProgress();
  }

  onTestModuleEnd(testModule) {
    this.running.delete(testModule?.moduleId);
    if (this.open.delete(testModule?.moduleId)) this.finished += 1;
    this.writeProgress();
  }

  onTestRunEnd(_modules, unhandledErrors) {
    const path = process.env.AMALIT_TRAIN_UNHANDLED_FILE;
    if (!path) return;
    writeFileSync(path, JSON.stringify({ version: 1, unhandledErrors: Array.isArray(unhandledErrors) ? unhandledErrors.length : -1 }));
  }
}
