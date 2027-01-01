/**
 * #1708 (Task Management T5) — task events as the second relevance source of
 * the due-wake computation (design:agent-tasks §6; the Tickers plan's §2 and
 * §12 Q7 left room for exactly this, so the router contract is unchanged).
 *
 * A worker who must act on a task is due at once, as if mentioned, under the
 * same wake-rate ceiling and daily budget (cor:agt:080:13, :15). These events
 * make their subject due:
 *
 * | Event                                   | Subject                                   | Reason          |
 * |-----------------------------------------|-------------------------------------------|-----------------|
 * | task.assigned / .reassigned / assignment.matched | the new assignee (the task's LATEST assignment only) | ASSIGNED / REASSIGNED / MATCHED |
 * | a child's task.finished / .cancelled    | the child's owner (050:16 r2) AND the parent's assignee (#4234, G7) | CHILD_FINISHED / CHILD_CANCELLED |
 * | an unacknowledged alarm                 | its currently-woken chain position, a worker (050:19) | ALARM |
 * | question.answered (#4431), on a task the question blocks | the task's CURRENT assignee (cor:agt:050:35) | ANSWERED |
 * | task.session-end-requested (#1709), when someone else ended the task, or (#4223) the task was reassigned away from the asked worker, or (#4265) that worker handed it back | the asked worker, while that session is open and the request unresolved (050:10) | END_SESSION |
 *
 * A wake for an event stays due until a wake proof naming it is acknowledged
 * (`worker_delivery_task_events.delivered_at`), or until it no longer asks
 * anything of the worker: the task (or a child's parent) ended, the assignment
 * moved on, or the worker itself acted on the task since. That last condition
 * also makes the source self-bounding: a task a worker is already working on
 * does not wake it at deploy.
 *
 * ALARMS are re-checked before every delivery (Rook §10 P3-1 on #1720): the
 * episode is still current (`currentAlarmEpisodes`, the evaluator's own rule),
 * which also requires the task to be open and the App installed; the App and
 * its org are live; and the alarm is unacknowledged. The worker's CURRENT
 * standing (not retired; its holder still an App participant) is the caller's
 * (`computeDueWakes`), never the sealed chain. A person in the chain is never
 * delivered to: they are skipped, and T2's escalation timer keeps running.
 *
 * Delivery is never an alarm acknowledgement (cor:agt:050:20). Nothing here
 * writes the alarm; `acknowledgeAlarm` stays the only way to stop a climb.
 */

