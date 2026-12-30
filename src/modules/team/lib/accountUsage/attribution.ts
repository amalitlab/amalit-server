/**
 * #7987 (account usage S2) — a use of an account, attributed to the worker whose session made it and to the task that worker
 * held, per the DRAFT rule proposed as cor:agt:140:06 (Vera's spec draft `spec-drafts:agt:account-use-attribution` in
 * hrn:mem:hadronmemory.com:hadron-dev-team-shared; Proposed, unminted). A "use" is a usage event of the App; its account is
 * the label its session recorded at its start (`sessions.account_label`, Holger's QWL answer A).
 *
 * WHICH EVENTS ARE THE APP'S. Two kinds, read in one statement, never both for one event:
 *  1. events whose session is the App's (`sessions.app_id`). A worker's own request carries its session, not the App
 *     (`usage_events.app_id` is the request's App credential or selection, so it is usually null for a worker), so the
 *     session is the App fence. Reported with the session's account, and with its worker unless the session is deleted.
 *  2. events the App itself stamped (`usage_events.app_id`) in another App's session. Reported with NO account and NO
 *     worker: another App's session never names its worker or its account here (cross-tenant).
 * An event with no session is outside the rule (the draft's scope): the account is recorded on the session, so it has none.
 * The data cannot tell an event whose session was removed (SET NULL) from one that never had a session, so neither is read.
 * WHAT IS NOT REPORTED (the draft's S8, "what an erasure takes with it"). Ordinary session deletion is soft (`deleted_at`)
 * and drops nothing: arm 1 still reads it. Only two paths remove sessions for good: person-data erasure
 * (`erasePersonData`) and the miscast-worker delete (`resolvers.worker.ts`, which the census allows only for a pristine
 * casting). Their events lose the session (SET NULL) and are reported for no App, whether or not they carry one.
 *
 * THE TASK. A use belongs to the task the worker held when it held exactly one started task of the App. The task rows
 * name it: a row's current holder holds the task from the later of its start and its assignment (draft; a reassignment
 * keeps a started task started, so the new holder never receives its earlier use, and an earlier holder's use of a task
 * that moved on reads as no task, the draft's limit S9). The rows cannot show a task the worker held then and has since
 * handed back or been moved off, so each task's event history (`heldTasks.ts`) guards the answer: if it shows the worker
 * holding any other task at the use, proven or possibly, the use has no task. With several tasks held the use is the
 * worker's with no task and counted in `taskAmbiguousEvents`, never given to one of them (draft S6).
 *
 * COST. Each worker's holds cut time into segments at their starts and ends; `width_bucket` places an event in its segment
 * by binary search over that worker's sorted boundaries, so the statement groups by (account, worker, segment) without a
 * per-event join to tasks. The rows read are the App's events in the window (at most {@link MAX_WINDOW_MS}).
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { heldIntervals, type HeldInterval } from './heldTasks.js';

export const MAX_WINDOW_MS = 31 * 24 * 3_600_000;

export interface AttributionQuery {
  appId: string;
  from: Date;
  to: Date;
  /** Only this account label. */
  account?: string | null;
  /** Only this worker (already resolved within the App). */
  workerId?: string | null;
}

/** One group: (account, worker, task). Null account, worker or task means unattributed for that part. */
export interface AttributedUse {
  account: string | null;
  workerId: string | null;
  taskId: string | null;
  events: number;
  /** Of `events`, those recorded while the worker held several started tasks (only on a row with no task). */
  taskAmbiguousEvents: number;
  tokensIn: bigint;
  tokensOut: bigint;
}

/** A timestamp column holds UTC without a zone (Prisma's DateTime): the boundary is written the same way. */
const naive = (ms: number): string => new Date(ms).toISOString().replace('Z', '');

/**
 * The holds the task rows give (draft: "from the later of its start and its assignment to that worker"): a row names only
 * its current holder, so a task counts for that holder from the later of `startedAt` and `assignedAt`. A reassignment keeps
 * a started task started and stamps `assignedAt`, so the new holder never receives its earlier use; an earlier holder's use
 * of a task that moved on reads as no task (the draft's limit, S9).
 */
