/**
 * #4224 (S3 of the Team on Orca epic, #4229) — the desired state of each worker a host runs: should its agent
 * process be running, and why.
 *
 * The platform, not an agent, decides which worker should run. A host's one-minute sweep reads this per host and
 * compares it with what it sees; it never works the answer out itself.
 *
 * THE RULE (epic #4229 definitions; decisions G7 and G10 in
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:team-on-orca-decisions):
 *
 * - A worker whose lifecycle is LONG_LIVED should run.
 * - A worker whose lifecycle is SHORT_LIVED should run while it is the assignee of any pending or started task, including
 *   one waiting on its child tasks (cor:agt:050:04): it stays up with its context and is woken by their events
 *   (Holger's G7 ruling, decision log 2026-11-15 15:10, which replaced the earlier default of parking it).
 *   Otherwise it is stopped.
 * - #6211 (cor:agt:050:10 and cor:agt:070:08, "A worker's own lifecycle"): the lifecycle is the worker's own when it
 *   has one (`Worker.lifecycleOverride`), else its Agent's (platform/lib/workerLifecycle.ts). Everything below still
 *   wins over it.
 * - These always win over the lifecycle, in this order: retired; halted or paused by a stop signal (cor:agt:090; a
 *   `pause-dispatch` signal stops assignment only and changes nothing here); a team pause (cor:agt:100:04,
 *   `App.teamPausedAt`); a context reset in progress (cor:agt:050:27, the `resetting` availability mark).
 * - LEAVE-ALONE wins over all of that for acting: nothing is desired of a marked worker, and the row still says
 *   what its state would be without the marker.
 * - The App's sweep mode OFF wins over everything: nothing is desired of any worker, and each row still says what
 *   its state would be.
 *
 * WHICH WORKERS A HOST RUNS. Under the App's `hostSetupSource` `host` (the default), the ones its registration lists
 * (cor:agt:070:01), live or lapsed, with the family and worktrees it registered. Under `server`, the platform's
 * assignments to that host (S1a, #4222; read here since #4248). One read, `hostWorkers` below.
 *
 * Pure reads. Nothing here starts, stops or changes anything.
 */

import { workerDisplayName } from '../../../platform/lib/workerDisplayName.js';
import { effectiveLifecycle } from '../../../platform/lib/workerLifecycle.js';
import { AgentLifecycle as AgentLifecycleEnum, Prisma, SweepMode as SweepModeEnum } from '../../../../generated/prisma/index.js';
import { isWorkerDormant } from '../../../platform/lib/sessionActivity.js';
import { recordInEffect } from '../../../proj/lib/agentTasks/availability.js';
import { loadDeliverySettings } from '../tickers/deliverySettings.js';
import { loadHostAssignments, loadHostSetupSource } from '../hostOperations/assignments.js';
import { coveringSignals, strongestLevel, type StopLevel } from '../stopSignals/state.js';
import { selectRows } from './selectRows.js';

import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';

/** The schema's enums (prisma/schema.prisma) are the one definition; these lists are read from the generated client. */
export type AgentLifecycle = AgentLifecycleEnum;
export const AGENT_LIFECYCLES: readonly AgentLifecycle[] = Object.values(AgentLifecycleEnum);
export type SweepMode = SweepModeEnum;
export const SWEEP_MODES: readonly SweepMode[] = Object.values(SweepModeEnum);

export type DesiredRunState = 'RUNNING' | 'STOPPED';

/** The closed set of reasons. The first three come from the lifecycle; the rest override it. */
export const DESIRED_STATE_REASONS = [
  'LONG_LIVED', 'HOLDS_TASK', 'NO_OPEN_TASK',
  'RETIRED', 'HALTED', 'PAUSED', 'TEAM_PAUSED', 'RESETTING', 'LEAVE_ALONE', 'SWEEP_OFF',
] as const;
export type DesiredStateReason = (typeof DESIRED_STATE_REASONS)[number];

