/**
 * #6366 (Holger QGD A, 2026-12-13; hrn:node:hadronmemory.com:specs:cor:agt:070:01, :08, with cor:agt:050:09, :19, :20) — a task
 * whose assignee's host lapsed.
 *
 * THE RULE. The task is HELD: it stays with its assignee and nothing reassigns it (a reassign is a human or lead act, never
 * automatic: it could put two agents on one worktree when the host wakes). The task's OWNER CHAIN is told ONCE per episode,
 * with the host named (`alarm.host-lapsed`, task-bound, to the nearest owner now and higher owners only while it goes
 * unacknowledged, cor:agt:050:19). When the host registers again the platform starts the worker again, through
 * `launchForAssignment` so every existing guard applies ({@link endEpisodesOfReturnedHost}).
 *
 * THE TRIGGER, judged on every sweep tick (so a task assigned during the episode, or one whose worker's session ended during
 * it, is alarmed at the next tick): the task is assigned (PENDING or STARTED); its assignee worker has no open session (V16,
 * Proposed in cor:agt:070:08: silence is not abandonment); the worker is listed by a registration that is stamped lost
 * (a lapse, or a host removal, which stamps the same `lostAt`); and the worker is launchable through no live registration of
 * the App: {@link liveRegistrationsFor}, the predicate `planStart` starts through, so under `hostSetupSource: server` a live
 * host the worker is not placed on does not count.
 *
 * EPISODES live in `host_lapsed_episodes`, one OPEN row per (task, host) (a partial unique index). The alarm and its row are
 * written in one transaction, so a second pass or instance raises nothing. An episode ends at the first of: the task
 * finishes, is cancelled or parked; it is reassigned; the worker binds a session; the worker becomes launchable through
 * another live host; the host registers again; the App is gone. A REMOVED host (`agent_team_hosts.removed_at`) ends only
 * by the first four and the last: it comes back only by a new join, and a registration it makes does not end it, nor does
 * a live registration of that same host count as "another host".
 *
 * Unchanged: the `host-lost` settling of host operations (`hostOperations/settle.ts`), the `HOST_LOST` cancelling of
 * context resets, the lapse count and the `lostAt` stamping.
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { HOST_LAPSED_EVENT_TYPE } from '../../../proj/lib/agentTasks/events.js';
import { effectiveWindows, ownerChain } from '../../../proj/lib/agentTasks/stall.js';
import { liveRegistrationsFor } from '../hostOperations/launch.js';
import { partyJson } from './darkWorker.js';

export { HOST_LAPSED_EVENT_TYPE };

type Db = PrismaClient | Prisma.TransactionClient;

/** The closed set of reasons an episode ends (`chk_host_lapsed_episodes_shape`). */
export type HostLapsedEndReason = 'task-ended' | 'reassigned' | 'session' | 'launchable' | 'host-returned' | 'app-gone';

/** Tasks judged per pass: the rest wait for the next tick (the sweep runs every minute). */
const PASS_LIMIT = 500;

/** A session with no `ended_at`, never soft-deleted: "open" as everywhere in the host rules, never the 24-hour liveness (#1114). */
const hasOpenSession = (workerCol: string) => Prisma.sql`EXISTS (
  SELECT 1 FROM sessions s WHERE s.worker_id = ${Prisma.raw(workerCol)} AND s.ended_at IS NULL AND s.deleted_at IS NULL)`;

/** Is the worker launchable through a live host other than `exceptHostId`: the platform's own start predicate, `planStart`'s. */
async function launchableElsewhere(db: Db, appId: string, workerId: string, now: Date, exceptHostId: string | null): Promise<boolean> {
  const regs = await liveRegistrationsFor(db, appId, workerId, now);
  return regs.some((r) => r.worktrees.length > 0 && r.hostId !== exceptHostId);
}

type OpenEpisode = {
  id: string; appId: string; taskId: string; hostId: string; openedAt: Date; subjectWorkerId: string | null;
  status: string | null; assigneeWorkerId: string | null; appLive: boolean; open: boolean; removed: boolean;
};

/** Every open episode with what decides its end, in one read (never a loop of reads per row). */
async function loadOpenEpisodes(db: Db): Promise<OpenEpisode[]> {
  return db.$queryRaw<OpenEpisode[]>`
    SELECT ep.id, ep.app_id AS "appId", ep.task_id AS "taskId", ep.host_id AS "hostId", ep.opened_at AS "openedAt",
           e.subject_worker_id AS "subjectWorkerId", t.status, t.assignee_worker_id AS "assigneeWorkerId",
           (a.id IS NOT NULL AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL) AS "appLive",
           (e.subject_worker_id IS NOT NULL AND ${hasOpenSession('e.subject_worker_id')}) AS open,
           EXISTS (SELECT 1 FROM agent_team_hosts h WHERE h.app_id = ep.app_id AND h.host_id = ep.host_id AND h.removed_at IS NOT NULL) AS removed
    FROM host_lapsed_episodes ep
    JOIN agent_team_events e ON e.id = ep.event_id
    LEFT JOIN agent_tasks t ON t.id = ep.task_id
    LEFT JOIN apps a ON a.id = ep.app_id
    WHERE ep.ended_at IS NULL
    ORDER BY ep.id
    LIMIT ${PASS_LIMIT}`;
}