async function rowHolds(db: Pick<PrismaClient, 'agentTask'>, q: AttributionQuery): Promise<HeldInterval[]> {
  const rows = await db.agentTask.findMany({
    where: {
      appId: q.appId,
      assigneeWorkerId: { not: null },
      startedAt: { not: null, lt: q.to },
      OR: [{ finishedAt: null, cancelledAt: null }, { finishedAt: { gt: q.from } }, { cancelledAt: { gt: q.from } }],
    },
    select: { id: true, assigneeWorkerId: true, startedAt: true, assignedAt: true, finishedAt: true, cancelledAt: true },
  });
  const out: HeldInterval[] = [];
  for (const r of rows) {
    const ends = [r.finishedAt, r.cancelledAt].filter((d): d is Date => d !== null).map((d) => d.getTime());
    const end = ends.length ? Math.min(...ends) : null;
    // A started task always has an assignee, so assignedAt is set (chk_agent_tasks_shape).
    const start = Math.max(r.startedAt!.getTime(), (r.assignedAt ?? r.startedAt!).getTime());
    if (start >= q.to.getTime()) continue;
    if (end !== null && (end <= q.from.getTime() || end <= start)) continue;
    out.push({ taskId: r.id, workerId: r.assigneeWorkerId!, start, end, uncertain: false });
  }
  return out;
}

/** Each worker's sorted, distinct segment boundaries: every start and end of its hold intervals. */
function boundariesOf(intervals: readonly HeldInterval[]): Map<string, number[]> {
  const sets = new Map<string, Set<number>>();
  for (const t of intervals) {
    const s = sets.get(t.workerId) ?? new Set<number>();
    s.add(t.start);
    if (t.end !== null) s.add(t.end);
    sets.set(t.workerId, s);
  }
  return new Map([...sets].map(([w, s]) => [w, [...s].sort((a, b) => a - b)]));
}

/** The holds of a worker through segment `seg` (1-based: [bounds[seg-1], bounds[seg])); segment 0 precedes every hold. */
function heldIn(intervals: readonly HeldInterval[], bounds: readonly number[], seg: number): HeldInterval[] {
  if (seg === 0) return [];
  const at = bounds[seg - 1];
  return intervals.filter((t) => t.start <= at && (t.end === null || at < t.end));
}

type Bucket = { account: string | null; workerId: string | null; seg: number; events: number; tokensIn: bigint; tokensOut: bigint };

