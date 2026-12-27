/**
 * #8876 (#6382 W3, D-2026-12-11-005): an installed Agent is a Worker. The plan's one reconcile after every lifecycle change of
 * an (App, Agent) pair, and the rules that keep a pair's Workers in step with its witnesses
 * (hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge, sections 4.1 and 4.2):
 *
 * - a witness is what `resolveAppInstallation` counts today, read licence-free (B3: the licence stays a read filter): the
 *   pair's `app_agents` row, else an import edge from an Agent installed by row in a live organization App;
 * - an install makes a nameless PLATFORM Worker, or revives the Workers the platform retired at an uninstall (reason UNINSTALL
 *   only: QAFW = a narrowed by QAGK = a), never one a person retired (MANUAL) or one whose Agent was deleted;
 * - some witness remains: no Worker is retired, each non-retired Worker's `viaImportOfAgentId` names the importer (NULL when
 *   the row remains), and a stranded mark is cleared;
 * - no witness remains: a direct uninstall retires every non-retired Worker with reason UNINSTALL, with the side effects of
 *   `retireWorker`; an import's removal strands them instead (QAGL = b: left alone, not retired, grants kept);
 * - only an uninstall retires an installed Agent's last Worker (`WORKER_LAST_OF_INSTALL`).
 *
 * The race QAFT = b accepts no database guard against (several nameless Workers of one pair may exist, so there is no unique)
 * is held by a per-pair lock, `lockInstallWorkers`, which every writer that makes, revives or retires a pair's Workers takes
 * after the install structure (`lockAppInstallation`) and before any Worker row.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { generateId } from '../../../shared/lib/id.js';
import { currentActor } from '../../../shared/lib/requestActor.js';
import { lockAppInstallation, resolveUnfilteredAppInstallation, type AppInstallation } from './appInstallations.js';
import { appendWorkerRetiredEvent, eventActor, type EventActor } from './agentTasks/events.js';
import type { ActInstruction } from '../../core/lib/auth/actInstruction.js';
import { endHeldGrants } from './grants/departure.js';
import { writeReportsTo } from './workerReportsTo.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
import { endGeneratedTickersForWorker, reconcileStopCoverage } from './workerWriteNeeds.js';

type Tx = Prisma.TransactionClient;

/**
 * #8876 test seam (QAFT = b): runs right before a reconcile makes or revives a Worker, inside its transaction. The per-writer
 * pins use it to read, from another connection, that the pair's lock is held at that moment. No-op in production.
 */
export const installWorkersHooks: { beforeWorkerWrite?: (pair: { appId: string; agentId: string }) => Promise<void> } = {};

/**
 * The per-pair lock of the pair's Worker set (QAFT = b). Take it with the install structure held (`lockAppInstallation`) and
 * before any Worker row of the pair: the reconcile, `retireWorker` and `deleteWorker` all do, so a judgement on "the pair has
 * no non-retired Worker" or "this is its last one" cannot race another writer's.
 */
