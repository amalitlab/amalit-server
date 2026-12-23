/**
 * What `proj` needs from the modules above it (#6153; hadron-server#6887, slice 23 of the remainder epic #6864).
 *
 * `proj` runs two background ticks every minute, the task matcher (`jobs/taskMatcher.ts`) and the stall evaluator
 * (`jobs/taskStallEvaluator.ts`). Some of their steps are `team`'s: host registrations that lapsed, stop signals whose
 * until passed, the context cap, the long-lived workers that should run, and the team's episode passes and sweeps.
 * `proj` sits below `team` and imports none of it, so it declares the steps it runs and `team` fills them; the
 * composition does the filling (`src/composition/hooks.ts`, `provideProjNeeds`). Holger's answer to the epic's
 * question QA (2026-12-19): `proj` and `team` stay two modules, `proj` declares slots and `team` fills them.
 *
 * | Slot | What `proj` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `matcherTickSteps` | The four steps of `team` the matcher tick runs, at their places in the pass | `team` | the server does not start (`NeedsUnfilledError`) |
 * | `stallTickSteps` | The eight steps of `team` the stall tick runs, at their places in the pass | `team` | the same |
 * | `stoppedAndHeld` | Which workers are stopped, held, ending a session or launchable now, and the App's stop fence | `team` | the same |
 * | `alarmDoors` | What the doors of the alarm settings and of availability ask of `team`: the host-lapse lock, the end of a live context reset, the team's health | `team` | the same |
 * | `assigneeStops` | Refuse a task write that names a stopped worker as its assignee | `team` | the same |
 * | `wakeBudget` | Lock the App's wake budget inside a task write | `team` | the same |
 * | `assignmentLaunch` | Start an assigned worker through its host, after the write | `team` | the same |
 * | `sessionEnds` | Ask, or withdraw, an assignee's session end inside a task write | `team` | the same |
 * | `contextResets` | Ask an assignee's context reset inside a task's end | `team` | the same |
 * | `hostKeyDoors` | The host a key operates as; run a call whose key use its caller records | `team` | the same |
 * | `eventPayloads` | An event's payload as one reader may see it | `team` | the same |
 * | `registerAnswers` | The role task an action code maps to for an Agent, for the codes of a task warning, read as the caller | `team` | the same |
 *
 * **Each step keeps its place.** The steps of `team` run between `proj`'s own, so a slot is not a list run in one
 * place: it is a record of named steps, and each tick calls each member at the step it always ran in, under the same
 * `jobStep` name, inside the same `try`, with the same log line on failure. The order of the steps is the tick's
 * code, in `proj`, and `jobs/jobPass7098.test.ts` and `jobs/tickSteps6887.test.ts` pin it.
 *
 * **Why an empty slot refuses.** A default of "no steps" would make a missed wiring silent: lost hosts would not be
 * written down, stop signals would not end, and no team alarm would be raised, with nothing to show it. So a
 * composition that leaves either slot empty does not start. If `team` ever runs apart from `proj` (Holger's
 * direction of 2026-12-19, hadron-server#6864), the composition without it fills these slots on purpose.
 *
 * **What a filler may rely on, and must keep to.** The slot's function is called once per step, inside that step's
 * `try`, so a filler that throws fails that step only and the pass goes on. Each member is called with the tick's
 * own client and clock, and the stop-signal steps with the pass's one monotonic anchor (`shared/lib/clockAnchor.ts`);
 * it opens its own transactions, as it did when `proj` imported it.
 *
 * ## `stoppedAndHeld`: which workers are stopped or held now (hadron-server#6889, slice 25)
 *
 * The matcher, the stall rules and the lead cadence decide about workers, and `team` knows which of them a stop signal
 * covers (cor:agt:090:02), which a lapsed host holds, which wait on a session end and which a live host can launch.
 * They ask through this slot. Its record holds `team`'s own functions, as they are:
 *
 * - **Reads take the caller's client.** Every reader's first argument is the client or the transaction the caller is
 *   in, so a read inside a deciding transaction is that transaction's read, as it was when `proj` imported it.
 * - **One member locks, and says so.** `lockStopFence` takes one advisory transaction lock, the App's stop fence
 *   (shared for a decider), and nothing else. Its place in the lock order is the caller's code and does not move:
 *   authority anchors, then the STOP FENCE, then the task graph and the reportsTo graph, then rows
 *   (`team/lib/stopSignals/state.ts`, the header; cor:agt:090:03). No other member takes a lock.
 * - **Three members answer SQL, not rows.** `liveSql`, `pendingSessionEndSql` and `heldWorkerSql` each answer a
 *   predicate that `proj` composes into its own statement, so the statement Postgres plans is the one it planned
 *   before, text for text. The fragment is the slot's answer, read at the call: `proj` holds no copy of its text.
 *
 * A filler that throws fails the caller's own step or transaction, as the imported function did.
 *
 * ## `alarmDoors`: what the alarm and availability doors ask of `team` (hadron-server#6888, slice 24)
 *
 * `api/graphql/schema/resolvers.agentTaskAlarms.ts` is the door of the App's alarm settings, of availability and of
 * the team's health. Three of its doors need `team`, and ask through this slot. Its record holds `team`'s own
 * functions, as they are, each called where the door called the imported function:
 *
 * - **`lockAppHostLapse` locks, and says so.** One advisory transaction lock, the App's host-lapse lock, and nothing
 *   else. The schedule's set door takes it `exclusive` when the write carries the lapse count or the report timeout,
 *   inside its write transaction, after the App's authority anchors and before it reads or writes the schedule row,
 *   so a lapse or a report-timeout decision in flight finishes under the old value or waits for the new one (#1863,
 *   #1881). That place is the door's code and does not move.
 * - **`cancelLiveReset` and `holdForStopLease` write, inside the caller's transaction.** The availability door calls
 *   them holding the per-worker lock, before it writes the record: the first ends the worker's live context reset and
 *   answers its outstanding stop lease; while one is outstanding, the second keeps the worker unavailable until the
 *   lease ends, and the door then writes nothing itself (cor:agt:050:27). Both take row locks of `team`'s own tables
 *   and of the worker's availability record, and no advisory lock.
 * - **`teamHealthView` reads, on the caller's client.** The door's gate decides who may read; the view is `team`'s
 *   answer, handed to the caller as it is (cor:agt:050:34).
 *
 * A filler that throws fails the door's own call or transaction, as the imported function did. The bounds of the
 * settings and the role-list words are not asked: they are `proj`'s own (`lib/agentTasks/alarmWords.ts`,
 * `lib/agentTasks/appRoleLists.ts`). A host key's recorded read goes through `platform`'s slot `hostKeys`.
 *
 * ## `registerAnswers`: the register answer of a task warning (hadron-server#6891, slice 27)
 *
 * A task warning tells its reader which role task answers it: the action register maps the warning's code to a task
 * for the caller's Agent (cor:agt:110:03). The register, its chains of system memories and its read gate are `team`'s
 * (rulings 0163, 0164, 0176), so `api/graphql/schema/resolvers.taskWarnings.ts` asks through this slot. Its one member
 * opens the answers of ONE bounded read:
 *
 * - **It reads on the caller's transaction and writes nothing.** `openRegisterAnswers` is handed the read's transaction,
 *   the caller's context on that transaction, the App and the read's deadline, and takes no lock. It answers at once
 *   (no promise): the lookups happen in `answer`.
 * - **`answer(code, agentId)` is gated as the caller**: MAPPED, UNMAPPED or UNRESOLVED only when the caller may read
 *   every system memory on the chains looked up, else WITHHELD. It may throw (a spent deadline, a failed read): the
 *   door turns that into a withheld answer for that code and every code after it, never into an error of the call.
 * - **`teamMemory()`** answers the App's team memory (null: none), which the door keeps for the request and hands back
 *   as the hint of the next read, so the request looks it up once.
 *
 * The other action answer `proj` asks for (the PR protocol's) goes through `platform`'s slot `actionAnswers`, which
 * already carries `resolveActionAnswer`.
 *
 * The ruling for these slots is the blanket one for slots that carry existing behaviour unchanged (question QOS of
 * the remainder epic, answered by Holger on 2026-12-16).
 *
 * ## The task doors' slots (hadron-server#6890, slice 26)
 *
 * Task creation, assignment, reassignment, rejection, finishing and cancellation (`api/graphql/schema/resolvers.agentTask.ts`)
 * and the matcher's assignment (`lib/agentTasks/matcher.ts`) take part in `team`'s stop signals, host operations,
 * session ends, context resets and wake budget, and read `team`'s host key doors and its view of an event's payload.
 * Each such effect is one slot here, filled by `team` with its own functions as they are; `lib/agentTasks/taskWriteNeeds.ts`
 * holds the calls, each under the name and with the arguments of the function that answers it, so a task door calls
 * it where and as it called `team`'s function: the same client, the same place in the transaction, the same lock
 * order (decided for now: counted in-transaction slots, an outbox later; question QOR of hadron-server#6864, answered
 * A by Holger on 2026-12-16). Three more of the doors' calls go through slots that already exist: the stop fence
 * through `stoppedAndHeld` above, and `isWorkerResetting`, `recordedKeyCall` and `resolveActionAnswer` through
 * `platform`'s `workerResets`, `hostKeys` and `actionAnswers` (`platform/needs.ts`).
 *
 * What the filler must keep to:
 *
 * - **Every member is `team`'s function itself**, nothing added and nothing removed.
 * - **Each runs on the client it is handed.** The in-transaction members are handed the task write's own transaction
 *   and open none of their own: `refuseStoppedAssignee` decides under the stop fence the write already holds, and the
 *   session end, its withdrawal and the context reset commit or roll back with the write. `launchForAssignment` alone
 *   is called after the write committed, on the root client, and opens its own transaction (cor:agt:070:08).
 * - **Every slot is required.** An empty one throws `NeedsUnfilledError` at the call, so the task door fails; it never
 *   reads as "no stop covers the assignee" or "no session end to ask" (question QI of hadron-server#6864: the stopped
 *   assignee check refuses, so its slot is required, and the others follow it).
 *
 * The locks each member takes (the order between them is the caller's, and is unchanged by the slot; cor:agt:090:03):
 *
 * | Slot | Member | Lock it takes in the transaction it is handed |
 * |---|---|---|
 * | `assigneeStops` | `refuseStoppedAssignee` | none (reads the live signals under the caller's stop fence) |
 * | `wakeBudget` | `lockWakeBudget` | advisory `wakebudget:<appId>`, exclusive, after the reports-to lock, after the worker locks and the member row when the write takes them (pinned in `platform/test/taskWriteTx7497.test.ts`), and before the worker row; a ticker's self-end takes no worker locks, so there it follows the reports-to lock directly (`team/test/integration/taskWriteSlots6890.test.ts`) |
 * | `assignmentLaunch` | `launchForAssignment` | none in the caller's; its own transaction after the commit |
 * | `sessionEnds` | `requestSessionEnd` | the request row it writes; it reads under the per-worker lock the caller holds |
 * | | `withdrawSessionEndRequests` | the request rows, by one conditional update |
 * | `contextResets` | `requestContextResetSafely` | a savepoint, and the reset row it writes |
 * | `hostKeyDoors` | `keyHostId` | none (one read on the client it is handed) |
 * | | `runAsSelfRecordedKeyCall` | none (marks the call in `team`'s own async context) |
 * | `eventPayloads` | `eventPayloadFor` | none (reads, judged for the reader's context: cor:agt:100:06) |
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds } from '../../shared/lib/needs.js';
import type { Context, ContextBase } from '../core/api/graphql/schema/resolvers.helpers.js';
import type { EventActor } from '../platform/lib/agentTasks/events.js';
import type { ActionAnswer } from '../platform/needs.js';

/** `team`'s steps of the matcher tick (`jobs/taskMatcher.ts`), each named for the function that fills it. */
export interface MatcherTickSteps {
  /** Step `lost-hosts`: write down every host registration that lapsed (cor:agt:070:01); answers how many. */
  readonly sweepLostHosts: (db: PrismaClient, now: Date) => Promise<number>;
  /** Step `expired-stop-signals`: end every stop signal whose until passed (cor:agt:090:05); answers the ended ids. */
  readonly sweepExpiredStopSignals: (db: PrismaClient, now: Date, anchor: number) => Promise<readonly string[]>;
  /** Step `context-cap`: a long-lived worker over its Agent's context cap, proven idle (cor:agt:050:27 part 12). */
  readonly contextCapTick: (db: PrismaClient, now: Date) => Promise<number>;
  /** Step `desired-starts`: start every long-lived worker that should run and has no session; answers how many. */
  readonly startDesiredWorkers: (db: PrismaClient, now: Date, anchor: number) => Promise<number>;
}