export async function attributeAccountUse(db: Pick<PrismaClient, 'agentTask' | '$queryRaw'>, q: AttributionQuery): Promise<AttributedUse[]> {
  const rowHeld = await rowHolds(db, q);
  const historyHeld = await heldIntervals(db, q.appId, q.from, q.to);
  const bounds = boundariesOf([...rowHeld, ...historyHeld]);
  const values = [...bounds].map(([w, b]) => Prisma.sql`(${w}::text, ${b.map(naive)}::text[]::timestamp(3)[])`);
  const segments = values.length
    ? Prisma.sql`SELECT * FROM (VALUES ${Prisma.join(values)}) AS v(worker_id, bounds)`
    : Prisma.sql`SELECT NULL::text AS worker_id, NULL::timestamp(3)[] AS bounds WHERE false`;
  const filters: Prisma.Sql[] = [];
  if (q.account != null) filters.push(Prisma.sql`ev.account = ${q.account}`);
  if (q.workerId != null) filters.push(Prisma.sql`ev.worker_id = ${q.workerId}`);
  const where = filters.length ? Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}` : Prisma.empty;
  // The columns are zone-less UTC; a zoned parameter would be read in the connection's time zone and shift the window.
  const from = Prisma.sql`${naive(q.from.getTime())}::timestamp(3)`;
  const to = Prisma.sql`${naive(q.to.getTime())}::timestamp(3)`;

  const buckets = await db.$queryRaw<Bucket[]>`
    WITH b AS (${segments}),
    ev AS (
      SELECT e.created_at, e.tokens_in, e.tokens_out, s.account_label AS account,
             -- A worker is named only while the session stands and only if it is this App's own (a start gates that, but no
             -- constraint holds it): any other worker id never reaches a row or a cursor.
             CASE WHEN s.deleted_at IS NULL
                   AND EXISTS (SELECT 1 FROM workers w WHERE w.id = s.worker_id AND w.app_id = ${q.appId})
                  THEN s.worker_id END AS worker_id
        FROM sessions s
        JOIN usage_events e ON e.session_id = s.id
       WHERE s.app_id = ${q.appId} AND s.started_at < ${to}
         AND e.created_at >= ${from} AND e.created_at < ${to} AND e.deleted_at IS NULL
      UNION ALL
      SELECT e.created_at, e.tokens_in, e.tokens_out, NULL::text, NULL::text
        FROM usage_events e
        LEFT JOIN sessions s ON s.id = e.session_id
       WHERE e.app_id = ${q.appId} AND e.session_id IS NOT NULL
         AND e.created_at >= ${from} AND e.created_at < ${to} AND e.deleted_at IS NULL
         AND (s.id IS NULL OR s.app_id IS DISTINCT FROM ${q.appId})
    )
    SELECT ev.account AS "account", ev.worker_id AS "workerId",
           COALESCE(width_bucket(ev.created_at, b.bounds), 0)::int AS "seg",
           count(*)::int AS "events",
           COALESCE(sum(ev.tokens_in), 0)::bigint AS "tokensIn",
           COALESCE(sum(ev.tokens_out), 0)::bigint AS "tokensOut"
      FROM ev
      LEFT JOIN b ON b.worker_id = ev.worker_id
      ${where}
     GROUP BY 1, 2, 3`;

  const group = (list: readonly HeldInterval[]) => {
    const m = new Map<string, HeldInterval[]>();
    for (const t of list) m.set(t.workerId, [...(m.get(t.workerId) ?? []), t]);
    return m;
  };
  const rowByWorker = group(rowHeld);
  const historyByWorker = group(historyHeld);
  const groups = new Map<string, AttributedUse>();
  for (const k of buckets) {
    let taskId: string | null = null;
    let ambiguous = false;
    if (k.workerId !== null) {
      const b = bounds.get(k.workerId) ?? [];
      const byRow = new Set(heldIn(rowByWorker.get(k.workerId) ?? [], b, k.seg).map((h) => h.taskId));
      const byHistory = heldIn(historyByWorker.get(k.workerId) ?? [], b, k.seg);
      // The guard (Peter's ruling #201437): the row's one task gets the use only if the history shows the worker holding
      // no other task then (one it later handed back, was moved off or saw cancelled), proven or possibly. Otherwise the
      // use reads under the worker with no task: under-attribution, never one of several tasks.
      const others = byHistory.filter((h) => !byRow.has(h.taskId));
      if (byRow.size === 1 && others.length === 0) taskId = [...byRow][0];
      const several = new Set([...byRow, ...byHistory.filter((h) => !h.uncertain).map((h) => h.taskId)]);
      ambiguous = several.size > 1;
    }
    const key = JSON.stringify([k.account, k.workerId, taskId]);
    const g = groups.get(key) ?? { account: k.account, workerId: k.workerId, taskId, events: 0, taskAmbiguousEvents: 0, tokensIn: 0n, tokensOut: 0n };
    g.events += k.events;
    if (ambiguous) g.taskAmbiguousEvents += k.events;
    g.tokensIn += BigInt(k.tokensIn);
    g.tokensOut += BigInt(k.tokensOut);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** The start of the App's earliest session that recorded an account: before it, no use can carry one. Null when none has. */
export async function labelledSince(db: Pick<PrismaClient, 'session'>, appId: string): Promise<Date | null> {
  const first = await db.session.findFirst({
    where: { appId, accountLabel: { not: null } }, orderBy: { startedAt: 'asc' }, select: { startedAt: true },
  });
  return first?.startedAt ?? null;
}