/** Everything the decision reads about one worker. */
export type DesiredStateFacts = {
  sweepMode: SweepMode;
  leaveAlone: boolean;
  retired: boolean;
  /** The strongest live stop signal covering the worker, or null. */
  stopLevel: StopLevel | null;
  teamPaused: boolean;
  /** A context reset holds the worker (its `resetting` mark is in effect). */
  resetting: boolean;
  lifecycle: AgentLifecycle;
  /** Pending or started tasks the worker is the assignee of (a task waiting on its children counts, G7). */
  openTasks: number;
};

export type DesiredStateVerdict = {
  /** Null exactly when nothing is desired of the worker (LEAVE_ALONE, SWEEP_OFF): a reader acts on nothing. */
  desired: DesiredRunState | null;
  reason: DesiredStateReason;
  /** Set exactly when `desired` is null: the state the worker would have without the marker or with the sweep on. */
  wouldBe: DesiredRunState | null;
  wouldBeReason: DesiredStateReason | null;
};

/** The state without the leave-alone marker and with the sweep on: the overrides in order, then the lifecycle. */
function underlying(f: DesiredStateFacts): { desired: DesiredRunState; reason: DesiredStateReason } {
  if (f.retired) return { desired: 'STOPPED', reason: 'RETIRED' };
  if (f.stopLevel === 'halt') return { desired: 'STOPPED', reason: 'HALTED' };
  if (f.stopLevel === 'pause') return { desired: 'STOPPED', reason: 'PAUSED' };
  if (f.teamPaused) return { desired: 'STOPPED', reason: 'TEAM_PAUSED' };
  if (f.resetting) return { desired: 'STOPPED', reason: 'RESETTING' };
  if (f.lifecycle === 'LONG_LIVED') return { desired: 'RUNNING', reason: 'LONG_LIVED' };
  if (f.openTasks > 0) return { desired: 'RUNNING', reason: 'HOLDS_TASK' };
  return { desired: 'STOPPED', reason: 'NO_OPEN_TASK' };
}

/** One worker's desired state from its facts (see the file header for the rule). Pure. */
export function decideDesiredState(f: DesiredStateFacts): DesiredStateVerdict {
  const u = underlying(f);
  if (f.sweepMode === 'OFF') return { desired: null, reason: 'SWEEP_OFF', wouldBe: u.desired, wouldBeReason: u.reason };
  if (f.leaveAlone) return { desired: null, reason: 'LEAVE_ALONE', wouldBe: u.desired, wouldBeReason: u.reason };
  return { desired: u.desired, reason: u.reason, wouldBe: null, wouldBeReason: null };
}

/** One worker a host runs, with the setup the host needs to start it. */
export type HostWorker = { workerId: string; family: string; worktrees: string[] };

/**
 * The workers `hostId` runs in `appId`, or null when the App has no such host. Which list depends on the App's
 * `hostSetupSource` (#4222, #4248):
 *  - `host` (the default): the host's registration (cor:agt:070:01), whether or not it is live, since a host that
 *    stopped refreshing still has the same workers; with the family and worktrees it registered.
 *  - `server`: the platform's assignments to that host in effect (`loadHostAssignments`: a retired worker's row is
 *    skipped), with the assignment's family and its one workdir. An assigned worker the registration does not list is
 *    in (the sweep reports what it should run, not what the host confirmed), and a registered one not assigned is out.
 *    The host exists if it has a registration or an assignment.
 */
export async function hostWorkers(db: Db, appId: string, hostId: string): Promise<HostWorker[] | null> {
  if ((await loadHostSetupSource(db, appId)) === 'server') {
    const assigned = await loadHostAssignments(db, appId, hostId);
    if (assigned.length > 0) return assigned.map((a) => ({ workerId: a.workerId, family: a.family, worktrees: [a.workdir] }));
    const reg = await db.hostRegistration.findUnique({ where: { appId_hostId: { appId, hostId } }, select: { id: true } });
    return reg ? [] : null;
  }
  const reg = await db.hostRegistration.findUnique({
    where: { appId_hostId: { appId, hostId } },
    select: { workers: { select: { workerId: true, family: true, worktrees: true } } },
  });
  return reg ? reg.workers : null;
}