/** `team`'s steps of the stall tick (`jobs/taskStallEvaluator.ts`): each evaluator answers the alarms it raised, each sweep a count. */
export interface StallTickSteps {
  /** Step `host-delivery` (#5735). */
  readonly evaluateHostDelivery: (db: PrismaClient, now: Date) => Promise<readonly string[]>;
  /** Step `dark-workers` (#2755). */
  readonly evaluateDarkWorkers: (db: PrismaClient, now: Date) => Promise<readonly string[]>;
  /** Step `stale-sweeps` (#4233). */
  readonly evaluateStaleSweeps: (db: PrismaClient, now: Date) => Promise<readonly string[]>;
  /** Step `team-dark` (#4531). */
  readonly evaluateTeamDark: (db: PrismaClient, now: Date) => Promise<readonly string[]>;
  /** Step `relaunch-stuck` (#5704). */
  readonly evaluateRelaunchStuck: (db: PrismaClient, now: Date) => Promise<readonly string[]>;
  /** Step `session-ends` (#1709). */
  readonly sweepSessionEndRequests: (db: PrismaClient, now: Date) => Promise<number>;
  /** Step `host-operations` (#1881). */
  readonly sweepUnreportedHostOperations: (db: PrismaClient, now: Date) => Promise<number>;
  /** Step `context-resets` (#2162). */
  readonly sweepContextResets: (db: PrismaClient, now: Date) => Promise<number>;
}

