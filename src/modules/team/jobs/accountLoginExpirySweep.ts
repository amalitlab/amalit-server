/**
 * #6309 (cor:agt:140:06, Proposed) — the login expiry sweep. Every 5 minutes it judges each stored `loginExpiresAt`
 * that is within 24 hours and not yet fully warned, so a host that stops reporting still gets both warnings from its
 * last stored expiry. A report judges its own login at once; this pass and a report that land together post once (the
 * claim is taken in the post's own transaction).
 *
 * Off under NODE_ENV=test (tests drive `accountLoginSweepTick`) and when DISABLE_ACCOUNT_LOGIN_EXPIRY_SWEEP=true.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { sweepAccountLogins } from '../lib/accountLogin/accountLogin.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

export function accountLoginSweepTick(db: PrismaClient, now = new Date()) {
  return sweepAccountLogins(db, now);
}

/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const ACCOUNT_LOGIN_EXPIRY_JOB = 'account-login-expiry';

/** Start the periodic loop (default 5 minutes). Returns the interval handle. */
export function startAccountLoginExpirySweepLoop(db: PrismaClient, opts: { intervalMs?: number } = {}): NodeJS.Timeout {
  const intervalMs = opts.intervalMs ?? 5 * 60_000;
  let running = false;
  const timer = setInterval(() => {
    // A pass slower than the interval is skipped rather than stacked.
    if (running) return;
    running = true;
    runJobPass(ACCOUNT_LOGIN_EXPIRY_JOB, () => accountLoginSweepTick(db))
      .catch((err) => console.error('[account-login-expiry] tick error:', err))
      .finally(() => { running = false; });
  }, intervalMs);
  timer.unref();
  return timer;
}
