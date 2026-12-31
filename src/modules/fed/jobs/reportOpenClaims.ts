/**
 * amalit-server#8927 (S3b) — reports the open claims to the registry: at boot and every minute, under a sweep lock so one host runs it.
 *
 * A claim row is left by a sign-up or rename whose report did not happen (a crash, a lost answer, the registry down). A row younger than
 * 15 seconds is skipped (Choice, not in the plan): its sign-up is about to report by itself. Oldest first, at most 100 a run; each
 * claim has its own transactions, so one failing claim does not stop the others. A claim given up (`stuck_at` set) is the admin's.
 *
 * Run one pass by hand:
 *   pnpm tsx scripts/jobs/reportOpenClaims.ts
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { refuseDirectRun } from '../../../shared/jobs/isProcessEntry.js';
import { withSweepLock, type SweepLockResult } from '../../../shared/lib/sweepLock.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';
import { reportOpenClaim, type OpenClaimResult } from '../lib/reportOpenClaim.js';

export const REPORT_OPEN_CLAIMS_INTERVAL_MS = 60 * 1000;
export const REPORT_OPEN_CLAIMS_LOCK = 'registry-open-claims';
export const REPORT_OPEN_CLAIMS_MIN_AGE_MS = 15 * 1000;
export const REPORT_OPEN_CLAIMS_BATCH = 100;

/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const REPORT_OPEN_CLAIMS_JOB = 'report-open-claims';

export type OpenClaimsRun = Partial<Record<OpenClaimResult, number>>;

async function runPass(db: PrismaClient, now: Date): Promise<OpenClaimsRun> {
  const claims = await db.registryClaim.findMany({
    where: { stuckAt: null, createdAt: { lt: new Date(now.getTime() - REPORT_OPEN_CLAIMS_MIN_AGE_MS) } },
    orderBy: { createdAt: 'asc' },
    take: REPORT_OPEN_CLAIMS_BATCH,
  });
  const done: OpenClaimsRun = {};
  for (const claim of claims) {
    let result: OpenClaimResult;
    try {
      result = await reportOpenClaim(db, claim);
    } catch (error) {
      // The code only: the claim's row holds a reservation token.
      console.error('[report-open-claims] a claim failed', { code: (error as { code?: unknown } | null)?.code ?? 'UNKNOWN' });
      continue;
    }
    done[result] = (done[result] ?? 0) + 1;
  }
  return done;
}

export function reportOpenClaims(db: PrismaClient, now = new Date()): Promise<SweepLockResult<OpenClaimsRun>> {
  return withSweepLock(REPORT_OPEN_CLAIMS_LOCK, () => runPass(db, now));
}

export function startReportOpenClaimsLoop(db: PrismaClient): void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runJobPass(REPORT_OPEN_CLAIMS_JOB, () => reportOpenClaims(db), {
        lockHeld: (result) => !result.ran,
        didWork: (result) => result.ran && Object.keys(result.value).length > 0,
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      console.error('[report-open-claims] failed', { code: typeof code === 'string' ? code : 'UNKNOWN' });
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(run, REPORT_OPEN_CLAIMS_INTERVAL_MS).unref();
}

refuseDirectRun(import.meta.url, 'scripts/jobs/reportOpenClaims.ts');