async function endEpisode(db: Db, id: string, reason: HostLapsedEndReason, now: Date): Promise<boolean> {
  const n = await db.$executeRaw`
    UPDATE host_lapsed_episodes SET ended_at = GREATEST(opened_at, ${toNaiveUtc(now)}::timestamp), ended_reason = ${reason}
    WHERE id = ${id} AND ended_at IS NULL`;
  return n > 0;
}

/**
 * End the open episodes whose condition is gone (the order is the rule's: the App, the task, the assignee, a session, another
 * host). The host's own return is ended where it happens, in {@link endEpisodesOfReturnedHost}. Returns how many ended.
 */
export async function endHostLapsedEpisodes(db: Db, now: Date): Promise<number> {
  let ended = 0;
  for (const ep of await loadOpenEpisodes(db)) {
    let reason: HostLapsedEndReason | null = null;
    if (!ep.appLive) reason = 'app-gone';
    else if (!ep.status || !['pending', 'started'].includes(ep.status)) reason = 'task-ended';
    else if (ep.assigneeWorkerId !== ep.subjectWorkerId) reason = 'reassigned';
    else if (ep.open) reason = 'session';
    else if (ep.subjectWorkerId && (await launchableElsewhere(db, ep.appId, ep.subjectWorkerId, now, ep.removed ? ep.hostId : null))) reason = 'launchable';
    if (reason && (await endEpisode(db, ep.id, reason, now))) ended += 1;
  }
  return ended;
}

type Candidate = { taskId: string; appId: string; workerId: string; hostId: string; label: string };

/** The tasks that qualify now and have no open episode for the host that lapsed: one (task, host) per task per pass. */
async function readCandidates(db: Db): Promise<Candidate[]> {
  return db.$queryRaw<Candidate[]>`
    SELECT DISTINCT ON (t.id) t.id AS "taskId", t.app_id AS "appId", t.assignee_worker_id AS "workerId", r.host_id AS "hostId", r.label
    FROM agent_tasks t
    JOIN apps a ON a.id = t.app_id AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL
    JOIN host_registration_workers hw ON hw.worker_id = t.assignee_worker_id
    JOIN host_registrations r ON r.id = hw.registration_id AND r.app_id = t.app_id AND r.lost_at IS NOT NULL
    WHERE t.status IN ('pending', 'started') AND t.assignee_worker_id IS NOT NULL
      AND NOT ${hasOpenSession('t.assignee_worker_id')}
      AND NOT EXISTS (SELECT 1 FROM host_lapsed_episodes ep WHERE ep.task_id = t.id AND ep.host_id = r.host_id AND ep.ended_at IS NULL)
    ORDER BY t.id, r.lost_at DESC, r.host_id
    LIMIT ${PASS_LIMIT}`;
}

/**
 * Raise the alarm and open the episode for one candidate, once. Re-decided under the task's lock: the task still the worker's
 * open task, no session, the host's registration still stamped lost, no open episode for it. SERIALIZABLE like every alarm
 * that names owner users (a merge of an account named in an open alarm is refused, so a raise racing one aborts on one
 * side); the next pass decides again. Returns the alarm's id, or null.
 */