import { workerDisplayName } from '../../../platform/lib/workerDisplayName.js';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { loadWorkersActivity } from '../../../platform/lib/workerActivity.js';
import { isWorkerDormant, toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { ASSIGNED_EVENT_TYPES, LEAD_CADENCE_EVENT_TYPES, PASSIVE_EVENT_TYPES, RELAUNCH_STUCK_EVENT_TYPE, WAKE_BUDGET_EVENT_TYPE, WAKE_CEILING_EVENT_TYPE } from '../../../platform/lib/agentTasks/events.js';
import { alarmEpisodeKey, currentAlarmEpisodes } from './stall.js';
import { SATURATION_EVENT_TYPE } from './saturation.js';
import { SUBSCRIBABLE_ALARM_TYPES } from './alarmWords.js';

import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';

/** #6571: the handle of the daily-budget alarm's task reason. The budget-spent exemption (`dueWakes.ts`) matches on it. */
export const WAKE_BUDGET_ALARM_HANDLE = 'WAKEBUDGET';
/** #8475: the handle of a saturation alarm's task reason (`alarm.saturation`). A client reads it; never rename it. */
export const SATURATION_ALARM_HANDLE = 'SATURATION';
/** #8475: the handle of the stale-sweep alarm's task reason (`alarm.stale-sweep`). A client reads it; never rename it. */
export const SWEEP_ALARM_HANDLE = 'SWEEP';
/** #8475: the handle of the host-delivery alarm's task reason (`alarm.host-delivery`). A client reads it; never rename it. */
export const HOST_DELIVERY_ALARM_HANDLE = 'HOSTDELIVERY';

export type TaskWakeEvent = 'ASSIGNED' | 'REASSIGNED' | 'MATCHED' | 'CHILD_FINISHED' | 'CHILD_CANCELLED' | 'ALARM' | 'END_SESSION' | 'ANSWERED' | 'REJECTED' | 'EVENT';

/** One event a worker is due a wake for. `chainIndex` is 0 except for an alarm's woken position. */
export type PendingTaskWake = {
  workerId: string;
  taskId: string;
  eventId: string;
  chainIndex: number;
  event: TaskWakeEvent;
  /** The team's own words for the task: what the nudge names (not event payload; cor:agt:050:11). */
  title: string;
  /** #2553: the task's handle (`AT3.405`), printed first in the nudge. */
  handle: string;
  at: Date;
  /** #4431: for ANSWERED, the code of the question answered (from the event; never the answer). Absent otherwise. */
  questionCode?: string | null;
  rejectionCode?: string | null;
  /** #6311: for EVENT, the event type a subscribed ticker named (`task.finished`). A code only, never the event's text. */
  eventType?: string;
  /** S7 (R90): the held count the assignment raise stored on the event (assigned events only). */
};

const ASSIGNED_KIND: Record<(typeof ASSIGNED_EVENT_TYPES)[number], TaskWakeEvent> = {
  'task.assigned': 'ASSIGNED',
  'task.reassigned': 'REASSIGNED',
  'assignment.matched': 'MATCHED',
};

/**
 * The task-less alarm types (#2755, #2014): how each one's nudge title and handle are built (words only, never evidence),
 * and, where delivery needs an open episode, the table of those episodes. Only the dark-worker alarm's episode is a condition (it ends when the worker
 * is no longer dark); the post-limit alarm is delivered and escalated until acknowledged, like any alarm.
 */
const TASKLESS_ALARMS = [
  { types: ['alarm.dark-worker'], handle: 'DARK', openEpisodes: 'dark_worker_episodes',
    title: Prisma.sql`sw.name || ' has gone dark (' || COALESCE(e.payload ->> 'reason', 'dark') || ')'` },
  // #2763: stops with its episode, which ends at the lead's next counted assignment. #4375: both spellings of the type
  // (the legacy one for alarms raised before the rename) wake the same way.
  // One entry, so the handle is declared once (#4950).
  { types: LEAD_CADENCE_EVENT_TYPES, handle: 'CADENCE', openEpisodes: 'lead_cadence_episodes',
    title: Prisma.sql`sw.name || ' has stopped assigning work'` },
  { types: ['alarm.post-limit'], handle: 'LIMIT', openEpisodes: null,
    title: Prisma.sql`sw.name || '''s team-chat post was refused by the post limit' || CASE WHEN e.payload ->> 'limit' IS NULL THEN '' ELSE ' (' || (e.payload ->> 'limit') || ')' END` },
  // #5900: delivered and escalated until acknowledged, like the post-limit alarm; its episode only de-duplicates. Words only.
  { types: [WAKE_CEILING_EVENT_TYPE], handle: 'CEILING', openEpisodes: null,
    title: Prisma.sql`sw.name || ' has been held by the wake-rate ceiling for a sustained run'` },
  // #4231: delivered and escalated until acknowledged; its episode only de-duplicates.
  { types: ['alarm.start-failing'], handle: 'START', openEpisodes: null,
    title: Prisma.sql`sw.name || '''s platform starts keep failing'` },
  // #5704: stops with its episode (a relaunch, an agent seen again, its session active or ended, and the rest of
  // relaunchStuck.ts). The title names no repair code: those are evidence, for readers of the worker's internals only.
  { types: [RELAUNCH_STUCK_EVENT_TYPE], handle: 'RELAUNCH', openEpisodes: 'relaunch_stuck_episodes',
    title: Prisma.sql`sw.name || '''s host still cannot bring it back'` },
] as const;

/** The SQL list of one task-less alarm's type spellings. */
const alarmTypes = (t: { types: readonly string[] }) => Prisma.join(t.types.map((type) => Prisma.sql`${type}::text`));

const OPEN = Prisma.sql`('pending', 'started')`;

/** #4234 (G7): a child's end, finished or cancelled, and the wake event each one is. */
const CHILD_END_KIND = { 'task.finished': 'CHILD_FINISHED', 'task.cancelled': 'CHILD_CANCELLED' } as const;
const CHILD_END_TYPES = Object.keys(CHILD_END_KIND) as Array<keyof typeof CHILD_END_KIND>;

/** The App row of `t` is live: not deleted, not uninstalled, its org (if any) not deleted. */
const liveApp = (t: string) => Prisma.sql`EXISTS (
  SELECT 1 FROM apps a LEFT JOIN organizations o ON o.id = a.organization_id
  WHERE a.id = ${Prisma.raw(t)}.app_id AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL
    AND (a.organization_id IS NULL OR o.deleted_at IS NULL))`;

/** Not yet delivered to this worker at this position. */
const undelivered = (worker: string, event: string, chainIndex: string) => Prisma.sql`NOT EXISTS (
  SELECT 1 FROM worker_delivery_task_events d
  WHERE d.worker_id = ${Prisma.raw(worker)} AND d.event_id = ${Prisma.raw(event)}
    AND d.chain_index = ${Prisma.raw(chainIndex)} AND d.delivered_at IS NOT NULL)`;

/**
 * The task wakes each of `workerIds` is due, oldest first. Who may READ them
 * is the caller's to decide (cor:agt:050:21, :080:23): this only says what is
 * pending. Workers of another App never match (`w.app_id = t.app_id`). #4202: nor does an event of another App
 * naming the task (`e.app_id = t.app_id`; `agent_team_events.task_id` has no foreign key): it wakes nobody, carries no
 * task metadata and suppresses no wake (cor:agt:050:01, :19, :21).
 */
export async function pendingTaskWakes(db: Db, workerIds: string[], now: Date): Promise<Map<string, PendingTaskWake[]>> {
  const out = new Map<string, PendingTaskWake[]>();
  if (workerIds.length === 0) return out;
  const ids = Prisma.join(workerIds);
  // #7092: the workers' own Apps, read first so that every query below starts inside them. Each already ends at
  // `w.app_id = <the event's or task's App>`, so this removes no row; without it a three-worker App's read walked every
  // App's open alarms and tasks, once per App on every evaluator pass.
  const appRows = await db.worker.findMany({ where: { id: { in: workerIds } }, select: { appId: true }, distinct: ['appId'] });
  if (appRows.length === 0) return out;
  const apps = Prisma.join(appRows.map((a) => a.appId));
  const assignedTypes = Prisma.join([...ASSIGNED_EVENT_TYPES]);

  type Row = { workerId: string; taskId: string; eventId: string; type: string; title: string; handle: string; at: Date };
  const [assigned, finished, alarms, endSession, darkAlarms, answered, saturationAlarms, budgetAlarms, rejected] = await Promise.all([
    // The task's LATEST assignment event, to its current worker assignee, who has not acted on the task since
    // (an assignment the worker made itself counts as acting: `>=` includes the event).
    db.$queryRaw<Row[]>(Prisma.sql`
      WITH latest AS (
        SELECT DISTINCT ON (e.task_id) e.id, e.task_id, e.type, e.subject_worker_id, e.created_at, e.payload
        FROM agent_team_events e
        JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
        WHERE t.app_id IN (${apps}) AND t.assignee_worker_id IN (${ids}) AND t.status IN ${OPEN} AND e.type IN (${assignedTypes})
        ORDER BY e.task_id, e.created_at DESC, e.id DESC
      )
      SELECT l.subject_worker_id AS "workerId", t.id AS "taskId", l.id AS "eventId", l.type, t.title, t.handle, l.created_at AS at
      FROM latest l
      JOIN agent_tasks t ON t.id = l.task_id
      JOIN workers w ON w.id = l.subject_worker_id AND w.app_id = t.app_id
      WHERE l.subject_worker_id = t.assignee_worker_id
        AND ${liveApp('t')}
        AND NOT EXISTS (SELECT 1 FROM agent_team_events x
                        WHERE x.task_id = t.id AND x.app_id = t.app_id AND x.actor_worker_id = l.subject_worker_id AND x.created_at >= l.created_at AND x.type NOT LIKE 'app.%' AND x.type NOT IN (${Prisma.join([...PASSIVE_EVENT_TYPES])}))
        AND ${undelivered('l.subject_worker_id', 'l.id', '0')}`),
    // A child's end (finished or cancelled), for each of two subjects: the child's owner (cor:agt:050:16 r2) and the
    // parent's CURRENT assignee (#4234, Holger's G7 ruling: a running implementer waiting on its review, QA and merge
    // tasks is woken by each one's end, so it never polls). The UNION makes one subject of the usual case, where the
    // parent's assignee made the child and owns it. Each subject's wake holds while the parent is open and that
    // subject has not acted on the parent since; a subject who ended the child itself already knows.
    // #6855: the MATERIALIZED steps keep workers, Apps and events out of the family step, so they are joined only to
    // children of open parents. In one step, a planner that misjudges `agent_tasks` joins every worker to every task of
    // the App before it looks at the parent (20 s at production's row counts).
    db.$queryRaw<Row[]>(Prisma.sql`
      WITH family AS MATERIALIZED (
        SELECT c.id, c.app_id, c.title, c.handle, c.owner_worker_id,
               p.id AS parent_id, p.app_id AS parent_app_id, p.assignee_worker_id AS parent_assignee_worker_id
        FROM agent_tasks p
        JOIN agent_tasks c ON c.parent_task_id = p.id
        WHERE p.status IN ${OPEN} AND c.app_id IN (${apps}) AND (c.owner_worker_id IN (${ids}) OR p.assignee_worker_id IN (${ids}))
      ), ended AS MATERIALIZED (
        SELECT c.*, s.wid, e.id AS event_id, e.type, e.created_at AS ended_at
        FROM family c
        CROSS JOIN LATERAL (SELECT c.owner_worker_id AS wid UNION SELECT c.parent_assignee_worker_id) s
        JOIN agent_team_events e ON e.task_id = c.id AND e.app_id = c.app_id
        WHERE e.type IN (${Prisma.join([...CHILD_END_TYPES])}) AND s.wid IN (${ids})
          AND e.actor_worker_id IS DISTINCT FROM s.wid
      )
      SELECT en.wid AS "workerId", en.id AS "taskId", en.event_id AS "eventId", en.type, en.title, en.handle, en.ended_at AS at
      FROM ended en
      JOIN workers w ON w.id = en.wid AND w.app_id = en.app_id
      WHERE ${liveApp('en')}
        AND NOT EXISTS (SELECT 1 FROM agent_team_events x
                        WHERE x.task_id = en.parent_id AND x.app_id = en.parent_app_id AND x.actor_worker_id = en.wid AND x.created_at >= en.ended_at AND x.type NOT LIKE 'app.%' AND x.type NOT IN (${Prisma.join([...PASSIVE_EVENT_TYPES])}))
        AND ${undelivered('en.wid', 'en.event_id', '0')}`),
    // An unacknowledged alarm's highest woken chain position, when that position names one of these workers.
    db.$queryRaw<(Row & { chainIndex: number; episodeStart: Date | null })[]>(Prisma.sql`
      SELECT (e.chain -> s.idx ->> 'workerId') AS "workerId", t.id AS "taskId", e.id AS "eventId", e.type, t.title, t.handle,
             e.created_at AS at, s.idx AS "chainIndex", e.episode_start AS "episodeStart"
      FROM agent_team_events e
      JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
      JOIN LATERAL (SELECT max(chain_index) AS idx FROM agent_team_alarm_schedule
                    WHERE event_id = e.id AND woken_at IS NOT NULL) s ON s.idx IS NOT NULL
      JOIN workers w ON w.id = (e.chain -> s.idx ->> 'workerId') AND w.app_id = e.app_id
      WHERE e.app_id IN (${apps}) AND t.app_id IN (${apps}) AND e.severity = 'alarm' AND e.acknowledged_at IS NULL AND t.status IN ${OPEN}
        AND (e.chain -> s.idx ->> 'workerId') IN (${ids})
        AND ${liveApp('t')}
        AND ${undelivered("(e.chain -> s.idx ->> 'workerId')", 'e.id', 's.idx')}`),
    // #1709 (cor:agt:050:10): a request that the assignee end its session, while the request is open and that
    // session still is. Only when someone else ended the task (a cancellation): a worker that finished its own task
    // reads the request on the task it just finished.
    db.$queryRaw<Row[]>(Prisma.sql`
      SELECT q.worker_id AS "workerId", t.id AS "taskId", q.event_id AS "eventId", 'task.session-end-requested' AS type,
             t.title, t.handle, q.requested_at AS at
      FROM task_session_end_requests q
      JOIN agent_tasks t ON t.id = q.task_id
      JOIN sessions s ON s.id = q.session_id AND s.ended_at IS NULL AND s.deleted_at IS NULL
      JOIN workers w ON w.id = q.worker_id AND w.app_id = t.app_id
      WHERE q.worker_id IN (${ids}) AND q.resolved_at IS NULL
        -- #4223: or the task is no longer the asked worker's (reassigned away from a short-lived worker, even by that
        -- worker itself): it has no task to read the request on, so it is always woken. #4265: a hand-back too, which
        -- the asked worker always makes itself and which leaves the task with no assignee (NULL is distinct).
        AND (q.requested_by_worker_id IS DISTINCT FROM q.worker_id OR t.assignee_worker_id IS DISTINCT FROM q.worker_id)
        AND ${liveApp('t')}
        AND ${undelivered('q.worker_id', 'q.event_id', '0')}`),
    // #2755, #2014: a task-less alarm (dark worker, post limit). Its nudge is built from the worker's name and words only,
    // never evidence; `taskId` carries the ALARM's id. What differs per type is the table above: how the title and handle
    // are built, and whether delivery needs an open episode (a dark-worker alarm stops with its episode; a post-limit
    // alarm stays open until acknowledged, its episode only de-duplicates it).
    // #7092: an alarm that stops with its episode is found FROM the open episodes (a handful; a partial unique index holds
    // them), never by asking each unacknowledged alarm of that type for its episode: nearly all of those ended long ago.
    db.$queryRaw<(Row & { chainIndex: number })[]>(Prisma.sql`
      WITH raised AS MATERIALIZED (
        ${Prisma.join([
          ...TASKLESS_ALARMS.flatMap((t) => (t.openEpisodes === null ? [] : [Prisma.sql`
        SELECT e.* FROM ${Prisma.raw(t.openEpisodes)} ep JOIN agent_team_events e ON e.id = ep.event_id
        WHERE ep.ended_at IS NULL AND e.type IN (${alarmTypes(t)})`])),
          Prisma.sql`
        SELECT e.* FROM agent_team_events e
        WHERE e.type IN (${Prisma.join(TASKLESS_ALARMS.filter((t) => t.openEpisodes === null).map(alarmTypes))})
          AND e.severity = 'alarm' AND e.acknowledged_at IS NULL`,
        ], ' UNION ALL ')}
      )
      SELECT (e.chain -> s.idx ->> 'workerId') AS "workerId", e.id AS "taskId", e.id AS "eventId", e.type,
             CASE ${Prisma.join(TASKLESS_ALARMS.map((t) => Prisma.sql`WHEN e.type IN (${alarmTypes(t)}) THEN ${t.title}`), ' ')} END AS title,
             CASE ${Prisma.join(TASKLESS_ALARMS.map((t) => Prisma.sql`WHEN e.type IN (${alarmTypes(t)}) THEN ${t.handle}::text`), ' ')} END AS handle,
             e.created_at AS at, s.idx AS "chainIndex"
      FROM raised e
      JOIN workers sw ON sw.id = e.subject_worker_id
      JOIN LATERAL (SELECT max(chain_index) AS idx FROM agent_team_alarm_schedule
                    WHERE event_id = e.id AND woken_at IS NOT NULL) s ON s.idx IS NOT NULL
      JOIN workers w ON w.id = (e.chain -> s.idx ->> 'workerId') AND w.app_id = e.app_id
      WHERE e.app_id IN (${apps}) AND e.severity = 'alarm' AND e.acknowledged_at IS NULL
        AND (e.chain -> s.idx ->> 'workerId') IN (${ids})
        AND ${liveApp('e')}
        AND ${undelivered("(e.chain -> s.idx ->> 'workerId')", 'e.id', 's.idx')}`),
    // #4431 (Questions S7, cor:agt:050:35): an answer to a question that blocks an open task wakes the
    // task's CURRENT assignee (so a task reassigned before the answer wakes its new one), until delivered or that worker
    // acts on the task since. Only an answer: a take-back (question.answer-retracted) is history and wakes nobody. Each
    // answer is its own event, so a re-answer wakes again. The nudge names the task; the event carries no answer.
    db.$queryRaw<(Row & { questionCode: string | null })[]>(Prisma.sql`
      SELECT t.assignee_worker_id AS "workerId", t.id AS "taskId", e.id AS "eventId", e.type, t.title, t.handle, e.created_at AS at,
             e.payload ->> 'code' AS "questionCode"
      FROM agent_team_events e
      JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
      JOIN workers w ON w.id = t.assignee_worker_id AND w.app_id = t.app_id
      WHERE e.type = 'question.answered' AND t.app_id IN (${apps}) AND t.assignee_worker_id IN (${ids}) AND t.status IN ${OPEN}
        AND ${liveApp('t')}
        AND NOT EXISTS (SELECT 1 FROM agent_team_events x
                        WHERE x.task_id = t.id AND x.app_id = t.app_id AND x.actor_worker_id = t.assignee_worker_id AND x.created_at >= e.created_at AND x.type NOT LIKE 'app.%' AND x.type NOT IN (${Prisma.join([...PASSIVE_EVENT_TYPES])}))
        AND ${undelivered('t.assignee_worker_id', 'e.id', '0')}`),
    // #4777 (cor:agt:060:16): a saturation alarm wakes EVERY worker its chain names, each through its own row, all woken
    // when the alarm was raised: never the highest position only, and never a climb. The wake is due while the alarm's
    // saturation episode is open (like the dark-worker alarm's): once the combination can be given work again there is
    // nothing to wake for, and the scan starts from the open episodes only (at most one per combination). Acknowledging
    // changes nothing else (:16), so an acknowledged alarm's wake stays due while its episode is open. The App must be
    // live. Words only: the nudge names the combination from the payload, never evidence. Who is never due
    // (cor:agt:080:11) is the caller's.
    db.$queryRaw<(Row & { chainIndex: number })[]>(Prisma.sql`
      SELECT (e.chain -> s.chain_index ->> 'workerId') AS "workerId", e.id AS "taskId", e.id AS "eventId", e.type,
             'Saturation: no work could be given to ' || COALESCE(e.payload ->> 'family', 'any family') || ' / '
               || COALESCE(e.payload ->> 'tier', 'any tier') || ' / ' || COALESCE(e.payload ->> 'role', 'any role') AS title,
             ${SATURATION_ALARM_HANDLE}::text AS handle, e.created_at AS at, s.chain_index AS "chainIndex"
      FROM saturation_episodes ep
      JOIN agent_team_events e ON e.id = ep.event_id AND e.app_id = ep.app_id
      JOIN agent_team_alarm_schedule s ON s.event_id = e.id AND s.woken_at IS NOT NULL
      JOIN workers w ON w.id = (e.chain -> s.chain_index ->> 'workerId') AND w.app_id = e.app_id
      WHERE ep.app_id IN (${apps}) AND ep.ended_at IS NULL AND e.type = ${SATURATION_EVENT_TYPE} AND e.severity = 'alarm'
        AND (e.chain -> s.chain_index ->> 'workerId') IN (${ids})
        AND ${liveApp('e')}
        AND ${undelivered("(e.chain -> s.chain_index ->> 'workerId')", 'e.id', 's.chain_index')}`),
    // #5900 (cor:agt:080:15, QBP): the daily-budget alarm follows the saturation route: every worker its chain names (the App's
    // `saturation_wake_roles` at the raise) through its own row, all woken at the raise, never a climb. It has no episode:
    // it is an ordinary alarm, due until delivered or acknowledged. Words only: the nudge names no worker or ticker.
    db.$queryRaw<(Row & { chainIndex: number })[]>(Prisma.sql`
      SELECT (e.chain -> s.chain_index ->> 'workerId') AS "workerId", e.id AS "taskId", e.id AS "eventId", e.type,
             'The daily wake budget is spent' AS title, ${WAKE_BUDGET_ALARM_HANDLE}::text AS handle, e.created_at AS at, s.chain_index AS "chainIndex"
      FROM agent_team_events e
      JOIN agent_team_alarm_schedule s ON s.event_id = e.id AND s.woken_at IS NOT NULL
      JOIN workers w ON w.id = (e.chain -> s.chain_index ->> 'workerId') AND w.app_id = e.app_id
      WHERE e.app_id IN (${apps}) AND e.type = ${WAKE_BUDGET_EVENT_TYPE} AND e.severity = 'alarm' AND e.acknowledged_at IS NULL
        AND (e.chain -> s.chain_index ->> 'workerId') IN (${ids})
        AND ${liveApp('e')}
        AND ${undelivered("(e.chain -> s.chain_index ->> 'workerId')", 'e.id', 's.chain_index')}`),
    // A rejection is delivered to its snapshotted worker recipients once each, regardless of later task moves.
    db.$queryRaw<(Row & { rejectionCode: string })[]>(Prisma.sql`
      SELECT w.id AS "workerId", t.id AS "taskId", e.id AS "eventId", e.type, t.title, t.handle, e.created_at AS at,
             e.payload ->> 'code' AS "rejectionCode"
      FROM agent_team_events e
      JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
      JOIN worker_delivery_task_events d ON d.event_id = e.id AND d.chain_index = 0 AND d.delivered_at IS NULL
      JOIN workers w ON w.id = d.worker_id AND w.app_id = t.app_id
      WHERE e.type = 'task.rejected' AND w.id IN (${ids}) AND ${liveApp('t')}
        AND ${undelivered('w.id', 'e.id', '0')}`),
  ]);

  const current = await currentAlarmEpisodes(db, alarms, now);
  const push = (w: PendingTaskWake) => out.set(w.workerId, [...(out.get(w.workerId) ?? []), w]);
  for (const r of assigned) {
    push({ workerId: r.workerId, taskId: r.taskId, eventId: r.eventId, title: r.title, handle: r.handle, at: r.at, chainIndex: 0,
      event: ASSIGNED_KIND[r.type as keyof typeof ASSIGNED_KIND] });
  }
  for (const r of finished) push({ ...r, chainIndex: 0, event: CHILD_END_KIND[r.type as keyof typeof CHILD_END_KIND] });
  for (const r of endSession) push({ ...r, chainIndex: 0, event: 'END_SESSION' });
  for (const r of answered) push({ ...r, chainIndex: 0, event: 'ANSWERED' });
  for (const r of rejected) push({ ...r, chainIndex: 0, event: 'REJECTED' });
  for (const r of alarms) {
    if (!r.episodeStart || !current.has(alarmEpisodeKey(r.taskId, r.type, r.episodeStart))) continue;
    push({ workerId: r.workerId, taskId: r.taskId, eventId: r.eventId, title: r.title, handle: r.handle, at: r.at, chainIndex: r.chainIndex, event: 'ALARM' });
  }
  for (const r of [...saturationAlarms, ...budgetAlarms]) {
    push({ workerId: r.workerId, taskId: r.taskId, eventId: r.eventId, title: r.title, handle: r.handle, at: r.at, chainIndex: r.chainIndex, event: 'ALARM' });
  }
  for (const r of darkAlarms) {
    push({ workerId: r.workerId, taskId: r.taskId, eventId: r.eventId, title: r.title, handle: r.handle, at: r.at, chainIndex: r.chainIndex, event: 'ALARM' });
  }
  for (const list of out.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime() || a.eventId.localeCompare(b.eventId) || a.chainIndex - b.chainIndex);
  }
  return out;
}

