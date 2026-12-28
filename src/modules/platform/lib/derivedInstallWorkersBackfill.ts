/**
 * #8878 (#6382 W5): the one-time backfill of derived installs' Workers (plan 4.5). Stub: the tests' first commit; the build fills it.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';

export type DerivedInstallWorkersReport = { dryRun: boolean; made: Array<{ appId: string; agentId: string }> };

export async function backfillDerivedInstallWorkers(_db: PrismaClient, opts: { dryRun: boolean }): Promise<DerivedInstallWorkersReport> {
  return { dryRun: opts.dryRun, made: [] };
}