export async function lockInstallWorkers(tx: Tx, appId: string, agentId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`install-workers:${appId}:${agentId}`}, 0))`;
}

/** The importer a Worker of this installation records: NULL for a row install, the importing Agent for a derived one. */
export function importMarkerOf(installation: Pick<AppInstallation, 'installationKind' | 'importerAgentId'>): string | null {
  return installation.installationKind === 'ROW' ? null : installation.importerAgentId;
}

/**
 * What a retirement does besides the row, shared by `retireWorker` (MANUAL) and the reconcile (UNINSTALL), in this order: the
 * grants it holds end (when `endGrants`: a caller that takes more locks afterwards ends them itself, last, with
 * `endRetiredWorkersGrants`), the retirement event, its own reporting line, its ticker subscriptions and opt-outs, and the tickers
 * generated for it. The caller holds the stop fence, the reports-to graph lock and the App ticker lock, and reconciles stop
 * coverage once after all its retirements.
 */
export async function retireWorkerEffects(
  tx: Tx,
  args: { workerId: string; appId: string; actor: EventActor; instruction?: ActInstruction; byUserId: string | null; at: Date; endGrants: boolean },
): Promise<void> {
  // #3690 / ruling 0259 ("Retire ends grants too"): the grants this worker HOLDS end with it, in this transaction.
  if (args.endGrants) await endHeldGrants(tx, 'worker', args.workerId, 'WORKER_RETIRED');
  await appendWorkerRetiredEvent(tx, { appId: args.appId, actor: args.actor, instruction: args.instruction, workerId: args.workerId });
  // #1726: a retired worker reports to nobody. Workers that report TO it keep their value; the roster flags them.
  await writeReportsTo(tx, { workerId: args.workerId, appId: args.appId, to: null, actor: args.actor, setBy: 'retirement' });
  // #1747 / cor:agt:080:02: a retired worker's ticker subscriptions end with it, reason WORKER_RETIRED (history kept).
  const actor = currentActor();
  const ended = { endedAt: new Date(), endedReason: 'WORKER_RETIRED', endedBy: args.byUserId, endedByWorkerId: actor.workerId, endedByAgentId: actor.agentId };
  await tx.tickerSubscription.updateMany({ where: { workerId: args.workerId, endedAt: null }, data: ended });
  // #5899: its own opt-outs end with it, history kept.
  await tx.workerTickerExclusion.updateMany({ where: { workerId: args.workerId, endedAt: null }, data: ended });
  // #2024 (S8): the tickers generated for this worker end with it (and the subscriptions others hold to them).
  await endGeneratedTickersForWorker(tx, { workerId: args.workerId, deletedBy: args.byUserId, at: args.at });
}

/** The grants held by Workers the reconcile retired, ended last (the grant row lock is the last lock an act takes, #3690). */
export async function endRetiredWorkersGrants(tx: Tx, workerIds: readonly string[]): Promise<void> {
  for (const id of [...workerIds].sort()) await endHeldGrants(tx, 'worker', id, 'WORKER_RETIRED');
}

export type ReconcileOutcome = { created: string | null; revived: string[]; retired: string[]; stranded: string[] };

/**
 * #8876: bring the pair's Workers in step with its witnesses (plan 4.2, "one reconcile after every lifecycle change"). Run at the
 * end of an act that added or removed a witness, in its transaction, with the act's authority anchors held.
 *
 * - `make`: an install act (a row install, a reinstall). With a witness, revive the pair's UNINSTALL Workers and, when none is
 *   left non-retired, make a nameless PLATFORM one.
 * - `onNoWitness`: what the act does to non-retired Workers when no witness is left: `retire` (a direct uninstall: reason
 *   UNINSTALL; the caller holds the stop fence, the reports-to lock and the ticker lock, and ends the returned Workers' grants
 *   last with `endRetiredWorkersGrants`), or `strand` (an import's removal, QAGL = b).
 */
export async function reconcileInstallWorkers(
  tx: Tx,
  args: { appId: string; agentId: string; byUserId: string | null; make: boolean; onNoWitness: 'retire' | 'strand' },
): Promise<ReconcileOutcome> {
  const { appId, agentId } = args;
  const out: ReconcileOutcome = { created: null, revived: [], retired: [], stranded: [] };
  // The install lock first (a no-op wait when the act holds it already), then the pair's lock, then its Worker rows.
  await lockAppInstallation(tx, appId, agentId);
  const witness = await resolveUnfilteredAppInstallation(tx, appId, agentId);
  await lockInstallWorkers(tx, appId, agentId);
  const workers = await tx.$queryRaw<Array<{ id: string; retired_at: Date | null; retired_reason: string | null; stranded_at: Date | null; via_import_of_agent_id: string | null }>>`
    SELECT id, retired_at, retired_reason::text AS retired_reason, stranded_at, via_import_of_agent_id
      FROM workers WHERE app_id = ${appId} AND agent_id = ${agentId} ORDER BY id FOR UPDATE`;
  const live = workers.filter((w) => w.retired_at === null);
  const now = new Date();
  if (witness) {
    const marker = importMarkerOf(witness);
    const stale = live.filter((w) => w.via_import_of_agent_id !== marker || w.stranded_at !== null).map((w) => w.id);
    if (stale.length) {
      await tx.worker.updateMany({ where: { id: { in: stale } }, data: { viaImportOfAgentId: marker, strandedAt: null, updatedBy: args.byUserId } });
    }
    if (!args.make) return out;
    // QAGK = a: a reinstall revives the Workers the platform retired at an uninstall, and no other. Their grants ended with the
    // retirement and stay ended (cor:acl:140:03); their reporting line and tickers are not restored.
    out.revived = workers.filter((w) => w.retired_at !== null && w.retired_reason === 'UNINSTALL').map((w) => w.id);
    if (out.revived.length || live.length === 0) await installWorkersHooks.beforeWorkerWrite?.({ appId, agentId });
    if (out.revived.length) {
      await tx.worker.updateMany({
        where: { id: { in: out.revived } }, // the rows read above, locked FOR UPDATE
        data: { retiredAt: null, retiredBy: null, retiredReason: null, strandedAt: null, viaImportOfAgentId: marker, updatedBy: args.byUserId },
      });
    }
    if (live.length + out.revived.length === 0) {
      // B2: nameless, run by the platform, slug = its id (its URN ends in its id), nothing else made: no grants, no ticker
      // templates, no channel heads, no working memory (made at its first bind).
      const agent = await tx.agent.findUniqueOrThrow({ where: { id: agentId }, select: { personaRole: true } });
      const id = generateId();
      await tx.worker.create({
        data: {
          ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId, name: null, slug: id, role: agent.personaRole ?? null,
          runBy: 'PLATFORM', viaImportOfAgentId: marker, createdBy: args.byUserId,
        },
        select: { id: true },
      });
      out.created = id;
    }
    return out;
  }
  if (!live.length) return out;
  if (args.onNoWitness === 'strand') {
    out.stranded = live.filter((w) => w.stranded_at === null).map((w) => w.id);
    if (out.stranded.length) await tx.worker.updateMany({ where: { id: { in: out.stranded }, retiredAt: null }, data: { strandedAt: now } });
    return out;
  }
  for (const w of live) {
    const { count } = await tx.worker.updateMany({
      where: { id: w.id, retiredAt: null },
      data: { retiredAt: now, retiredBy: args.byUserId, retiredReason: 'UNINSTALL', strandedAt: null },
    });
    if (count === 0) continue;
    out.retired.push(w.id);
    await retireWorkerEffects(tx, { workerId: w.id, appId, actor: eventActor(args.byUserId), byUserId: args.byUserId, at: now, endGrants: false });
  }
  if (out.retired.length) await reconcileStopCoverage(tx, appId, now);
  return out;
}

/**
 * #8876 (plan 4.2, "the last Worker"): `retireWorker` and `deleteWorker` refuse to take an installed Agent's last non-retired
 * Worker in an App; only an uninstall does. "Installed" is the reconcile's: a witness, read licence-free. Call with the install
 * structure and `lockInstallWorkers` held, so a second retirer of the pair waits and then sees this one's result.
 */
export async function requireNotLastOfInstall(tx: Tx, worker: { id: string; appId: string; agentId: string }): Promise<void> {
  const [row] = await tx.$queryRaw<Array<{ retired_at: Date | null }>>`SELECT retired_at FROM workers WHERE id = ${worker.id}`;
  if (!row || row.retired_at !== null) return;
  // #8920 E003 P2: the pair lock serializes retire and delete, but deleteWorker runs SERIALIZABLE with a snapshot taken before
  // it waited, so its count below could still see a Worker a retire committed meanwhile (both acts pass; the pair keeps none).
  // Every act judged here first writes the pair's own fence tuple in worker_reference_fences (the table's purpose: make a stale
  // SERIALIZABLE snapshot abort). Under READ COMMITTED the write just succeeds; a SERIALIZABLE transaction whose snapshot predates
  // a committed write of the tuple fails it with 40001, which deleteWorker answers WORKER_CHANGED_CONCURRENTLY. Only acts that hold
  // the pair lock take this tuple, so it never waits and joins no lock cycle (no Worker row is touched: #2805's F(W) order stands).
  await tx.$executeRaw`INSERT INTO worker_reference_fences(subject_id) VALUES (${`install-workers:${worker.appId}:${worker.agentId}`})
    ON CONFLICT (subject_id) DO UPDATE SET version = worker_reference_fences.version + 1`;
  const others = await tx.worker.count({
    where: { appId: worker.appId, agentId: worker.agentId, retiredAt: null, strandedAt: null, id: { not: worker.id } },
  });
  if (others > 0) return;
  if (!(await resolveUnfilteredAppInstallation(tx, worker.appId, worker.agentId))) return;
  throw new GraphQLError(
    'This is the last Worker of an installed Agent in this App. Only uninstalling the Agent retires its last Worker.',
    { extensions: { code: 'WORKER_LAST_OF_INSTALL', workerId: worker.id } },
  );
}