/** #6262 — what a wake says about its alarm: the event type and, as an id and a name only, the worker it concerns. */
export type DueAlarm = { type: string; subjectWorker: { id: string; name: string } | null };

/**
 * #6262 — the alarms of `appId` behind `eventIds`, by event id. Read from the alarm event itself, so the subject is the
 * worker it was raised about, whoever the task's assignee is now. A subject that is not a worker of this App is null.
 * Never the payload. Who may read them is the caller's to decide, as for {@link pendingTaskWakes}.
 */
export async function loadDueAlarms(db: Db, appId: string, eventIds: string[]): Promise<Map<string, DueAlarm>> {
  if (eventIds.length === 0) return new Map();
  const events = await db.agentTeamEvent.findMany({
    where: { id: { in: eventIds }, appId },
    select: { id: true, type: true, subjectWorkerId: true },
  });
  const subjectIds = events.flatMap((e) => (e.subjectWorkerId ? [e.subjectWorkerId] : []));
  const workers = new Map(
    (await db.worker.findMany({ where: { id: { in: subjectIds }, appId }, select: { id: true, name: true, slug: true, app: { select: { urn: true } } } })).map((w) => [w.id, { id: w.id, name: workerDisplayName(w, w.app.urn) }]),
  );
  return new Map(events.map((e) => [e.id, { type: e.type, subjectWorker: workers.get(e.subjectWorkerId ?? '') ?? null }]));
}

