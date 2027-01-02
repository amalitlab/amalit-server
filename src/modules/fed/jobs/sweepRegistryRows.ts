/**
 * amalit-server#8922 (S2a) — deletes pending links and used link ids past their expiry. amalit-server#8933 (S8b): empties a refused
 * attempt's receipt, chain and proven sign-in at its `expires_at` (the attempt itself stays, for the admin). Every five minutes, under a
 * sweep lock. Overlap-safe: each pass is two deletes of rows already expired.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';
import { withSweepLock, type SweepLockResult } from '../../../shared/lib/sweepLock.js';
import { sweepExpiredLinkProofs } from '../../auth/lib/registry/linkProof.js';

export const REGISTRY_ROW_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const REGISTRY_ROW_SWEEP_LOCK = 'registry-rows';

/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const REGISTRY_ROW_SWEEP_JOB = 'registry-row-sweep';

export interface SweptRegistryRows {
  pendingLinks: number;
  usedLinkIds: number;
  refusedLinksEmptied: number;
  /** `auth`'s proof results past their five minutes (#10110 BLIND F1). */
  linkProofsDeleted: number;
}

async function sweep(db: PrismaClient): Promise<SweptRegistryRows> {
  const pendingLinks = await db.$executeRaw`
    DELETE FROM registry_pending_links WHERE expires_at < clock_timestamp() AT TIME ZONE 'UTC'`;
  const usedLinkIds = await db.$executeRaw`
    DELETE FROM registry_used_link_ids WHERE expires_at < clock_timestamp() AT TIME ZONE 'UTC'`;
  const refusedLinksEmptied = await db.$executeRaw`
    UPDATE registry_refused_links SET receipt = NULL, hops = NULL, proof_account_id = NULL
    WHERE expires_at < clock_timestamp() AT TIME ZONE 'UTC'
      AND (receipt IS NOT NULL OR hops IS NOT NULL OR proof_account_id IS NOT NULL)`;
  const linkProofsDeleted = await sweepExpiredLinkProofs(db);
  return { pendingLinks, usedLinkIds, refusedLinksEmptied, linkProofsDeleted };
}

export function runRegistryRowSweep(db: PrismaClient): Promise<SweepLockResult<SweptRegistryRows>> {
  return withSweepLock(REGISTRY_ROW_SWEEP_LOCK, () => sweep(db));
}

export function startRegistryRowSweepLoop(db: PrismaClient): void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runJobPass(REGISTRY_ROW_SWEEP_JOB, () => runRegistryRowSweep(db), {
        lockHeld: (result) => !result.ran,
        didWork: (result) => result.ran && result.value.pendingLinks + result.value.usedLinkIds + result.value.refusedLinksEmptied + result.value.linkProofsDeleted > 0,
      });
    } catch (error) {
      // The code only: a row here holds hashes of link secrets.
      const code = (error as { code?: unknown } | null)?.code;
      console.error('[registry-row-sweep] failed', { code: typeof code === 'string' ? code : 'UNKNOWN' });
    } finally {
      running = false;
    }
  };
  setTimeout(() => {
    void run();
    setInterval(run, REGISTRY_ROW_SWEEP_INTERVAL_MS).unref();
  }, 90 * 1000).unref();
}