export type WorkerDesiredState = DesiredStateVerdict & {
  workerId: string;
  name: string;
  lifecycle: AgentLifecycle;
  /** The worker's open session (not ended), the latest when it somehow has several; null when it has none. */
  openSessionId: string | null;
  family: string;
  worktrees: string[];
  /** #6262 — the due wakes' own dormancy rule (cor:agt:080:07). */
  dormant: boolean;
  /** #6262 — the worker's wake pause while it still runs (cor:agt:080:03), else null. */
  wakePausedUntil: Date | null;
};

export type HostDesiredState = {
  hostId: string;
  sweepMode: SweepMode;
  workers: WorkerDesiredState[];
  /** #6262 — the App's delivery setting (cor:agt:070:11). */
  hostAlarmWindowSeconds: number;
};

/**
 * The desired state of every worker `hostId` runs in `appId` at `now`, by name; null when the App has no such
 * host. A fixed number of queries whatever the number of workers.
 *
 * `selector` (#4260), when a non-empty string, narrows the rows RETURNED to the workers of this host it names —
 * a worker id or an exact name — matched ONLY against the rows this host itself runs, never a worker lookup. The
 * ID FORM is the exactly-one path (ids are unique); the name form answers at most one LIVE row, because a worker's
 * name is unique per App among live workers, case-insensitively (`workers_app_name_uniq`, partial on
 * `retired_at IS NULL` since #8884: a retired worker the host still lists may share its name with a live one, and
 * both rows come back), and the name match itself is exact-case, so a differently-cased selector selects nothing. An exact id match
 * wins over a name match, so a worker whose name equals another listed worker's id yields the id's row alone.
 * Names are stored trimmed (a cast and a rename both trim a name before storing it), and a
 * non-empty selector is trimmed the same way, so an exact name comparison always reaches a stored name. A worker
 * the host does not run (another host's, a retired worker not on this host, an unknown id or name) answers the
 * same empty `workers` list as an unknown worker (hrn:node:hadronmemory.com:specs:cor:agt:020:08: denial and
 * absence indistinguishable, so a host key cannot probe the App's roster one name at a time); a retired worker
 * the host still lists keeps its row exactly as the host-wide read shows it. The host, its sweepMode and every
 * row's semantics are unchanged: this is the host-wide read's own composition with fewer rows returned, for C5's
 * per-worker re-reads (hadron-server#4260) — the selector narrows only the rows RETURNED (the issue's bound is
 * transferred bytes, not server compute); the host-wide composition and its fixed queries still run, which is
 * what keeps selected-row parity with the discovery read. The application itself is `selectRows`, unit-tested
 * there.
 */
