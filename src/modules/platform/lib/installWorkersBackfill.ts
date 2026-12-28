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
 * In scope: every App that is not deleted, an uninstalled one included, because reinstalling an App clears `uninstalled_at`
 * and its pairs read installed again (`appInstallState.ts`); a deleted App is never revived (cor:dmo:050:21).
 *
 * Out of scope, and counted so a reader sees what was left: a pair with no row whose Agent an installed Agent of the App
 * imports (W5, #8878, makes and marks derived Workers). The edge is judged whatever the App's or organization's state, so
 * an uninstalled App's import-only Workers, whose witness the reader hides only while the App is uninstalled, are not
 * stranded. Also left: a pair in a deleted App.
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
  /** Pairs read: every row install and every pair with a non-retired, unstranded Worker, in Apps not deleted. */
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
  /** Pairs with no row and an import edge from an Agent installed by row in the App: left to W5 (#8878). */
  derivedSkipped: number;
  /** Pairs a live App would have put in `pairs` (a row install, or a non-retired unstranded Worker) in a deleted App: left alone. */
  deletedAppSkipped: number;
};

export type InstallWorkersBackfillOutcome = {
  pairs: number; made: number; revived: number; stranded: number; derivedSkipped: number;
  /** Candidates whose App was deleted between the candidate read and the pair's transaction: left alone, as the plan does. */
  deletedMeanwhile: number;
};

const IN_SCOPE_APP = Prisma.sql`a.deleted_at IS NULL`;
/** One transaction per pair, short; the plan's read-only snapshot is one transaction over every pair, so it gets room. */
const PAIR_TX = { timeout: 60_000, maxWait: 30_000 } as const;
export const PLAN_TX = { timeout: 30 * 60_000, maxWait: 30_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead } as const;

/** The pairs the backfill judges, in a stable order: every row install, and every pair with a non-retired unstranded Worker. */
async function candidatePairs(db: Db): Promise<Pair[]> {
  const rows = await db.$queryRaw<Array<{ app_id: string; agent_id: string }>>`
    SELECT aa.app_id, aa.agent_id FROM app_agents aa JOIN apps a ON a.id = aa.app_id WHERE ${IN_SCOPE_APP}
    UNION
    SELECT w.app_id, w.agent_id FROM workers w JOIN apps a ON a.id = w.app_id
      WHERE ${IN_SCOPE_APP} AND w.retired_at IS NULL AND w.stranded_at IS NULL
    ORDER BY app_id, agent_id`;
  return rows.map((r) => ({ appId: r.app_id, agentId: r.agent_id }));
}

/** The candidate rule of `candidatePairs`, in the deleted Apps instead: what a live App would have judged. */
async function deletedAppPairs(db: Db): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM (
      SELECT aa.app_id, aa.agent_id FROM app_agents aa JOIN apps a ON a.id = aa.app_id WHERE a.deleted_at IS NOT NULL
      UNION
      SELECT w.app_id, w.agent_id FROM workers w JOIN apps a ON a.id = w.app_id
        WHERE a.deleted_at IS NOT NULL AND w.retired_at IS NULL AND w.stranded_at IS NULL) p`;
  return Number(n);
}

/**
 * W5's pairs: no ROW witness, and an import edge to the Agent from a live Agent installed by row in the App, judged whatever the
 * App's and organization's state and licence-free (the one-hop derivation of `loadUnfilteredAppInstallationPage`: no
 * recursive fold).
 */
async function importedHere(db: Db, pair: Pair): Promise<boolean> {
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM app_agents aa JOIN agents pa ON pa.id = aa.agent_id AND pa.deleted_at IS NULL
      JOIN agent_imports ai ON ai.parent_agent_id = aa.agent_id AND ai.imported_agent_id = ${pair.agentId}
      JOIN agents ia ON ia.id = ai.imported_agent_id AND ia.deleted_at IS NULL
      WHERE aa.app_id = ${pair.appId}`;
  return Number(n) > 0;
}

/** The witness the reconcile acts on, or 'skip' for a pair W5 owns. */
async function judge(db: Db, pair: Pair) {
  const witness = await resolveUnfilteredAppInstallation(db, pair.appId, pair.agentId);
  if (witness?.installationKind === 'ROW') return witness;
  if (witness || (await importedHere(db, pair))) return 'skip' as const;
  return null;
}

/** What the backfill would do, read only. Each count mirrors the reconcile's branch for the pair (installWorkers.ts). */
export async function planInstallWorkersBackfill(db: Db): Promise<InstallWorkersBackfillPlan> {
  const plan: InstallWorkersBackfillPlan = {
    pairs: 0, make: 0, revive: 0, remark: 0, strand: 0, strandNamed: 0, strandHeld: 0, strandHost: 0, strandLiveGrants: 0,
    derivedSkipped: 0, deletedAppSkipped: await deletedAppPairs(db),
  };
  for (const pair of await candidatePairs(db)) {
    plan.pairs += 1;
    const witness = await judge(db, pair);
    if (witness === 'skip') { plan.derivedSkipped += 1; continue; }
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

/**
 * Run the reconcile on every candidate pair that is a row install or has no witness left; one transaction per pair. `out` is
 * filled as pairs commit, so a caller that sees a throw can say how far it got.
 */
export async function applyInstallWorkersBackfill(
  db: PrismaClient,
  out: InstallWorkersBackfillOutcome = { pairs: 0, made: 0, revived: 0, stranded: 0, derivedSkipped: 0, deletedMeanwhile: 0 },
): Promise<InstallWorkersBackfillOutcome> {
  for (const pair of await candidatePairs(db)) {
    const done = await db.$transaction(async (tx) => {
      // Judged under the install structure's locks (the reconcile takes them again, a no-op wait), so a row or edge an act
      // adds or removes meanwhile is seen as committed: the skip and `make` are never decided on a witness that is gone.
      // The App row is held FOR SHARE from here on, so a deletion either committed before (seen) or waits for this pair.
      await lockAppInstallation(tx, pair.appId, pair.agentId);
      const [app] = await tx.$queryRaw<Array<{ deleted: boolean }>>`SELECT deleted_at IS NOT NULL AS deleted FROM apps WHERE id = ${pair.appId}`;
      if (!app || app.deleted) return 'deleted' as const;
      const witness = await judge(tx, pair);
      if (witness === 'skip') return null;
      return reconcileInstallWorkers(tx, { ...pair, byUserId: null, make: witness !== null, onNoWitness: 'strand' });
    }, PAIR_TX);
    out.pairs += 1;
    if (done === 'deleted') { out.deletedMeanwhile += 1; continue; }
    if (!done) { out.derivedSkipped += 1; continue; }
    if (done.created) out.made += 1;
    out.revived += done.revived.length;
    out.stranded += done.stranded.length;
  }
  return out;
}
