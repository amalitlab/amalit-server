/**
 * The worker-activity fold (#5998 item 4): one aggregate read of every session's liveness, binding and model per worker,
 * moved here from `resolvers.worker.ts` so the libraries that need it (the matcher, availability, the stall evaluator,
 * wakes, context resets, desired state, launches, due wakes) call a library with a database client instead of a
 * resolver with a faked GraphQL `Context`. The code below is unchanged apart from taking the client in place of a
 * `Context`; `resolvers.worker.ts` keeps the request-scoped memos (`loadAppWorkerActivity`, the single-worker path) on top.
 */
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import { normalizeFamily } from './family.js';
import { idleCutoffs, toNaiveUtc } from './sessionActivity.js';

/** The shared client or a transaction client: both are read through (see `queryWorkerActivity` for how each runs). */
import type { DbClient as Db } from '../../../shared/integrations/db/dbClient.js';

export type WorkerActivity = {
  hasLiveSession: boolean;
  /** #3815: an open session not past its hard expiry, however quiet: the matcher's reach (a quiet session is not gone, #1114). */
  holdsOpenSession: boolean;
  lastActiveAt: Date | null;
  bound: boolean;
  bindingFamily: string | null;
  /** #2252: the newest open session's reported model, its report time, and the tier derived from it. */
  bindingModel: string | null;
  modelReportedAt: Date | null;
};

/**
 * Database-side activity fold shared by one-App rosters and the cross-App
 * held-workers page. `scope` must constrain `w`; sessions remain unbounded but
 * the output is one aggregate row per worker.
 *
 * This SQL is deliberately the database twin of `sessionActivity.ts`:
 * the differential matrix in resolvers.worker.test.ts pins them together. A
 * live session is open AND inside its type-specific idle window; deleted
 * sessions do not count; reaper writes are not genuine activity; and activity
 * after an end is capped at the end instant.
 *
 * Side effect (#4273; documented for #4285, Arianna's BLIND P3): the read first runs `set_config('jit', 'off', true)`,
 * which is LOCAL to the transaction it runs in. On the shared client (which has `$transaction`) both statements run in ONE
 * short transaction of their own, at the client's default isolation, so the setting dies with it and never reaches the next
 * pool user. On a caller's transaction client (no `$transaction`) both run ON that transaction: no nested transaction is
 * opened, its isolation is unchanged, and JIT stays off for the rest of the CALLER's transaction.
 */