/**
 * #5794 — the chain index a SUBSCRIBER's delivery of an alarm is recorded at in `worker_delivery_task_events`. A chain's own
 * positions are small non-negative integers (the wake proof requires one), so this one cannot collide with a chain wake of
 * the same alarm, and a delivery at either position is "delivered" for the other (see `pendingSubscribedAlarmWakes`).
 */
export const SUBSCRIBER_ALARM_CHAIN_INDEX = 1_000_000;

/** Subscribed-alarm candidates are read in pages of this size, oldest first, by a keyset cursor. */
const SUBSCRIBED_ALARM_PAGE = 500;
/**
 * At most this many pages per call (so at most PAGE x PAGES candidates are examined; the rest wait for a later call).
 * A page whose rows the episode-currency check then drops is skipped past, so alarms that are never delivered cannot keep a
 * window full and starve a newer one (Rook SEC10 P2-1 on #5836); the per-subscription (types, since) rule is applied in SQL.
 */
const SUBSCRIBED_ALARM_PAGES_MAX = 20;

/** One live, due subscription of a worker to alarm kinds: the event types it names and when it began. */
export type AlarmSubscription = { types: readonly string[]; since: Date };

/**
 * #5794 (cor:agt:080:10; the 2026-11-22 lead-cadence outcome, point 2): the alarms a worker is due a wake for because a
 * ticker it is subscribed to names the alarm's kind as a reason. The caller passes only subscriptions that are due at this
 * tick (live, enabled, not stopped, a tick newer than the last acknowledged) and decides who may READ them (the App's
 * events, cor:agt:050:21): this only says what is pending, as `pendingTaskWakes` does.
 *
 * - An alarm holds for a worker ONCE: raised at or after the SUBSCRIPTION began (an alarm raised before it never wakes; the start is the subscription's, not the kind's: adding an alarm kind to a ticker a worker already subscribes to also wakes it for that kind's alarms raised since the subscription began that are still open and unacknowledged. Proposed, for Holger to confirm; the safeguard is the wider-edit check on adding a reason, cor:agt:080:20), of a writable kind
 *   (`team.dark` and the legacy cadence spelling never match), in the worker's own App, unacknowledged, still current
 *   (the same episode rules as the chain's own wake: an open task, an open episode), the App live, and not yet delivered to
 *   this worker at ANY chain position, so a subscriber who is also in the chain is woken once. Acknowledging the wake records
 *   the delivery at {@link SUBSCRIBER_ALARM_CHAIN_INDEX}, so no later tick holds the same alarm again.
 * - Delivery is never an alarm acknowledgement, and a subscription adds no right to acknowledge (cor:agt:050:20).
 * - The nudge is built from words only (the task's title, a worker's name), never evidence.
 */