import type { DbClient as Db } from '../../shared/integrations/db/dbClient.js';

/** A live stop signal as `proj` reads it: its id and its level (cor:agt:090:01, weakest first). */
export type StopCover = { readonly id: string; readonly level: 'pause-dispatch' | 'pause' | 'halt' };
/** workerId → the live signals covering it. A worker no live signal covers is absent. */
export type StopCoverage = ReadonlyMap<string, readonly StopCover[]>;
/** What a live host can launch: workerId → families, and workerId → the models its assignments name. */
export type Launchable = { families: Map<string, string[]>; models: Map<string, (string | null)[]> };

/** `team`'s answers about stopped and held workers (see the head of this file), each named for the function that fills it. */
export interface StoppedAndHeld {
  /** LOCKS: the App's stop fence, one advisory transaction lock. A decider takes it `shared`, at its place in the lock order. */
  readonly lockStopFence: (tx: Prisma.TransactionClient, appId: string, mode: 'exclusive' | 'shared') => Promise<void>;
  /** The live signals covering each of `workerIds` (null: every worker of the App) at `now` (cor:agt:090:02). */
  readonly coveringSignals: (db: Db, appId: string, workerIds: string[] | null, now: Date) => Promise<StopCoverage>;
  /** The workers of `covering` under a `pause` or `halt` (ticks and stall time stop; R71's creator). */
  readonly timeStoppedWorkers: (covering: StopCoverage) => Set<string>;
  /** SQL predicate over alias `s` of `team_stop_signals`: the signal is live at `now` (090:05). */
  readonly liveSql: (now: Date) => Prisma.Sql;
  /** SQL predicate: the worker `workerColumn` waits on a session end (#1709). */
  readonly pendingSessionEndSql: (workerColumn: Prisma.Sql) => Prisma.Sql;
  /** SQL predicate: the worker `workerExpr` of the App `appExpr` is held by a lapsed host (#5735, R7). */
  readonly heldWorkerSql: (appExpr: Prisma.Sql, workerExpr: Prisma.Sql) => Prisma.Sql;
  /** The families and models each worker is launchable as through a live registration (cor:agt:060:04). */
  readonly loadLaunchable: (db: Db, scope: { appId: string } | { workerIds: string[] }, now: Date) => Promise<Launchable>;
  /** Each worker's pending reason (a team pause, a stop signal, its own pause, no task), or null. */
  readonly loadPendingReasons: (db: Db, appId: string, workerIds: string[], now: Date) => Promise<ReadonlyMap<string, string | null>>;
  /** The pending reasons that exempt a worker from every trigger. */
  readonly exemptPending: ReadonlySet<string>;
}

