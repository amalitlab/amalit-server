/**
 * #7987 (account usage S2) — which worker held which started task of an App, and when, read from the task's event history
 * (the DRAFT rule proposed as cor:agt:140:06). The read uses it as a GUARD (Peter's ruling, team chat #201437): the task
 * rows decide which task a use goes to, and this history says whether the worker held any other task at that moment that
 * the rows no longer show (one handed back, moved to another worker, or cancelled since). Building attribution itself from
 * the history is #8146.
 *
 * The task row names only its current holder and its current start: a reassignment keeps a started task started (and its
 * `startedAt`), a hand-back clears both, and a restarted task starts again later. So the row cannot say who held a task in
 * the past. The history can: every change of holder and every start and end is an event on the task, written in the same
 * transaction as the change (`appendTaskEvent`). This module replays them.
 *
 * A worker HOLDS a task over each interval in which the task is started and the worker is its assignee:
 *   - `task.assigned`, `assignment.matched` and `task.reassigned` set the assignee (a person, or nobody, holds for no worker);
 *   - `task.started` starts the task;
 *   - `task.handed-back`, `task.rejected` and `task.parked` take it back to the queue: not started, no assignee (`task.released`
 *     is the platform's blocker release, which changes neither, so it is not read);
 *   - `task.finished` and `task.cancelled` end it.
 *
 * A task whose history cannot prove its intervals is UNPROVEN: the replay meets an event the state does not allow (a start
 * with no assignee or a second start, a reassignment from someone other than the holder, a change after the end), or its
 * end state disagrees with the task row (a task that predates its events, or one changed without them). An unproven task
 * is held by nobody for certain; instead it covers every worker its history or row names, from its first start (or its
 * first event) to its end, as an UNCERTAIN interval: a use in it is reported with no task, never under one task.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';

/** A worker's hold on a task: [start, end), end null while it is still held. Times are epoch milliseconds. */
export interface HeldInterval {
  taskId: string;
  workerId: string;
  start: number;
  end: number | null;
  /** True when the task's history could not prove it: the worker may have held the task here, or may not. */
  uncertain: boolean;
}

/** The task row's current state, the replay's end state must agree with. */
export interface TaskRow {
  id: string;
  status: string;
  assigneeWorkerId: string | null;
  assigneeUserId: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  cancelledAt: Date | null;
}

/** One event of the task's history, in order. */
export interface TaskHistoryEvent {
  type: string;
  payload: unknown;
  at: number;
}

/** The event types that move a hold. Every other type is ignored. */
export const HOLD_EVENT_TYPES = [
  'task.assigned', 'assignment.matched', 'task.reassigned', 'task.started',
  'task.handed-back', 'task.rejected', 'task.parked', 'task.finished', 'task.cancelled',
] as const;

type Party = { kind: 'worker'; id: string } | { kind: 'other' } | { kind: 'none' };

function partyOf(p: unknown): Party | null {
  if (p === null || typeof p !== 'object') return null;
  const o = p as { workerId?: unknown; userId?: unknown };
  if (typeof o.workerId === 'string' && o.workerId !== '') return { kind: 'worker', id: o.workerId };
  if (typeof o.userId === 'string' && o.userId !== '') return { kind: 'other' };
  return null;
}
const field = (payload: unknown, key: string): unknown =>
  payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : undefined;
const sameParty = (a: Party, b: Party): boolean =>
  a.kind === b.kind && (a.kind !== 'worker' || (b.kind === 'worker' && a.id === b.id));

class Unproven extends Error {}

/** The intervals a task's history proves, or null when it proves none (the task is unproven). */
function replay(row: TaskRow, events: readonly TaskHistoryEvent[]): HeldInterval[] | null {
  const out: HeldInterval[] = [];
  let holder: Party = { kind: 'none' };
  let started = false;
  let ended = false;
  let openAt: number | null = null;
  const close = (at: number) => {
    if (openAt !== null && holder.kind === 'worker' && at > openAt) out.push({ taskId: row.id, workerId: holder.id, start: openAt, end: at, uncertain: false });
    openAt = null;
  };
  const open = (at: number) => { if (started && holder.kind === 'worker') openAt = at; };
  try {
    for (const e of events) {
      if (ended) throw new Unproven();
      switch (e.type) {
        case 'task.assigned':
        case 'assignment.matched': {
          const to = partyOf(field(e.payload, 'assignee'));
          if (!to) throw new Unproven();
          if (started) close(e.at);
          holder = to;
          open(e.at);
          break;
        }
        case 'task.reassigned': {
          const from = partyOf(field(e.payload, 'from'));
          const to = partyOf(field(e.payload, 'to'));
          if (!from || !to || !sameParty(from, holder)) throw new Unproven();
          if (started) close(e.at);
          holder = to;
          open(e.at);
          break;
        }
        case 'task.started':
          if (started || holder.kind === 'none') throw new Unproven();
          started = true;
          open(e.at);
          break;
        case 'task.handed-back':
        case 'task.rejected':
        case 'task.parked':
          close(e.at);
          started = false;
          holder = { kind: 'none' };
          break;
        case 'task.finished':
        case 'task.cancelled':
          close(e.at);
          started = false;
          ended = true;
          break;
        default:
          break;
      }
    }
  } catch (err) {
    if (err instanceof Unproven) return null;
    throw err;
  }
  // The end state must be the row's: otherwise something changed the task without its history saying so.
  const rowHolder: Party = row.assigneeWorkerId ? { kind: 'worker', id: row.assigneeWorkerId } : row.assigneeUserId ? { kind: 'other' } : { kind: 'none' };
  const agrees =
    row.status === 'started' ? started && !ended && sameParty(holder, rowHolder)
      : row.status === 'finished' || row.status === 'cancelled' ? ended
        : !started && !ended; // pending, backlog
  if (!agrees) return null;
  if (openAt !== null && holder.kind === 'worker') out.push({ taskId: row.id, workerId: holder.id, start: openAt, end: null, uncertain: false });
  return out;
}

