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
 * The ruling for these slots is the blanket one for slots that carry existing behaviour unchanged (question QOS of
 * the remainder epic, answered by Holger on 2026-12-16).
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds } from '../../shared/lib/needs.js';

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

type Db = PrismaClient | Prisma.TransactionClient;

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

export interface ProjNeeds {
  /** `team`'s steps of the matcher tick, as a record. See the head of this file. */
  matcherTickSteps: () => Promise<MatcherTickSteps>;
  /** `team`'s steps of the stall tick, as a record. See the head of this file. */
  stallTickSteps: () => Promise<StallTickSteps>;
  /** `team`'s answers about stopped and held workers, as a record. See the head of this file. */
  stoppedAndHeld: () => Promise<StoppedAndHeld>;
}

export const projNeeds = defineNeeds<ProjNeeds>('proj', {
  matcherTickSteps: { required: true },
  stallTickSteps: { required: true },
  stoppedAndHeld: { required: true },
});
