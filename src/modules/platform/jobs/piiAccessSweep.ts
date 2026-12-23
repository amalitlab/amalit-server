/**
 * #6321: the hourly sweep that deletes personal-data access records older than 13 months
 * (`src/modules/platform/lib/piiAccess/purge.ts`). Bounded per tick; a backlog drains over later ticks.
 *
 * Off when `DISABLE_PII_ACCESS_SWEEP=true` or `NODE_ENV=test`; a disabled sweep is logged at boot. A failure logs a fixed tag
 * and the database error code only, and the next tick retries.
 *
 * Run one tick by hand:
 *   pnpm tsx scripts/jobs/piiAccessSweep.ts
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { refuseDirectRun } from '../../../shared/jobs/isProcessEntry.js';
import { safeErrorCode } from '../../../shared/lib/safeErrorCode.js';
import { purgeExpiredPiiAccessRecords } from '../lib/piiAccess/purge.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

/** Why the loop does not start in this environment, or null when it does. */
export function piiAccessSweepDisabledReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV === 'test') return 'NODE_ENV=test';
  if (env.DISABLE_PII_ACCESS_SWEEP === 'true') return 'DISABLE_PII_ACCESS_SWEEP';
  return null;
}

/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const PII_ACCESS_SWEEP_JOB = 'pii-access-sweep';

/** Start the hourly loop (first tick after 60 s; ticks never overlap). */
export function startPiiAccessSweepLoop(
  db: PrismaClient,
  { intervalMs = 3_600_000, initialDelayMs = 60_000, purge = purgeExpiredPiiAccessRecords }: { intervalMs?: number; initialDelayMs?: number; purge?: (db: PrismaClient) => Promise<number> } = {},
): { stop: () => void } {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const purged = await runJobPass(PII_ACCESS_SWEEP_JOB, () => purge(db));
      if (purged > 0) console.log(`pii_access_sweep.purged records=${purged}`);
    } catch (err) {
      console.error('pii_access_sweep.purge_failed', { code: safeErrorCode(err) });
    } finally {
      running = false;
    }
  };
  let interval: NodeJS.Timeout | undefined;
  const initial = setTimeout(() => {
    void run();
    interval = setInterval(() => void run(), intervalMs);
    interval.unref();
  }, initialDelayMs);
  initial.unref();
  return { stop: () => { clearTimeout(initial); clearInterval(interval); } };
}

refuseDirectRun(import.meta.url, 'scripts/jobs/piiAccessSweep.ts');