export async function pendingSubscribedAlarmWakes(
  db: Db, appId: string, workers: Array<{ workerId: string; subscriptions: AlarmSubscription[] }>, now: Date,
): Promise<Map<string, PendingTaskWake[]>> {
  const out = new Map<string, PendingTaskWake[]>();
  const spec = workers
    .map((w) => ({
      worker_id: w.workerId,
      types: [...new Set(w.subscriptions.flatMap((s) => s.types).filter((t) => SUBSCRIBABLE_ALARM_TYPES.includes(t)))],
      since: w.subscriptions.length === 0 ? null : new Date(Math.min(...w.subscriptions.map((s) => s.since.getTime()))).toISOString(),
      // Each subscription's own kinds and start, so SQL applies the exact rule before any page limit.
      subs: w.subscriptions.map((s) => ({
        types: s.types.filter((t) => SUBSCRIBABLE_ALARM_TYPES.includes(t)), since: s.since.toISOString(),
      })).filter((s) => s.types.length > 0),
    }))
    .filter((w) => w.types.length > 0 && w.since !== null);
  if (spec.length === 0) return out;

  type Row = { workerId: string; eventId: string; type: string; taskId: string | null; taskTitle: string | null; taskHandle: string | null; title: string | null; handle: string | null; at: Date; episodeStart: Date | null };
  const readPage = (after: { at: Date; eventId: string; workerId: string } | null) => db.$queryRaw<Row[]>(Prisma.sql`
    SELECT w.worker_id AS "workerId", e.id AS "eventId", e.type, e.task_id AS "taskId", t.title AS "taskTitle", t.handle AS "taskHandle",
           CASE ${Prisma.join(TASKLESS_ALARMS.map((a) => Prisma.sql`WHEN e.type IN (${alarmTypes(a)}) THEN ${a.title}`), ' ')}
                WHEN e.type = ${SATURATION_EVENT_TYPE} THEN 'Saturation: no work could be given to ' || COALESCE(e.payload ->> 'family', 'any family') || ' / '
                  || COALESCE(e.payload ->> 'tier', 'any tier') || ' / ' || COALESCE(e.payload ->> 'role', 'any role')
                WHEN e.type = ${WAKE_BUDGET_EVENT_TYPE} THEN 'The daily wake budget is spent'
                WHEN e.type = 'alarm.stale-sweep' THEN 'A host stopped reporting'
                WHEN e.type = 'alarm.host-delivery' THEN 'A host stopped delivering wakes and chat' END AS title,
           CASE ${Prisma.join(TASKLESS_ALARMS.map((a) => Prisma.sql`WHEN e.type IN (${alarmTypes(a)}) THEN ${a.handle}::text`), ' ')}
                WHEN e.type = ${SATURATION_EVENT_TYPE} THEN ${SATURATION_ALARM_HANDLE}::text WHEN e.type = ${WAKE_BUDGET_EVENT_TYPE} THEN ${WAKE_BUDGET_ALARM_HANDLE}::text WHEN e.type = 'alarm.stale-sweep' THEN ${SWEEP_ALARM_HANDLE}::text
                WHEN e.type = 'alarm.host-delivery' THEN ${HOST_DELIVERY_ALARM_HANDLE}::text END AS handle,
           e.created_at AS at, e.episode_start AS "episodeStart"
    FROM jsonb_to_recordset(${JSON.stringify(spec)}::jsonb) AS w(worker_id text, types jsonb, since timestamp, subs jsonb)
    JOIN workers ww ON ww.id = w.worker_id AND ww.app_id = ${appId} AND ww.retired_at IS NULL
    JOIN agent_team_events e ON e.app_id = ${appId} AND e.severity = 'alarm' AND e.acknowledged_at IS NULL AND e.created_at >= w.since
         AND e.type IN (SELECT jsonb_array_elements_text(w.types))
         AND EXISTS (SELECT 1 FROM jsonb_to_recordset(w.subs) AS s(types jsonb, since timestamp)
                     WHERE e.created_at >= s.since AND e.type IN (SELECT jsonb_array_elements_text(s.types)))
    LEFT JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
    LEFT JOIN workers sw ON sw.id = e.subject_worker_id AND sw.app_id = e.app_id
    LEFT JOIN dark_worker_episodes d ON d.event_id = e.id
    LEFT JOIN lead_cadence_episodes c ON c.event_id = e.id
    LEFT JOIN saturation_episodes ep ON ep.event_id = e.id
    LEFT JOIN relaunch_stuck_episodes rs ON rs.event_id = e.id
    LEFT JOIN host_delivery_episodes hd ON hd.event_id = e.id
    WHERE ${liveApp('e')}
      AND (CASE WHEN e.task_id IS NOT NULL THEN t.id IS NOT NULL AND t.status IN ${OPEN}
                ELSE (e.type <> 'alarm.dark-worker' OR (d.id IS NOT NULL AND d.ended_at IS NULL))
                 AND (e.type NOT IN (${Prisma.join(LEAD_CADENCE_EVENT_TYPES.map((x) => Prisma.sql`${x}::text`))}) OR (c.id IS NOT NULL AND c.ended_at IS NULL))
                 AND (e.type <> ${SATURATION_EVENT_TYPE} OR (ep.id IS NOT NULL AND ep.ended_at IS NULL))
                 AND (e.type <> ${RELAUNCH_STUCK_EVENT_TYPE} OR (rs.id IS NOT NULL AND rs.ended_at IS NULL))
                 AND (e.type <> 'alarm.host-delivery' OR (hd.id IS NOT NULL AND hd.ended_at IS NULL)) END)
      AND NOT EXISTS (SELECT 1 FROM worker_delivery_task_events x WHERE x.worker_id = w.worker_id AND x.event_id = e.id AND x.delivered_at IS NOT NULL)
      AND (${after === null ? Prisma.sql`TRUE` : Prisma.sql`(e.created_at, e.id, w.worker_id) > (${toNaiveUtc(after.at)}::timestamp, ${after.eventId}, ${after.workerId})`})
    ORDER BY e.created_at, e.id, w.worker_id
    LIMIT ${SUBSCRIBED_ALARM_PAGE}`);

  const subsOf = new Map(workers.map((w) => [w.workerId, w.subscriptions]));
  let after: { at: Date; eventId: string; workerId: string } | null = null;
  for (let page = 0; page < SUBSCRIBED_ALARM_PAGES_MAX; page++) {
  const rows: Row[] = await readPage(after);
  if (rows.length === 0) break;
  const current = await currentAlarmEpisodes(db, rows.filter((r) => r.taskId).map((r) => ({ taskId: r.taskId!, type: r.type, episodeStart: r.episodeStart })), now);
  for (const r of rows) {
    if (r.taskId && (!r.episodeStart || !current.has(alarmEpisodeKey(r.taskId, r.type, r.episodeStart)))) continue;
    // The exact rule per subscription: some due subscription names THIS kind and began at or before the alarm.
    if (!(subsOf.get(r.workerId) ?? []).some((s) => s.types.includes(r.type) && s.since.getTime() <= r.at.getTime())) continue;
    const wake: PendingTaskWake = {
      workerId: r.workerId, taskId: r.taskId ?? r.eventId, eventId: r.eventId, chainIndex: SUBSCRIBER_ALARM_CHAIN_INDEX, event: 'ALARM',
      title: r.taskTitle ?? r.title ?? 'An alarm was raised', handle: r.taskHandle ?? r.handle ?? 'ALARM', at: r.at,
    };
    out.set(r.workerId, [...(out.get(r.workerId) ?? []), wake]);
  }
  if (rows.length < SUBSCRIBED_ALARM_PAGE) break;
  const last = rows[rows.length - 1]!;
  after = { at: last.at, eventId: last.eventId, workerId: last.workerId };
  }
  return out;
}