/** One worker's line of the team's health: the age of its oldest unacknowledged wake, null when it has none. */
export type TeamHealthWorkerLine = { workerId: string; role: string | null; oldestWakeAgeSeconds: number | null };
/** The team's health as `Query.teamHealth` serves it (cor:agt:050:34; `asOf` and `live`: #7107). */
export type TeamHealthAnswer = {
  appId: string; dark: boolean; episodeStart: Date | null; windowSeconds: number; workers: TeamHealthWorkerLine[];
  asOf: Date; live: boolean;
};

/** What the alarm and availability doors ask of `team` (see the head of this file), each named for the function that fills it. */
export interface AlarmDoors {
  /** LOCKS: the App's host-lapse lock, one advisory transaction lock. The schedule's writer takes it `exclusive` (#1863, #1881). */
  readonly lockAppHostLapse: (tx: Prisma.TransactionClient, appId: string, mode: 'exclusive' | 'shared') => Promise<void>;
  /** WRITES: end the worker's live context reset (its epoch moves); answers its outstanding stop lease, or null (cor:agt:050:27). */
  readonly cancelLiveReset: (
    tx: Prisma.TransactionClient, workerId: string, reason: 'CANCELLED_BY_CLEAR' | 'HOST_LOST', now: Date,
  ) => Promise<{ resetId: string; leaseEnd: Date } | null>;
  /** WRITES: keep the worker unavailable until the stop lease ends, instead of making it available now. */
  readonly holdForStopLease: (
    tx: Prisma.TransactionClient, w: { workerId: string; appId: string }, lease: { resetId: string; leaseEnd: Date }, now: Date,
  ) => Promise<void>;
  /** Whether the App's team is dark, the episode's start, and each worker's oldest unacknowledged wake age (cor:agt:050:34). */
  readonly teamHealthView: (
    db: PrismaClient, app: { id: string; organizationId: string | null; ownerUserId: string | null }, now?: Date,
  ) => Promise<TeamHealthAnswer>;
}

