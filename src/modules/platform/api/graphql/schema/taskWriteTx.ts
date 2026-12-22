/**
 * The task write transaction (`inTaskWriteTx`), with the creators that may use it and the gate that refuses (#6153,
 * hadron-server#7497, tie A of slice 17).
 *
 * It was `proj`'s (`resolvers.agentTask.ts`) and is `platform`'s, because the doors that need it are `platform`'s
 * (`resolvers.appKeyScope.ts`, `resolvers.grantManage.ts`) and everything it takes is `platform`'s or below: the App
 * access gate (`appAccessGate.ts`, #6881), the authority anchors, the reportsTo graph lock, the worker locks, and the
 * two App locks of `lib/agentTasks/appLocks.ts`. The stop fence is asked through `platform`'s slot `stopSignals`
 * (`lib/workerWriteNeeds.ts`), as every `platform` writer asks it.
 *
 * Moved as it was: the same statements, in the same order. `proj`'s `resolvers.agentTask.ts` re-exports `inTaskWriteTx`
 * and the two creator types, so no caller of `proj` changes.
 *
 * `writeInApp` (requireWritable, then `inTaskWriteTx` with the concealed refusal) is here for the same reason (#6884, the last
 * of slice 20's ties): `resolvers.appProperties.ts` is `platform`'s and called it from `team`'s ticker resolver. Moved as it
 * was; `team`'s ticker and desired-state doors import it from here.
 */
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { currentActor } from '../../../../../shared/lib/requestActor.js';
import type { AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import type { Context, ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { lockWorkersForAssignment } from '../../../lib/agentTasks/workerLock.js';
import { lockTaskGraph, lockWakeBudget } from '../../../lib/agentTasks/appLocks.js';
import { appKeyCaller } from '../../../lib/appKeyScopes/scopes.js';
import { lockAppReportsTo } from '../../../lib/workerReportsTo.js';
import { lockStopFence } from '../../../lib/workerWriteNeeds.js';
import {
  APP_SELECT, keyMayReadApp, requireWritable, resolveTaskActor, taskError, type TaskActor, type TaskApp,
} from './appAccessGate.js';

/**
 * #1756 (cor:agt:050:06): a headless run of the App creating a root task. Not a `TaskActor`: a run is never an
 * owner, an assignee or a participant, so no read or transition path ever sees one. It exists for the one write it
 * is allowed, and `inTaskWriteTx` re-gates it under the App's anchors like any other creator.
 */
export type RunCreator = { kind: 'run'; runId: string };

/**
 * #3132 (cor:agt:050:23, :120:03): the App's own key claiming an outside item, its ONE task write. Like `RunCreator`
 * it is not a `TaskActor`, so no read, transition or assignment path ever sees it; only the claim constructs it.
 * `inTaskWriteTx` re-runs the key read gate (`keyMayReadApp`) under the App's shared anchors, so a revocation or an
 * App or org deletion either committed first (refused, nothing written) or waits for the claim.
 */
export type KeyCreator = { kind: 'appKey'; appKeyId: string };

/** The run is this App's, and still running, judged under the write's locks (a finished run creates nothing). */
async function requireRunLive(txCtx: ContextBase, app: TaskApp, runId: string): Promise<void> {
  if (app.deletedAt) throw new TaskGateRefused();
  const rows = await txCtx.db.$queryRaw<Array<{ app_id: string; status: string }>>`
    SELECT app_id, status::text AS status FROM app_runs WHERE id = ${runId} FOR SHARE`;
  if (rows.length !== 1 || rows[0]!.app_id !== app.id || rows[0]!.status !== 'RUNNING') throw new TaskGateRefused();
}

function sameActor(a: TaskActor, b: TaskActor): boolean {
  return a.kind === b.kind && (a.kind === 'worker'
    ? a.workerId === (b as { workerId: string }).workerId
    : a.userId === b.userId);
}

/** The in-transaction gate refused: concealed by the caller as its own not-found. */
class TaskGateRefused extends Error {}

/**
 * Run a task write under the authority it depends on (#1713 review, Diego
 * P2-A). Takes the App's authority anchors SHARED (the revokers take them
 * EXCLUSIVELY), locks the caller's AppMember row and the bound worker's row
 * FOR SHARE, then re-runs the actor gate and the lifecycle checks on the
 * transaction client: the actor must be the same one the request resolved
 * before the wait. A refusal discovered here is `refused()` — the caller's
 * concealment — except an uninstall that won the race, which says so.
 */
export async function inTaskWriteTx<T>(
  ctx: Context,
  app: TaskApp,
  actor: TaskActor | RunCreator | KeyCreator,
  refused: () => GraphQLError,
  write: (tx: Prisma.TransactionClient, txCtx: ContextBase, app: TaskApp) => Promise<T>,
  /**
   * `lockMode: 'exclusive'` for a writer that UPDATEs the anchored App row itself: it cannot upgrade a shared hold
   * without deadlocking its peers. `stopFence` (#2022): the App's stop fence, taken after the anchors and BEFORE the
   * reportsTo graph lock (`team`'s lib/stopSignals/state.ts, the lock order). Every task write holds it shared, so an
   * assignment decision and a stop signal change are ordered; a stop signal writer asks for it exclusive.
   */
  options: {
    lockMode?: 'shared' | 'exclusive';
    stopFence?: 'shared' | 'exclusive';
    taskGraph?: 'shared' | 'exclusive';
    /**
     * #2162: the workers whose per-worker assignment lock this write takes (`platform`'s lib/agentTasks/workerLock.ts), right
     * after the reportsTo graph and BEFORE the app_members and workers rows below, so every task write takes it in
     * one order with the matcher, a session bind and a context reset's steps (Dan, #29368: inside `write()` it would
     * come after the worker row and cycle).
     */
    lockWorkerIds?: readonly (string | null | undefined)[];
    /** #3243: fill and lock the whole live candidate pool at the existing graph-before-worker point. */
    lockWorkerPool?: Set<string>;
    /**
     * #4167: the App anchor and the in-transaction re-check admit an UNINSTALLED (not deleted) App — only
     * `revokeGrant`, whose manager arm the ruling widens, and `blankGrantUseNote` (#6518, manager-only, the same widening:
     * Wolfgang on PR #7536). A deleted App still refuses everywhere, and every other task write keeps the liveness check.
     */
    allowUninstalledApp?: boolean;
    /** #5899: take the App's wake-budget lock before the worker rows (wake issuance's order: budget, then worker). */
    wakeBudgetLock?: boolean;
  } = {},
): Promise<T> {
  const anchors: AuthorityAnchor[] = [
    { kind: 'app', id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
  ];
  const workerId = currentActor().workerId;
  let fresh: TaskApp | null = null;
  try {
    return await withAuthorizedTx(
      ctx,
      anchors,
      async (txCtx) => {
        fresh = await txCtx.db.app.findUnique({ where: { id: app.id }, select: APP_SELECT });
        if (!fresh) throw new TaskGateRefused();
        if (actor.kind === 'run') {
          await requireRunLive(txCtx, fresh, actor.runId);
        } else if (actor.kind === 'appKey') {
          // The same key, still live, of this App and a live org, sending no session: the read gate, re-run locked.
          if (appKeyCaller(txCtx)?.appKeyId !== actor.appKeyId || !(await keyMayReadApp(txCtx, fresh))) throw new TaskGateRefused();
        } else {
          const again = await resolveTaskActor(txCtx, fresh);
          if (!again || !sameActor(again, actor)) throw new TaskGateRefused();
        }
        // No deleted clause here by design: the anchor liveness check above carries the deleted exclusion for
        // every writer, opted-in or not; this re-check only relaxes the UNINSTALLED refusal, never that one.
        requireWritable(txCtx, fresh, { allowUninstalled: options.allowUninstalledApp });
      },
      (tx, txCtx) => {
        // #3323: an admission belongs to the attempt that judged it; a retried attempt judges again.
        if ('instructed' in actor && actor.instructed) actor.instructed.admitted = null;
        return write(tx, txCtx, fresh as TaskApp);
      },
      {
        lockMode: options.lockMode,
        allowUninstalledApp: options.allowUninstalledApp,
        afterLock: async (tx) => {
          await lockStopFence(tx, app.id, options.stopFence ?? 'shared');
          await lockTaskGraph(tx, app.id, options.taskGraph ?? 'shared');
          // #1726: the reportsTo graph, SHARED, before any membership or worker
          // row (`platform`'s lib/workerReportsTo.ts, the lock protocol). The chain arm
          // of cor:agt:050:09 then reads a graph no writer can change before
          // this commits.
          await lockAppReportsTo(tx, app.id, 'shared');
          if (options.lockWorkerPool) {
            const pool = await tx.worker.findMany({ where: { appId: app.id, retiredAt: null }, select: { id: true } });
            for (const w of pool) options.lockWorkerPool.add(w.id);
          }
          const workers = [...(options.lockWorkerIds ?? []), ...(options.lockWorkerPool ?? [])];
          if (workers.length) await lockWorkersForAssignment(tx, workers);
          if (ctx.userId) {
            await tx.$queryRaw`SELECT 1 FROM app_members WHERE app_id = ${app.id} AND user_id = ${ctx.userId} FOR SHARE`;
          }
          if (options.wakeBudgetLock) await lockWakeBudget(tx, app.id);
          if (workerId) await tx.$queryRaw`SELECT 1 FROM workers WHERE id = ${workerId} FOR SHARE`;
        },
      },
    );
  } catch (e) {
    const denied = e instanceof TaskGateRefused || (e instanceof Error && e.message === 'Forbidden');
    if (!denied) throw e;
    const now = await ctx.db.app.findUnique({ where: { id: app.id }, select: { deletedAt: true, uninstalledAt: true } });
    if (now && !now.deletedAt && now.uninstalledAt) {
      throw taskError('APP_UNINSTALLED', 'This App is uninstalled; its tasks are read-only.');
    }
    throw refused();
  }
}

/** Run a write on an App under the shared transaction gate; a refusal is concealed as `refused()`. */
export async function writeInApp<T>(
  ctx: Context,
  app: TaskApp,
  actor: TaskActor,
  refused: () => GraphQLError,
  write: (tx: Prisma.TransactionClient, txCtx: ContextBase, fresh: TaskApp, actor: TaskActor) => Promise<T>,
  options: { lockMode?: 'shared' | 'exclusive'; lockWorkerIds?: readonly (string | null | undefined)[]; wakeBudgetLock?: boolean } = {},
): Promise<T> {
  requireWritable(ctx, app);
  return inTaskWriteTx(ctx, app, actor, refused, (tx, txCtx, fresh) => write(tx, txCtx, fresh, actor), options);
}
