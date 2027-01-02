/**
 * amalit-server#9907, slice B: the loop that takes support's sign-in removals into effect once their notice period has
 * passed (`processDueSignInRemovals`). Serial in one process; safe beside another replica, because each request is claimed
 * FOR UPDATE SKIP LOCKED and ends at most once (the terminal row's unique index).
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';
import { processDueSignInRemovals } from '../lib/signIns/signInRemoval.js';

/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const SIGN_IN_REMOVAL_JOB = 'sign-in-removal';

/** Serial, restart-safe schedule. Stop cancels the timer and drains the active run. */
export function startSignInRemovalLoop(
  db: PrismaClient,
  options: { intervalMs?: number; initialDelayMs?: number } = {},
): { stop: () => Promise<void> } {
  const intervalMs = options.intervalMs ?? 5 * 60 * 1000;
  const delay = options.initialDelayMs ?? 60 * 1000;
  let stopped = false;
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout;
  const tick = () => {
    if (stopped) return;
    running = runJobPass(SIGN_IN_REMOVAL_JOB, () => processDueSignInRemovals(db), { didWork: (n) => n > 0 })
      .then(() => undefined, (err) => { console.error('[sign-in-removal] pass failed:', err); })
      .finally(() => {
        running = null;
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  timer = setTimeout(tick, delay);
  return { stop: async () => { stopped = true; clearTimeout(timer); await running; } };
}
