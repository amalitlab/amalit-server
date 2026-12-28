/**
 * #8878 (#6382 W5; plan 4.5): the one-time backfill of the Workers of the derived installs that exist today, which no act made a
 * Worker for (1 in production, Hugo's receipt). A pair is an Agent a live organization App installs only by derivation (an import
 * edge from an Agent the App installs by row), read licence-free: the licence stays a read filter (B3, QAFP = a), so an unlicensed
 * install gets its Worker too, and the Worker doors hide it (`workerLicenceVisibility`).
 *
 * Each pair goes through W3's reconcile in its own transaction, which re-judges the witness and the pair's Workers under the install
 * and pair locks (QAFT = b): a pair that gained a Worker meanwhile is left alone, a race with an install makes no second one.
 * Idempotent; a dry run reads the same candidates and writes nothing.
 *
 *   pnpm admin:backfill-derived-install-workers --dry-run    # report only
 *   pnpm admin:backfill-derived-install-workers              # apply
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { listUnfilteredAppInstallations } from './appInstallations.js';
import { reconcileInstallWorkers } from './installWorkers.js';

export type DerivedInstallWorkersReport = {
  dryRun: boolean;
  /** The pairs given a Worker (with `dryRun`, the pairs that would be). */
  made: Array<{ appId: string; agentId: string }>;
};

const PAGE = 200;

export async function backfillDerivedInstallWorkers(db: PrismaClient, opts: { dryRun: boolean }): Promise<DerivedInstallWorkersReport> {
  const made: DerivedInstallWorkersReport['made'] = [];
  let after: string | undefined;
  for (;;) {
    const apps = await db.app.findMany({
      where: { organizationId: { not: null }, deletedAt: null, uninstalledAt: null, organization: { deletedAt: null } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });
    if (apps.length === 0) break;
    after = apps[apps.length - 1]!.id;
    const ids = apps.map((a) => a.id);
    const derived = (await listUnfilteredAppInstallations(db, ids)).filter((i) => i.installationKind === 'DERIVED');
    if (derived.length === 0) continue;
    const held = await db.worker.findMany({
      where: { appId: { in: ids }, agentId: { in: [...new Set(derived.map((i) => i.agentId))] }, retiredAt: null },
      select: { appId: true, agentId: true },
    });
    const has = new Set(held.map((w) => `${w.appId}:${w.agentId}`));
    for (const i of derived.sort((x, y) => x.appId.localeCompare(y.appId) || x.agentId.localeCompare(y.agentId))) {
      if (has.has(`${i.appId}:${i.agentId}`)) continue;
      if (opts.dryRun) {
        made.push({ appId: i.appId, agentId: i.agentId });
        continue;
      }
      const out = await db.$transaction((tx) =>
        reconcileInstallWorkers(tx, { appId: i.appId, agentId: i.agentId, byUserId: null, make: true, onNoWitness: 'strand' }));
      if (out.created !== null || out.revived.length > 0) made.push({ appId: i.appId, agentId: i.agentId });
    }
  }
  return { dryRun: opts.dryRun, made };
}