export async function loadHostDesiredState(
  db: Db,
  appId: string,
  hostId: string,
  now: Date,
  selector?: string,
): Promise<HostDesiredState | null> {
  const listed = await hostWorkers(db, appId, hostId);
  if (listed === null) return null;
  const app = await db.app.findUnique({ where: { id: appId }, select: { sweepMode: true, teamPausedAt: true, sessionDormancyDays: true, urn: true } });
  if (!app) return null;
  const { hostAlarmWindowSeconds } = await loadDeliverySettings(db, appId);
  const ids = listed.map((w) => w.workerId);
  if (ids.length === 0) return { hostId, sweepMode: app.sweepMode, workers: [], hostAlarmWindowSeconds };

  const [workers, tasks, covering, marks, sessions, pauses, lastActivity] = await Promise.all([
    db.worker.findMany({
      where: { id: { in: ids }, appId },
      select: { id: true, name: true, retiredAt: true, leaveAlone: true, lifecycleOverride: true, agent: { select: { lifecycle: true } } },
    }),
    // Per assignee: its open tasks. One waiting on its children counts (G7: the worker is not parked).
    db.$queryRaw<{ workerId: string; open: number }[]>(Prisma.sql`
      SELECT t.assignee_worker_id AS "workerId", count(*)::int AS open
      FROM agent_tasks t
      WHERE t.app_id = ${appId} AND t.assignee_worker_id IN (${Prisma.join(ids)}) AND t.status IN ('pending', 'started')
      GROUP BY t.assignee_worker_id`),
    coveringSignals(db, appId, ids, now),
    db.workerAvailability.findMany({
      where: { workerId: { in: ids }, state: 'unavailable', reason: 'resetting' },
      select: { workerId: true, state: true, reason: true, until: true, setAt: true, clearsOnActivityAfter: true },
    }),
    db.$queryRaw<{ workerId: string; id: string }[]>(Prisma.sql`
      SELECT DISTINCT ON (s.worker_id) s.worker_id AS "workerId", s.id
      FROM sessions s
      WHERE s.worker_id IN (${Prisma.join(ids)}) AND s.ended_at IS NULL AND s.deleted_at IS NULL
      ORDER BY s.worker_id, s.started_at DESC, s.id DESC`),
    db.workerWakeSettings.findMany({ where: { workerId: { in: ids }, pausedUntil: { gt: now } }, select: { workerId: true, pausedUntil: true } }),
    lastActivityOf(db, ids, now),
  ]);

  const taskOf = new Map(tasks.map((t) => [t.workerId, t]));
  const sessionOf = new Map(sessions.map((s) => [s.workerId, s.id]));
  const pauseOf = new Map(pauses.map((p) => [p.workerId, p.pausedUntil]));
  // The relaunched agent's first activity ends a `resetting` mark before the reset's own report clears it
  // (cor:agt:050:27).
  const resetting = new Set(
    marks.filter((m) => recordInEffect(m, now, lastActivity.get(m.workerId) ?? null)).map((m) => m.workerId),
  );
  const setupOf = new Map(listed.map((w) => [w.workerId, w]));

  const rows: WorkerDesiredState[] = workers.map((w) => {
    const setup = setupOf.get(w.id)!;
    const t = taskOf.get(w.id);
    // #6211: the worker's own lifecycle when set, else its Agent's; the row reports the same value the verdict used.
    const lifecycle = effectiveLifecycle(w.lifecycleOverride, w.agent.lifecycle);
    return {
      workerId: w.id,
      name: workerDisplayName(w, app?.urn ?? null),
      lifecycle,
      ...decideDesiredState({
        sweepMode: app.sweepMode,
        leaveAlone: w.leaveAlone,
        retired: w.retiredAt !== null,
        stopLevel: strongestLevel(covering.get(w.id) ?? []),
        teamPaused: app.teamPausedAt !== null,
        resetting: resetting.has(w.id),
        lifecycle,
        openTasks: t?.open ?? 0,
      }),
      openSessionId: sessionOf.get(w.id) ?? null,
      family: setup.family,
      worktrees: setup.worktrees,
      dormant: isWorkerDormant(lastActivity.get(w.id), app.sessionDormancyDays, now),
      wakePausedUntil: pauseOf.get(w.id) ?? null,
    };
  });
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.workerId < b.workerId ? -1 : 1));
  // #4260: selectRows applies the selector — one row by id, at most one by name — with the full
  // contract (precedence, concealment) stated in the function doc above and in the SDL.
  return { hostId, sweepMode: app.sweepMode, workers: selectRows(rows, selector), hostAlarmWindowSeconds };
}

/** Each worker's last activity (the roster's own aggregate). */
async function lastActivityOf(db: Db, workerIds: string[], now: Date): Promise<Map<string, Date | null>> {
  if (workerIds.length === 0) return new Map();
  const { loadWorkersActivity } = await import('../../../platform/lib/workerActivity.js');
  const activity = await loadWorkersActivity(db, workerIds, now);
  return new Map(workerIds.map((id) => [id, activity.get(id)?.lastActiveAt ?? null]));
}