export async function queryWorkerActivity(
  client: Db,
  scope: Prisma.Sql,
  now: Date,
): Promise<Map<string, WorkerActivity>> {
  type Row = { workerId: string; live: boolean; holdsOpen: boolean; lastActiveAt: Date | null; bound: boolean; bindingFamily: string | null; bindingModel: string | null; modelReportedAt: Date | null };
  // #4273: the per-session usage probe below is estimated per session and so crosses jit_above_cost on any App with a
  // few thousand sessions, though almost every probe is never executed; JIT then compiled for ~400 ms on a 4 ms plan, and
  // the stall tick reached this read nine times a pass. The setting is local to the transaction it is made in.
  const run = async (tx: Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>): Promise<Row[]> => {
    await setWorkerActivityPlanSettings(tx);
    return tx.$queryRaw<Row[]>(workerActivitySql(scope, now));
  };
  // A transaction client exposes no `$transaction`; the shared client does (#4285: one guard instead of two casts).
  type Runner = { $transaction: <T>(f: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T> };
  const db = client as unknown as Prisma.TransactionClient | Runner;
  const opensItsOwn = (c: typeof db): c is Runner => typeof (c as Partial<Runner>).$transaction === 'function';
  const rows = opensItsOwn(db) ? await db.$transaction((tx) => run(tx)) : await run(db);
  return new Map<string, WorkerActivity>(
    rows.map((row) => [
      row.workerId,
      {
        hasLiveSession: row.live,
        holdsOpenSession: row.holdsOpen,
        lastActiveAt: row.lastActiveAt,
        bound: row.bound,
        bindingFamily: normalizeFamily(row.bindingFamily),
        bindingModel: row.bindingModel,
        modelReportedAt: row.modelReportedAt,
      },
    ]),
  );
}

/**
 * The planner settings the activity read runs under, both local to the transaction they are made in.
 *  - `jit` off (#4273): see the note in `queryWorkerActivity`.
 *  - `enable_incremental_sort` off (#4397): the per-session probe wants ORDER BY session_id DESC, created_at DESC
 *    LIMIT 1, which the partial (session_id, created_at) index serves with ONE descent. The planner prices an
 *    Incremental Sort over usage_events_session_id_idx as cheaper, because it assumes the average session's few hundred
 *    rows per group, and then reads EVERY row of a long-open session (the incident's shape). With it off, a Sort over
 *    the whole session is never cheaper than the index's near-zero startup, so only the session-activity index
 *    can serve the probe. Exported so the plan pins run under exactly what ships.
 */
export async function setWorkerActivityPlanSettings(tx: Pick<Prisma.TransactionClient, '$executeRaw'>): Promise<void> {
  await tx.$executeRaw`SELECT set_config('jit', 'off', true), set_config('enable_incremental_sort', 'off', true)`;
}

/**
 * The SQL of `queryWorkerActivity`, exported so its PLAN can be pinned
 * (#1903): its per-session activity probe took production down when it ran
 * as a backward walk of usage_events_created_at_idx.
 */
export function workerActivitySql(scope: Prisma.Sql, now: Date): Prisma.Sql {
  // AGGREGATED IN THE DATABASE, one row per worker (PR #1086 review, Codex
  // P2). This SQL is a SECOND implementation of `sessionActivity.ts`, and
  // that is deliberate: one derivation aggregates unbounded history inside
  // the query; the other works on rows already in hand for the takeover
  // prompt. The differential test in resolvers.worker.test.ts pins them to the
  // same answer.
  //
  // The first implementation fetched every session and folded in JavaScript.
  // Session history is unbounded, so latency and heap grew with the App's
  // lifetime. This query's output is O(workers), not O(sessions).
  //
  // Three rules are load-bearing:
  //  - deleted sessions do not count, matching the bind gate;
  //  - ANY recent open session makes the worker live (`force` permits several);
  //  - auto-expiry's update is not genuine driver activity.
  //
  // #1114: bind naive-UTC literals. Prisma binds JS Date as timestamptz while
  // these columns are timestamp WITHOUT time zone; a bare comparison coerces
  // the column using the session timezone and is only accidentally correct on
  // a UTC server (findings:prisma-naive-timestamp-raw-sql).
  const cut = idleCutoffs(now);
  const activityAt = Prisma.sql`GREATEST(
                   s.started_at,
                   CASE WHEN s.auto_expired_at IS NULL THEN s.updated_at END,
                   ue.max_created
                 )`;
  // LIVE IS DERIVED, not stored. An open row proves only that nobody closed
  // it, so activity must also fall inside the type's idle window
  // (cor:agt:020:11 — reader and binder share one predicate).
  const sessionLive = Prisma.sql`(
             s.ended_at IS NULL
             AND (s.expires_at IS NULL OR s.expires_at > ${toNaiveUtc(now)}::timestamp)
             AND ${activityAt} >= (CASE s.type::text
                         WHEN 'DEVELOPER'  THEN ${toNaiveUtc(cut.DEVELOPER)}::timestamp
                         WHEN 'CHATBOT'    THEN ${toNaiveUtc(cut.CHATBOT)}::timestamp
                         WHEN 'AUTOMATION' THEN ${toNaiveUtc(cut.AUTOMATION)}::timestamp
                         WHEN 'EDGE'       THEN ${toNaiveUtc(cut.EDGE)}::timestamp
                       END))`;
  return Prisma.sql`
    SELECT s.worker_id AS "workerId",
           bool_or(${sessionLive}) AS "live",
           -- #3815: open and inside any hard expiry; the idle window plays no part (silence is not abandonment, #1114).
           COALESCE(bool_or(s.ended_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ${toNaiveUtc(now)}::timestamp)), false) AS "holdsOpen",
           -- #1707: the BINDING is any open session, live or quiet; its family
           -- is the newest open session's (the latest bind), null included —
           -- a newer bind that reported none does not inherit an older one's.
           bool_or(s.ended_at IS NULL) AS "bound",
           (array_agg(s.family ORDER BY s.started_at DESC, s.id DESC)
              FILTER (WHERE s.ended_at IS NULL))[1] AS "bindingFamily",
           -- #2252: the model and its report time come from the SAME newest open
           -- session as the family (same ordering), so a newer bind that reported
           -- none does not inherit an older one's, and the two never mix sessions.
           (array_agg(s.llm_model ORDER BY s.started_at DESC, s.id DESC)
              FILTER (WHERE s.ended_at IS NULL))[1] AS "bindingModel",
           (array_agg(s.model_reported_at ORDER BY s.started_at DESC, s.id DESC)
              FILTER (WHERE s.ended_at IS NULL))[1] AS "modelReportedAt",
           max(LEAST(GREATEST(
             s.started_at,
             -- The reaper advances updated_at while setting auto_expired_at.
             -- Counting that maintenance write would make an abandoned worker
             -- look recently driven; omit it and safely under-report instead.
             CASE WHEN s.auto_expired_at IS NULL THEN s.updated_at END,
             ue.max_created
           -- Activity cannot postdate the end. updateSession and late usage
           -- attribution may write after ended_at, but neither means someone
           -- was still driving the worker. Postgres LEAST ignores a null end,
           -- so an open session remains uncapped.
           ), s.ended_at)) AS "lastActiveAt"
    FROM workers w
    -- #4273: only the sessions that can change an answer. Every open session stays (live, holdsOpen, bound and the binding's
    -- family, model and report time come from open sessions alone). An ENDED session reaches only lastActiveAt, as
    -- LEAST(GREATEST(started_at, ...), ended_at), which is at least its own started_at and at most its ended_at; so an
    -- ended session that ended BEFORE the worker's latest start is beaten by that later session (whose activity is at least
    -- its own start) and cannot be the maximum. The kept ended sessions are those ending at or after that start, served
    -- by sessions_worker_ended_idx and sessions_worker_started_idx, so the rows read follow the open and overlapping
    -- sessions, never the worker's lifetime of them. A session that ended before it started (never written by the
    -- platform) does not set the latest start. #4285 (Arianna New-4): so a worker whose ONLY sessions all ended before they
    -- started has no latest start, the walk below keeps nothing, and the fold returns no row for it (before #4273 it had
    -- one, with lastActiveAt = ended_at). No real worker is affected while the platform never writes such a session.
    -- Reading every session made each liveness read, five per stall tick, grow
    -- with the App's whole session history (QA: 42,000 -> 84,000 rows on doubled history).
    JOIN LATERAL (
      SELECT s1.* FROM sessions s1
      WHERE s1.worker_id = w.id AND s1.deleted_at IS NULL AND s1.ended_at IS NULL
      UNION ALL
      -- The ended ones are walked from the newest end backwards, one index probe per step (ORDER BY ... LIMIT 1 on
      -- sessions_worker_ended_idx), and the walk stops at the first one that ends before the worker's latest start: a bare
      -- range condition leaves the planner free to read every session of the worker through sessions_worker_id_idx instead.
      SELECT k.* FROM (
        WITH RECURSIVE bound AS (
          SELECT max(x.started_at) AS at FROM sessions x
          WHERE x.worker_id = w.id AND x.deleted_at IS NULL AND (x.ended_at IS NULL OR x.ended_at >= x.started_at)
        ), walk AS (
          (SELECT t.* FROM sessions t
           WHERE t.worker_id = w.id AND t.deleted_at IS NULL AND t.ended_at IS NOT NULL
           ORDER BY t.ended_at DESC, t.id DESC LIMIT 1)
          UNION ALL
          SELECT n.* FROM walk, bound, LATERAL (
            SELECT t.* FROM sessions t
            WHERE t.worker_id = w.id AND t.deleted_at IS NULL AND t.ended_at IS NOT NULL
              AND (t.ended_at, t.id) < (walk.ended_at, walk.id)
            ORDER BY t.ended_at DESC, t.id DESC LIMIT 1
          ) n
          WHERE walk.ended_at >= bound.at
        )
        SELECT walk.* FROM walk, bound WHERE walk.ended_at >= bound.at
      ) k
    ) s ON true
    LEFT JOIN LATERAL (
      -- #4397 (supersedes #1952's max(created_at + interval '0'), which read EVERY activity row of every open session
      -- and was the leading suspect for the 2026-11-17 P2028 incident): ONE probe of the partial
      -- usage_events_session_activity_idx per session, newest first, LIMIT 1.
      -- Two things are load-bearing and pinned in 1903-session-activity-index.test.ts:
      --  * The session key is a RANGE (>= s.id AND <= s.id), not "= s.id". With an equality the planner treats
      --    session_id as a constant and DROPS it from ORDER BY, so "ORDER BY created_at DESC LIMIT 1" can be served by
      --    walking usage_events_created_at_idx backwards, which for a session with no (or ancient) activity reads the
      --    whole index: the 2026-10-14 outage, and skewed statistics choose it even with the index below present
      --    (#1952, findings:minmax-per-session-probe-walks-created-at-index). A range leaves session_id in the sort, so
      --    only a (session_id, created_at) index can give the order and no created_at-only index has a path.
      --  * The WHOLE drives-only filter (counts_as_activity and the #4271 exclusion) sits BEFORE the LIMIT, so the one
      --    row returned is the newest QUALIFYING row, never the newest row (cor:agt:020:11 rules 1, 3; NULL, i.e. no
      --    row, for a never-driven session, rule 4). Same predicate as isSessionLive: do not fork it.
      SELECT e.created_at AS max_created
      FROM usage_events e
      -- #1653 / DY-2: only events written while the session was live count.
      -- #1903: served by the partial usage_events_session_activity_idx
      -- (post-push.sql).
      WHERE e.session_id >= s.id AND e.session_id <= s.id AND e.counts_as_activity
        -- #4271: a session that ended, was not auto-expired and whose updated_at is at or past its end is already
        -- capped by its own stamps: LEAST(GREATEST(started_at, updated_at, x), ended_at) = ended_at for any x, and
        -- live / holdsOpen / bound need an open row. Its usage events cannot change any column, so they are not read
        -- (a condition on the outer row only: a one-time filter, no scan). Reading them made every roster grow with
        -- the App's whole usage history.
        -- COALESCE: a NULL updated_at (or end) proves nothing closed, so the session's events are read (#4272 QA P2:
        -- without it the comparison is NULL, NOT NULL is NULL, and the WHERE dropped them).
        AND NOT COALESCE(s.ended_at IS NOT NULL AND s.auto_expired_at IS NULL AND s.updated_at >= s.ended_at, false)
      ORDER BY e.session_id DESC, e.created_at DESC
      LIMIT 1
    ) ue ON true
    WHERE ${scope} AND s.deleted_at IS NULL
    GROUP BY s.worker_id
  `;
}

/**
 * #4271: ONE App-wide activity fold shared by every liveness read inside one read-only roster pass. The roster reached
 * this aggregate four times per call (work states, availability and both stall-input passes), each a full fold. Shared
 * only inside one TRANSACTION, only at the pass's own instant, and only for workers of that App; any other read falls
 * through to its own query (each boundary pinned in sharedWorkerActivity4276.test.ts). Keyed by the transaction
 * client, so concurrent requests on the shared client never see it.
 *
 * What one fold means depends on the transaction's isolation (#4276, Clark's #4272 blind note). Both callers of
 * `loadTeamRoster` read at RepeatableRead: the person path (`withRosterAppRead`) and the run-tool path
 * (`teamSnapshotTools.ts` through `inRunTeamReadTx`, which opens `inAnchoredAppTx` with `coherentRunRead`). There the
 * transaction is one snapshot, so the shared answer is the one every reader would have computed. A caller at Read
 * Committed (each statement its own snapshot) would get ONE statement's answer for every reader instead: no less
 * consistent than separate folds, but not a transaction-wide snapshot.
 */
const sharedActivity = new WeakMap<object, { appId: string; at: number; workerIds: Set<string>; fold: Promise<Map<string, WorkerActivity>> }>();

/** Run `read` with one shared activity fold of `appId` at `now` (see {@link sharedActivity}); `db` must be a transaction. */
export async function withSharedWorkerActivity<T>(db: Prisma.TransactionClient, appId: string, now: Date, read: () => Promise<T>): Promise<T> {
  // A transaction client has no $transaction of its own; on the shared client the memo would cross requests.
  if (sharedActivity.has(db) || typeof (db as { $transaction?: unknown }).$transaction === 'function') return read();
  const workers = await db.worker.findMany({ where: { appId }, select: { id: true } });
  const fold = queryWorkerActivity(db, Prisma.sql`w.app_id = ${appId}`, now);
  fold.catch(() => undefined); // awaited by its readers; never an unhandled rejection
  sharedActivity.set(db, { appId, at: now.getTime(), workerIds: new Set(workers.map((w) => w.id)), fold });
  try {
    return await read();
  } finally {
    sharedActivity.delete(db);
  }
}

/** One aggregate query for the bounded #1344 page, never one per App/worker. */
export async function loadWorkersActivity(
  db: Db,
  workerIds: string[],
  now = new Date(),
): Promise<Map<string, WorkerActivity>> {
  if (workerIds.length === 0) return new Map();
  const shared = sharedActivity.get(db);
  if (shared && shared.at === now.getTime() && workerIds.every((id) => shared.workerIds.has(id))) {
    const fold = await shared.fold;
    return new Map(workerIds.flatMap((id) => (fold.has(id) ? [[id, fold.get(id)!] as const] : [])));
  }
  return queryWorkerActivity(
    db,
    Prisma.sql`w.id IN (${Prisma.join(workerIds)})`,
    now,
  );
}

/**
 * The App-wide fold of `appId` at `now`: the shared fold of an enclosing `withSharedWorkerActivity` pass when it is for
 * this App at this instant (a copy, so a caller cannot mutate it), else its own read. `loadAppWorkerActivity` in
 * `resolvers.worker.ts` memoizes this per request.
 */
export function appWorkerActivity(db: Db, appId: string, now: Date): Promise<Map<string, WorkerActivity>> {
  const shared = sharedActivity.get(db);
  return shared && shared.appId === appId && shared.at === now.getTime()
    ? shared.fold.then((fold) => new Map(fold))
    : queryWorkerActivity(db, Prisma.sql`w.app_id = ${appId}`, now);
}