async function raiseFor(db: PrismaClient, c: Candidate, now: Date): Promise<string | null> {
  try {
    return await db.$transaction(async (tx) => {
      const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM apps WHERE id = ${c.appId} AND deleted_at IS NULL AND uninstalled_at IS NULL FOR SHARE`;
      if (live.length === 0) return null;
      const [t] = await tx.$queryRaw<{ status: string; assignee: string | null }[]>`
        SELECT status, assignee_worker_id AS assignee FROM agent_tasks WHERE id = ${c.taskId} FOR SHARE`;
      if (!t || !['pending', 'started'].includes(t.status) || t.assignee !== c.workerId) return null;
      const [still] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT (NOT EXISTS (SELECT 1 FROM sessions s WHERE s.worker_id = ${c.workerId} AND s.ended_at IS NULL AND s.deleted_at IS NULL)
                AND EXISTS (SELECT 1 FROM host_registrations r JOIN host_registration_workers hw ON hw.registration_id = r.id
                            WHERE r.app_id = ${c.appId} AND r.host_id = ${c.hostId} AND r.lost_at IS NOT NULL AND hw.worker_id = ${c.workerId})
                AND NOT EXISTS (SELECT 1 FROM host_lapsed_episodes ep WHERE ep.task_id = ${c.taskId} AND ep.host_id = ${c.hostId} AND ep.ended_at IS NULL)) AS ok`;
      if (!still?.ok) return null;
      const chain = await ownerChain(tx, c.taskId);
      // The escalation step is the App's not-started window (cor:agt:050:19: "as the other stall alarms do").
      const sched = await tx.agentTaskStallSchedule.findUnique({ where: { appId: c.appId } });
      const windowMinutes = effectiveWindows(sched).notStartedMinutes;
      const eventId = generateId();
      // Closed words and ids only: the host's id and its label (every participant reads host registrations, cor:agt:070:01).
      const payload: Prisma.InputJsonObject = { hostId: c.hostId, hostLabel: c.label, windowMinutes };
      const inserted = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${c.appId}, ${HOST_LAPSED_EVENT_TYPE}, ${c.taskId}, ${c.workerId}, 'alarm', ${JSON.stringify(chain.map(partyJson))}::jsonb,
                ${JSON.stringify(payload)}::jsonb, ${toNaiveUtc(now)}::timestamp, ${toNaiveUtc(now)}::timestamp)
        ON CONFLICT (app_id, task_id, type, episode_start) DO NOTHING
        RETURNING id`;
      if (inserted.length === 0) return null;
      await tx.hostLapsedEpisode.create({ data: { id: generateId(), appId: c.appId, taskId: c.taskId, hostId: c.hostId, eventId, openedAt: now } });
      // cor:agt:050:19 — the nearest owner now; owner i falls due i windows later, unless acknowledged first.
      await tx.agentTeamAlarmSchedule.createMany({
        data: chain.map((_, i) => ({ eventId, chainIndex: i, dueAt: new Date(now.getTime() + i * windowMinutes * 60_000), wokenAt: i === 0 ? now : null })),
      });
      return eventId;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (err) {
    // A concurrent pass or a merge of an owner account: the next pass decides again. A second opener of the same (task, host)
    // loses on the partial unique index (23505, P2002).
    if (isSerializationFailure(err) || (err as { code?: unknown } | null)?.code === 'P2002') return null;
    throw err;
  }
}

/**
 * One pass, run by the minute sweep after it stamped the lapses: end the episodes whose condition is gone, then raise one
 * alarm for each task that qualifies now. Returns the ids of the alarms raised.
 */
export async function evaluateHostLapsed(db: PrismaClient, now: Date): Promise<string[]> {
  await endHostLapsedEpisodes(db, now);
  const raised: string[] = [];
  for (const c of await readCandidates(db)) {
    // Launchable through a live host after all (the same predicate the start uses): nothing is held, nothing to say.
    if (await launchableElsewhere(db, c.appId, c.workerId, now, null)) continue;
    try {
      const id = await raiseFor(db, c, now);
      if (id) raised.push(id);
    } catch (err) {
      console.error(`[host-lapsed] raising the alarm for task ${c.taskId} failed:`, err);
    }
  }
  return raised;
}

/**
 * The host registered again (inside {@link registerHost}'s transaction, after its row and worker list are written): end the
 * open episodes of every task held on it, EXCEPT a removed host's (it comes back only by a new join). Returns the held
 * tasks to start again, one per worker, a pending task first, for the caller to start after the commit.
 */
export async function endEpisodesOfReturnedHost(
  tx: Prisma.TransactionClient,
  a: { appId: string; hostId: string; now: Date },
): Promise<{ taskId: string; workerId: string }[]> {
  const rows = await tx.$queryRaw<{ taskId: string; workerId: string; pending: boolean; assignedAt: Date | null }[]>`
    UPDATE host_lapsed_episodes ep SET ended_at = GREATEST(ep.opened_at, ${toNaiveUtc(a.now)}::timestamp), ended_reason = 'host-returned'
    FROM agent_team_events e
    LEFT JOIN agent_tasks t ON t.id = e.task_id
    WHERE e.id = ep.event_id AND ep.app_id = ${a.appId} AND ep.host_id = ${a.hostId} AND ep.ended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM agent_team_hosts h WHERE h.app_id = ep.app_id AND h.host_id = ep.host_id AND h.removed_at IS NOT NULL)
    RETURNING ep.task_id AS "taskId", e.subject_worker_id AS "workerId", COALESCE(t.status = 'pending', false) AS pending, t.assigned_at AS "assignedAt"`;
  const byWorker = new Map<string, (typeof rows)[number]>();
  for (const r of rows.filter((x) => x.workerId).sort((x, y) => Number(y.pending) - Number(x.pending) || (x.assignedAt?.getTime() ?? 0) - (y.assignedAt?.getTime() ?? 0))) {
    if (!byWorker.has(r.workerId)) byWorker.set(r.workerId, r);
  }
  return [...byWorker.values()].map((r) => ({ taskId: r.taskId, workerId: r.workerId }));
}

/**
 * After the registration committed: start each held task's worker again, once, through `launchForAssignment` (held, no open
 * session, no start in flight, no stop signal, a live host with the worktree, the team not paused). It never throws, so one
 * task cannot stop the rest. Lazy import: launch.ts imports hosts.ts, which imports this file.
 */
export async function restartHeldTasks(db: PrismaClient, appId: string, held: { taskId: string; workerId: string }[], now: Date): Promise<string[]> {
  if (held.length === 0) return [];
  const { launchForAssignment } = await import('../hostOperations/launch.js');
  const issued: string[] = [];
  for (const h of held) {
    const op = await launchForAssignment(db, { appId, taskId: h.taskId, workerId: h.workerId }, now);
    if (op) issued.push(op);
  }
  return issued;
}