/** One live, due subscription of a worker to task and assignment event codes: the types, when it began, and the ticker's two filters. */
export type EventSubscription = {
  types: readonly string[]; since: Date; tag: string | null; assigneeRole: string | null;
  /** #9339: wake only for a task the worker owns that the matcher gave to another worker (the ticker's `eventOwnTasksOnly`). */
  ownTasksOnly?: boolean;
};

/**
 * #6311 (hrn:node:hadronmemory.com:specs:cor:agt:080:01 and :10, Proposed; QFF A, QBR A): the task and assignment events a worker is due a wake for because a
 * ticker it is subscribed to names the event's code (`eventReasons`). As `pendingSubscribedAlarmWakes`, the caller passes only
 * the subscriptions due at this tick and decides who may READ them (the App's tasks, cor:agt:050:21): this only says what is pending.
 *
 * - An event holds for a worker ONCE: of a named type, in the worker's own App, on a task of this App whose App is live, created at
 *   or after the later of the subscription's start and the ticker's `eventSince`, and not yet delivered to this worker at ANY chain
 *   position, so a worker subscribed twice (directly and through its role list) is woken once, as is one that already has the
 *   same event as a built-in task wake. A passive type wakes like any other: passivity only keeps it from counting as activity.
 * - The filters are the ticker's own and all that are set must match: the task carries the tag; the task's CURRENT assignee holds
 *   the role (case-insensitive). With no assignee a role filter matches nothing.
 * - #9339 (`ownTasksOnly`, design A of QAOB): the event is an `assignment.matched` for a task THIS worker owns, now held by a DIFFERENT
 *   worker, the very worker the event named, with no later assignment event; the task is open; the owner has not acted on it since
 *   (no later event with the owner as actor, the rule the built-in assignment wakes use); and the match was not named in the answer to
 *   the owner's own create call (`answeredWorkerId` on the payload, a marker, never a delivery row: that would move the worker's wake floor).
 *   "Later" is (created_at, id) order. An id is a UUIDv7 (millisecond prefix, random rest), so two events of ONE millisecond order
 *   at random: an owner act and an assignment inside the same millisecond may fall either way. That only makes a wake stop, or not
 *   stop, for that one event; any event a millisecond or more apart orders correctly.
 * - The nudge is built from the task's title and handle and the event TYPE only, never the event's payload. Delivery acknowledges nothing.
 *
 * #7160: the event scan is bounded by three constants, each implied by a predicate that stays, so the answer is unchanged: the
 * spec's earliest `since` and, on a later page, the cursor's `created_at` (both index bounds on `(app_id, created_at)`), and the
 * union of the spec's types (a filter at the scan). Without them `w.since` is only a join filter and the types a semi join, so
 * every poll read the App's whole event history (920 ms on a production-shaped copy). One scan for all subscribers, not one
 * per subscriber: a LATERAL per spec row lost to this from about ten subscribers on (figures in
 * https://github.com/amalitlab/hadron-server/issues/7160#issuecomment-7827086600). The kept `w.since` and `w.types`
 * predicates decide the answer; the constants only narrow the scan, and a cursor `at` rounded down could only lower its bound.
 * Still read on each poll: delivered events of a subscribed type since the earliest `since`, which grows with a subscription's
 * age (bounding by the delivered set is #7160's step 4, not built).
 */
