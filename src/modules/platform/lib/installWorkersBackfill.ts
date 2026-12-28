/**
 * #8877 (#6382 W4): bring the installs that predate W3 (#8876) in step with their Workers, through W3's own reconcile, so the
 * backfill and every live act judge a pair by one predicate
 * (hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge, sections 4.5 and 12):
 *
 * - (a) a pair with an `app_agents` row (a ROW witness) and no non-retired Worker gets its default nameless PLATFORM Worker
 *   (the reconcile's `make`; it revives the pair's UNINSTALL Workers instead where there are any, QAGK = a);
 * - (b) a pair with no witness left (no row, no import edge, read licence-free) whose Workers are non-retired and not stranded:
 *   they are stranded (`stranded_at` set). QAGM = b and QAHM = A: nothing is retired, no reason is written, no grant ends, the
 *   name stays; a later reinstall or a returning import clears the mark (#8876).
 *
 * Out of scope, and counted so a reader sees what was left: a pair installed only by import (W5, #8878, makes and marks derived
 * Workers), and a pair in an App that is deleted or uninstalled (read-only history; no act reconciles it).
 *
 * `planInstallWorkersBackfill` reads only (the dry run runs it in a READ ONLY transaction); `applyInstallWorkersBackfill` runs
 * the reconcile per pair, one transaction each, under the reconcile's own locks (the install structure, then the pair lock),
 * so it is safe beside live installs and uninstalls, and a second apply changes nothing.
 */
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import { resolveUnfilteredAppInstallation, lockAppInstallation } from './appInstallations.js';
import { grantLiveSql } from './grants/live.js';
import { reconcileInstallWorkers } from './installWorkers.js';

type Db = PrismaClient | Prisma.TransactionClient;
type Pair = { appId: string; agentId: string };

export type InstallWorkersBackfillPlan = {
  /** Pairs read: every row install and every pair with a non-retired, unstranded Worker, in live Apps. */
  pairs: number;
  /** (a) Row installs that get a new default Worker. */
  make: number;
  /** (a) UNINSTALL Workers of row installs that the reconcile revives (a pair with one makes no new Worker). */
  revive: number;
  /** Non-retired Workers of a row install whose import marker or stranded mark the reconcile rewrites (marker NULL, mark cleared). */
  remark: number;
  /** (b) Workers stranded, then broken down (QAGM = b receipt: named or nameless, held or not, who runs them, grants they hold). */
  strand: number;
  strandNamed: number;
  strandHeld: number;
  strandHost: number;
  /** Live grants held by the Workers stranded. They stay live: stranding ends nothing (cor:acl:140:03). */
  strandLiveGrants: number;
  /** Pairs installed only by import: left to W5 (#8878). */
  derivedSkipped: number;
  /** Pairs with a non-retired Worker and no row, in an App deleted or uninstalled: left alone. */
  closedAppSkipped: number;
};

export type InstallWorkersBackfillOutcome = { pairs: number; made: number; revived: number; stranded: number; derivedSkipped: number };

const LIVE_APP = Prisma.sql`a.deleted_at IS NULL AND a.uninstalled_at IS NULL`;

/** The pairs the backfill judges, in a stable order: every row install, and every pair with a non-retired unstranded Worker. */
async function candidatePairs(db: Db): Promise<Pair[]> {
  const rows = await db.$queryRaw<Array<{ app_id: string; agent_id: string }>>`
    SELECT aa.app_id, aa.agent_id FROM app_agents aa JOIN apps a ON a.id = aa.app_id WHERE ${LIVE_APP}
    UNION
    SELECT w.app_id, w.agent_id FROM workers w JOIN apps a ON a.id = w.app_id
      WHERE ${LIVE_APP} AND w.retired_at IS NULL AND w.stranded_at IS NULL
    ORDER BY app_id, agent_id`;
  return rows.map((r) => ({ appId: r.app_id, agentId: r.agent_id }));
}

async function closedAppPairs(db: Db): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(DISTINCT (w.app_id, w.agent_id))::bigint AS n FROM workers w JOIN apps a ON a.id = w.app_id
      WHERE NOT (${LIVE_APP}) AND w.retired_at IS NULL AND w.stranded_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app_agents aa WHERE aa.app_id = w.app_id AND aa.agent_id = w.agent_id)`;
  return Number(n);
}

/** What the backfill would do, read only. Each count mirrors the reconcile's branch for the pair (installWorkers.ts). */
export async function planInstallWorkersBackfill(db: Db): Promise<InstallWorkersBackfillPlan> {
  const plan: InstallWorkersBackfillPlan = {
    pairs: 0, make: 0, revive: 0, remark: 0, strand: 0, strandNamed: 0, strandHeld: 0, strandHost: 0, strandLiveGrants: 0,
    derivedSkipped: 0, closedAppSkipped: await closedAppPairs(db),
  };
  for (const pair of await candidatePairs(db)) {
    plan.pairs += 1;
    const witness = await resolveUnfilteredAppInstallation(db, pair.appId, pair.agentId);
    if (witness && witness.installationKind !== 'ROW') { plan.derivedSkipped += 1; continue; }
    const workers = await db.worker.findMany({
      where: { appId: pair.appId, agentId: pair.agentId },
      select: { id: true, name: true, retiredAt: true, retiredReason: true, strandedAt: true, viaImportOfAgentId: true, heldByUserId: true, runBy: true },
    });
    const live = workers.filter((w) => w.retiredAt === null);
    if (witness) {
      plan.remark += live.filter((w) => w.viaImportOfAgentId !== null || w.strandedAt !== null).length;
      const revived = workers.filter((w) => w.retiredAt !== null && w.retiredReason === 'UNINSTALL').length;
      plan.revive += revived;
      if (live.length + revived === 0) plan.make += 1;
      continue;
    }
    const strand = live.filter((w) => w.strandedAt === null);
    plan.strand += strand.length;
    plan.strandNamed += strand.filter((w) => w.name !== null).length;
    plan.strandHeld += strand.filter((w) => w.heldByUserId !== null).length;
    plan.strandHost += strand.filter((w) => w.runBy === 'HOST').length;
    if (strand.length) {
      const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
        SELECT count(*)::bigint AS n FROM grants g WHERE g.worker_id = ANY(${strand.map((w) => w.id)}::text[]) AND ${grantLiveSql('g')}`);
      plan.strandLiveGrants += Number(n);
    }
  }
  return plan;
}

/** Run the reconcile on every candidate pair that is a row install or has no witness left; one transaction per pair. */
export async function applyInstallWorkersBackfill(db: PrismaClient): Promise<InstallWorkersBackfillOutcome> {
  const out: InstallWorkersBackfillOutcome = { pairs: 0, made: 0, revived: 0, stranded: 0, derivedSkipped: 0 };
  for (const pair of await candidatePairs(db)) {
    out.pairs += 1;
    const done = await db.$transaction(async (tx) => {
      // Judged under the install structure's locks (the reconcile takes them again, a no-op wait) and by the reconcile's own
      // witness read, so a row an install or uninstall adds or removes meanwhile is seen as committed.
      await lockAppInstallation(tx, pair.appId, pair.agentId);
      const witness = await resolveUnfilteredAppInstallation(tx, pair.appId, pair.agentId);
      if (witness && witness.installationKind !== 'ROW') return null;
      return reconcileInstallWorkers(tx, { ...pair, byUserId: null, make: witness !== null, onNoWitness: 'strand' });
    });
    if (!done) { out.derivedSkipped += 1; continue; }
    if (done.created) out.made += 1;
    out.revived += done.revived.length;
    out.stranded += done.stranded.length;
  }
  return out;
}
