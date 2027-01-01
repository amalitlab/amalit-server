/**
 * Starts a module's background jobs in their order (#7697 item 2). A job whose switch is off is named with its reason
 * (not in tests, where every job is off), and a job that throws at start refuses the server's start naming the job:
 * the bare error said neither which job nor which module.
 *
 * A job that already started keeps running when a later one fails: this function stops nothing. A failed start must
 * therefore end the process (the server's start refuses and exits); a caller that carries on after the throw runs
 * with some of the module's jobs started and the rest not. The original error stays on the wrapper as `cause`, and
 * its message is repeated in the wrapper's message.
 */
import type { ModuleJob } from '../../shared/lib/moduleManifest.js';

export async function startModuleJobs(
  moduleName: string,
  jobs: readonly ModuleJob[],
  log: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  for (const job of jobs) {
    try {
      const off = job.disabledReason();
      if (off !== null) {
        if (process.env.NODE_ENV !== 'test') log(`[jobs] ${moduleName}/${job.name} not started: ${off}`);
        continue;
      }
      await job.start();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${moduleName} job ${job.name} failed to start: ${reason}`, { cause: error });
    }
  }
}