export async function pendingSubscribedEventWakes(
  db: Db, appId: string, workers: Array<{ workerId: string; subscriptions: EventSubscription[] }>,
): Promise<Map<string, PendingTaskWake[]>> {
  const out = new Map<string, PendingTaskWake[]>();
  const spec = workers
    .map((w) => {
      const subs = w.subscriptions
        .map((x) => ({ types: [...new Set(x.types)], since: x.since.toISOString(), tag: x.tag, role: x.assigneeRole, own: x.ownTasksOnly === true }))
        .filter((x) => x.types.length > 0);
      return {
        worker_id: w.workerId,
        types: [...new Set(subs.flatMap((x) => x.types))],
        since: subs.length === 0 ? null : new Date(Math.min(...subs.map((x) => Date.parse(x.since)))).toISOString(),
        subs,
      };
    })
    .filter((w) => w.types.length > 0 && w.since !== null);
  if (spec.length === 0) return out;
  const earliestSince = new Date(Math.min(...spec.map((w) => Date.parse(w.since!))));
  const anyType = [...new Set(spec.flatMap((w) => w.types))];

  type Row = { workerId: string; eventId: string; type: string; taskId: string; title: string; handle: string; at: Date };
  let after: { at: Date; eventId: string; workerId: string } | null = null;
  for (let page = 0; page < SUBSCRIBED_ALARM_PAGES_MAX; page++) {
    const rows: Row[] = await db.$queryRaw<Row[]>(Prisma.sql`
      SELECT w.worker_id AS "workerId", e.id AS "eventId", e.type, t.id AS "taskId", t.title, t.handle, e.created_at AS at
      FROM jsonb_to_recordset(${JSON.stringify(spec)}::jsonb) AS w(worker_id text, types jsonb, since timestamp, subs jsonb)
      JOIN workers ww ON ww.id = w.worker_id AND ww.app_id = ${appId} AND ww.retired_at IS NULL
      JOIN agent_team_events e ON e.app_id = ${appId}
           AND e.created_at >= ${toNaiveUtc(after === null ? earliestSince : after.at)}::timestamp
           AND e.type = ANY (${anyType}::text[])
           AND e.created_at >= w.since
           AND e.type IN (SELECT jsonb_array_elements_text(w.types))
      JOIN agent_tasks t ON t.id = e.task_id AND t.app_id = e.app_id
      LEFT JOIN workers aw ON aw.id = t.assignee_worker_id AND aw.app_id = t.app_id
      WHERE ${liveApp('t')}
        AND EXISTS (SELECT 1 FROM jsonb_to_recordset(w.subs) AS s(types jsonb, since timestamp, tag text, role text, own boolean)
                    WHERE e.created_at >= s.since AND e.type IN (SELECT jsonb_array_elements_text(s.types))
                      AND (s.tag IS NULL OR s.tag = ANY (t.tags))
                      AND (s.role IS NULL OR lower(aw.role) = lower(s.role))
                      AND (NOT s.own OR (
                        e.type = 'assignment.matched'
                        AND t.owner_worker_id = w.worker_id
                        AND t.status IN ${OPEN}
                        AND t.assignee_worker_id IS NOT NULL AND t.assignee_worker_id <> w.worker_id
                        AND t.assignee_worker_id = e.payload #>> '{assignee,workerId}'
                        AND COALESCE(e.payload ->> 'answeredWorkerId', '') <> w.worker_id
                        AND NOT EXISTS (SELECT 1 FROM agent_team_events later
                                        WHERE later.task_id = t.id AND later.app_id = t.app_id AND (later.created_at, later.id) > (e.created_at, e.id)
                                          AND (later.actor_worker_id = w.worker_id OR later.type IN ('task.assigned', 'task.reassigned', 'assignment.matched'))))))
        AND NOT EXISTS (SELECT 1 FROM worker_delivery_task_events x WHERE x.worker_id = w.worker_id AND x.event_id = e.id AND x.delivered_at IS NOT NULL)
        AND (${after === null ? Prisma.sql`TRUE` : Prisma.sql`(e.created_at, e.id, w.worker_id) > (${toNaiveUtc(after.at)}::timestamp, ${after.eventId}, ${after.workerId})`})
      ORDER BY e.created_at, e.id, w.worker_id
      LIMIT ${SUBSCRIBED_ALARM_PAGE}`);
    for (const r of rows) {
      out.set(r.workerId, [...(out.get(r.workerId) ?? []), {
        workerId: r.workerId, taskId: r.taskId, eventId: r.eventId, chainIndex: SUBSCRIBER_ALARM_CHAIN_INDEX, event: 'EVENT',
        title: r.title, handle: r.handle, at: r.at, eventType: r.type,
      }]);
    }
    if (rows.length < SUBSCRIBED_ALARM_PAGE) break;
    const last = rows[rows.length - 1]!;
    after = { at: last.at, eventId: last.eventId, workerId: last.workerId };
  }
  return out;
}