/** The task as `team`'s session end reads it: as it was BEFORE the write (`team/lib/hostOperations/sessionEnd.ts`). */
export type SessionEndTask = { id: string; closeSessionWhenDone: boolean; assigneeWorkerId: string | null };
/** Why a session end is asked for a task that did not end (#4265, #6054): see `requestSessionEnd`. */
export type SessionEndCause = 'reassigned' | 'handed-back' | 'rejected';

/** `team`'s check that a stop signal covers no worker a task write names as its assignee (cor:agt:090:03). */
export interface AssigneeStops {
  /** Refuse `TASK_STOPPED` while a live stop signal covers `workerId`. Reads only, under the caller's stop fence; takes no lock. */
  readonly refuseStoppedAssignee: (tx: Prisma.TransactionClient, appId: string, workerId: string, now: Date, taskId?: string) => Promise<void>;
}

/** `team`'s wake-budget lock, for a task write that needs it before a worker row (#5899). */
export interface WakeBudget {
  /** LOCKS: the App's wake budget, one advisory transaction lock. */
  readonly lockWakeBudget: (tx: Pick<Prisma.TransactionClient, '$executeRaw'>, appId: string) => Promise<void>;
}

/** `team`'s start of an assigned worker through its host (cor:agt:070:08). */
export interface AssignmentLaunch {
  /** After the assignment committed, on the root client, in a transaction of its own; never throws. Answers the operation id, or null. */
  readonly launchForAssignment: (
    db: PrismaClient,
    a: { appId: string; taskId: string; workerId: string; family?: string },
    now?: Date,
    anchor?: number,
  ) => Promise<string | null>;
}

/** `team`'s session-end requests (cor:agt:050:10, #1709). */
export interface SessionEnds {
  /** Ask the assignee to end its session, in the caller's transaction. Answers the request, or null when none is asked. */
  readonly requestSessionEnd: (
    tx: Prisma.TransactionClient,
    args: { appId: string; task: SessionEndTask; actor: EventActor; now: Date; cause?: SessionEndCause },
  ) => Promise<{ id: string; sessionId: string; dueAt: Date } | null>;
  /** Withdraw a worker's open session-end requests when it is given an open task (#7057); answers how many. */
  readonly withdrawSessionEndRequests: (tx: Prisma.TransactionClient, workerId: string | null | undefined, now: Date) => Promise<number>;
}

