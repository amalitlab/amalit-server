/**
 * Starts a module's background jobs in their order (#7697 item 2). A job whose switch is off is named with its reason
 * (not in tests, where every job is off), and a job that throws at start refuses the server's start naming the job:
 * the bare error said neither which job nor which module.
 */
import type { ModuleJob } from '../../shared/lib/moduleManifest.js';

export async function startModuleJobs(
  moduleName: string,
  jobs: readonly ModuleJob[],
  log: (line: string) => void = (line) => console.log(line),
): Promise<void> {
  for (const job of jobs) {
    const off = job.disabledReason();
    if (off !== null) {
      if (process.env.NODE_ENV !== 'test') log(`[jobs] ${moduleName}/${job.name} not started: ${off}`);
      continue;
    }
    try {
      await job.start();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${moduleName} job ${job.name} failed to start: ${reason}`, { cause: error });
    }
  }
}