/** The uncertain cover of an unproven task: every worker it names, from its first start (or first event) to its end. */
function uncertainCover(row: TaskRow, events: readonly TaskHistoryEvent[]): HeldInterval[] {
  const workers = new Set<string>();
  if (row.assigneeWorkerId) workers.add(row.assigneeWorkerId);
  for (const e of events) {
    for (const key of ['assignee', 'from', 'to']) {
      const p = partyOf(field(e.payload, key));
      if (p?.kind === 'worker') workers.add(p.id);
    }
  }
  const starts = [
    ...events.filter((e) => e.type === 'task.started').map((e) => e.at),
    ...(row.startedAt ? [row.startedAt.getTime()] : []),
  ];
  const start = starts.length ? Math.min(...starts) : events.length ? events[0].at : null;
  if (start === null) return [];
  const ends = [row.finishedAt, row.cancelledAt].filter((d): d is Date => d !== null).map((d) => d.getTime());
  const end = ends.length ? Math.min(...ends) : null;
  if (end !== null && end <= start) return [];
  return [...workers].map((workerId) => ({ taskId: row.id, workerId, start, end, uncertain: true }));
}

/** The hold intervals of one task: what its history proves, or its uncertain cover. Exported for its unit pins. */
export function intervalsOf(row: TaskRow, events: readonly TaskHistoryEvent[]): HeldInterval[] {
  return replay(row, events) ?? uncertainCover(row, events);
}

/** A timestamp column holds UTC without a zone (Prisma's DateTime): a bound is written the same way. */
const naive = (d: Date): string => d.toISOString().replace('Z', '');

/**
 * Every hold interval of the App's tasks that can overlap [from, to): the tasks of the App that are not ended before
 * `from` and were ever started (by the row or by a `task.started` event before `to`), each replayed from its history.
 * Every worker's holds are read, whatever worker the read asks for: a use is a task's only when it is the one task held.
 */
export async function heldIntervals(db: Pick<PrismaClient, '$queryRaw'>, appId: string, from: Date, to: Date): Promise<HeldInterval[]> {
  const f = Prisma.sql`${naive(from)}::timestamp(3)`;
  const t = Prisma.sql`${naive(to)}::timestamp(3)`;
  const rows = await db.$queryRaw<TaskRow[]>`
    SELECT k.id, k.status, k.assignee_worker_id AS "assigneeWorkerId", k.assignee_user_id AS "assigneeUserId",
           k.started_at AS "startedAt", k.finished_at AS "finishedAt", k.cancelled_at AS "cancelledAt"
      FROM agent_tasks k
     WHERE k.app_id = ${appId}
       AND (k.finished_at IS NULL OR k.finished_at > ${f})
       AND (k.cancelled_at IS NULL OR k.cancelled_at > ${f})
       AND (k.started_at IS NOT NULL
            OR EXISTS (SELECT 1 FROM agent_team_events e
                        WHERE e.task_id = k.id AND e.type = 'task.started' AND e.created_at < ${t}))`;
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const events = await db.$queryRaw<Array<{ taskId: string; type: string; payload: unknown; createdAt: Date }>>`
    SELECT e.task_id AS "taskId", e.type, e.payload, e.created_at AS "createdAt"
      FROM agent_team_events e
     WHERE e.task_id = ANY(${ids}::text[]) AND e.app_id = ${appId}
       AND e.type IN (${Prisma.join([...HOLD_EVENT_TYPES])})
     ORDER BY e.task_id, e.created_at, e.id`;
  const byTask = new Map<string, TaskHistoryEvent[]>();
  for (const e of events) {
    const list = byTask.get(e.taskId) ?? [];
    list.push({ type: e.type, payload: e.payload, at: e.createdAt.getTime() });
    byTask.set(e.taskId, list);
  }
  const fromMs = from.getTime();
  const toMs = to.getTime();
  return rows
    .flatMap((r) => intervalsOf(r, byTask.get(r.id) ?? []))
    .filter((i) => i.start < toMs && (i.end === null || i.end > fromMs));
}