/** `team`'s context reset at a task's end (cor:agt:050:27, #2162). */
export interface ContextResets {
  /** Ask for a reset inside a savepoint of the caller's transaction: a failure rolls back to it and answers null. */
  readonly requestContextResetSafely: (
    tx: Prisma.TransactionClient,
    a: { appId: string; task: { id: string; assigneeWorkerId: string | null }; wasStarted: boolean; sessionEndRequested: boolean; actor: EventActor; now: Date },
  ) => Promise<{ resetId: string; issued: boolean } | null>;
}

/** `team`'s host key doors (cor:agt:070:04, cor:agt:070:07). The use record itself goes through `platform`'s `hostKeys`. */
export interface HostKeyDoors {
  /** The host this key operates as now, or null. Reads on the client it is handed (the caller's transaction where it has one). */
  readonly keyHostId: (db: Db, key: { appKeyId: string; appId: string }) => Promise<string | null>;
  /** Run `fn` as a call whose host-key use its caller records itself, so the shared read wrappers write no second row. */
  readonly runAsSelfRecordedKeyCall: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** `team`'s view of an event's payload for one reader (cor:agt:100:06: a dark-worker alarm's evidence). */
export interface EventPayloads {
  readonly eventPayloadFor: (e: { type: string; appId: string; payload: unknown }, ctx: Context) => Promise<unknown>;
}

/** The register answers of one bounded read (see "`registerAnswers`" at the head of this file). */
export interface OpenRegisterAnswers {
  /** What `code` maps to for the Agent `agentId`, gated as the caller the lookup was opened for. May throw. */
  answer: (code: string, agentId: string) => Promise<ActionAnswer>;
  /** The App's team memory, or null when it has none. */
  teamMemory: () => Promise<string | null>;
}

/** `team`'s action register, as a task warning asks it (see the head of this file), named for the function that fills it. */
export interface RegisterAnswers {
  /** Open the answers of one bounded read on `tx`, for the caller of `c`, until `deadline` (epoch ms). Reads only; no lock. */
  readonly openRegisterAnswers: (
    tx: Prisma.TransactionClient, c: ContextBase, appId: string, deadline: number, teamMemoryHint?: string | null,
  ) => OpenRegisterAnswers;
}

export interface ProjNeeds {
  /** `team`'s steps of the matcher tick, as a record. See the head of this file. */
  matcherTickSteps: () => Promise<MatcherTickSteps>;
  /** `team`'s steps of the stall tick, as a record. See the head of this file. */
  stallTickSteps: () => Promise<StallTickSteps>;
  /** `team`'s answers about stopped and held workers, as a record. See the head of this file. */
  stoppedAndHeld: () => Promise<StoppedAndHeld>;
  /** What the alarm and availability doors ask of `team`, as a record. See the head of this file. */
  alarmDoors: () => Promise<AlarmDoors>;
  /** `team`'s stopped-assignee check. See "The task doors' slots" at the head of this file. */
  assigneeStops: () => Promise<AssigneeStops>;
  /** `team`'s wake-budget lock. The same. */
  wakeBudget: () => Promise<WakeBudget>;
  /** `team`'s start of an assigned worker. The same. */
  assignmentLaunch: () => Promise<AssignmentLaunch>;
  /** `team`'s session-end requests. The same. */
  sessionEnds: () => Promise<SessionEnds>;
  /** `team`'s context reset at a task's end. The same. */
  contextResets: () => Promise<ContextResets>;
  /** `team`'s host key doors. The same. */
  hostKeyDoors: () => Promise<HostKeyDoors>;
  /** `team`'s view of an event's payload. The same. */
  eventPayloads: () => Promise<EventPayloads>;
  /** `team`'s action register for a task warning's codes, as a record. See the head of this file. */
  registerAnswers: () => Promise<RegisterAnswers>;
}

export const projNeeds = defineNeeds<ProjNeeds>('proj', {
  matcherTickSteps: { required: true },
  stallTickSteps: { required: true },
  stoppedAndHeld: { required: true },
  alarmDoors: { required: true },
  assigneeStops: { required: true },
  wakeBudget: { required: true },
  assignmentLaunch: { required: true },
  sessionEnds: { required: true },
  contextResets: { required: true },
  hostKeyDoors: { required: true },
  eventPayloads: { required: true },
  registerAnswers: { required: true },
});