/**
 * The stall-evaluator tick's half of T5: record, once, each task wake whose
 * subject is DORMANT (cor:agt:080:11 — never due, so it cannot be delivered).
 * It launches nothing: launch is T6's, and an undeliverable owner wake's launch
 * is an open ruling (#1708). A later delivery still sets `delivered_at`.
 * Returns how many events it newly recorded.
 */
export async function recordUndeliverableTaskWakes(db: PrismaClient, now = new Date()): Promise<number> {
  // Workers a task event could be pending for: assignees of open tasks (a parent's assignee among them, #4234), owners
  // of ended (finished or cancelled) children under an open parent, and worker positions of unacknowledged alarms. Retired workers and dead Apps are never due.
  // #6855: one list of ids joined to `workers`. As four `IN` lists under OR, a serial plan rescanned the alarm chains per worker.
  const candidates = await db.$queryRaw<{ id: string; dormancyDays: number }[]>(Prisma.sql`
    SELECT w.id, a.session_dormancy_days AS "dormancyDays"
    FROM (
      SELECT assignee_worker_id AS worker_id FROM agent_tasks WHERE status IN ${OPEN} AND assignee_worker_id IS NOT NULL
      UNION
      SELECT c.owner_worker_id FROM agent_tasks c JOIN agent_tasks p ON p.id = c.parent_task_id
      WHERE c.status IN ('finished', 'cancelled') AND p.status IN ${OPEN} AND c.owner_worker_id IS NOT NULL
      UNION
      -- #7092: by worker, so the (worker_id, delivered_at) index finds the few undelivered rows; the bare condition read
      -- every delivery ever recorded. A row of no worker was dropped by the join to workers below in any case.
      SELECT lw.id FROM workers lw
      WHERE lw.retired_at IS NULL AND EXISTS (
        SELECT 1 FROM worker_delivery_task_events d JOIN agent_team_events e ON e.id = d.event_id
        WHERE d.worker_id = lw.id AND d.delivered_at IS NULL AND d.undeliverable_at IS NULL AND e.type = 'task.rejected')
      UNION
      SELECT jsonb_array_elements(e.chain) ->> 'workerId' FROM agent_team_events e
      WHERE e.severity = 'alarm' AND e.acknowledged_at IS NULL AND e.chain IS NOT NULL
    ) ids
    JOIN workers w ON w.id = ids.worker_id
    JOIN apps a ON a.id = w.app_id
    LEFT JOIN organizations o ON o.id = a.organization_id
    WHERE w.retired_at IS NULL AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL
      AND (a.organization_id IS NULL OR o.deleted_at IS NULL)`);
  if (candidates.length === 0) return 0;
  const activity = await loadWorkersActivity(db, candidates.map((c) => c.id), now);
  const dormant = candidates
    .filter((c) => isWorkerDormant(activity.get(c.id)?.lastActiveAt, c.dormancyDays, now))
    .map((c) => c.id);
  if (dormant.length === 0) return 0;
  const pending = await pendingTaskWakes(db, dormant, now);
  const at = toNaiveUtc(now);
  let recorded = 0;
  for (const list of pending.values()) {
    for (const p of list) {
      recorded += await db.$executeRaw(Prisma.sql`
        INSERT INTO worker_delivery_task_events (worker_id, event_id, chain_index, undeliverable_at, undeliverable_reason)
        VALUES (${p.workerId}, ${p.eventId}, ${p.chainIndex}, ${at}::timestamp, 'dormant')
        ON CONFLICT (worker_id, event_id, chain_index) DO UPDATE
          SET undeliverable_at = EXCLUDED.undeliverable_at, undeliverable_reason = EXCLUDED.undeliverable_reason
          WHERE worker_delivery_task_events.undeliverable_at IS NULL AND worker_delivery_task_events.delivered_at IS NULL`);
    }
  }
  return recorded;
}
