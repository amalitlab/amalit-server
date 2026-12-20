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
 * The ruling for these slots is the blanket one for slots that carry existing behaviour unchanged (question QOS of
 * the remainder epic, answered by Holger on 2026-12-16).
 */
import type { PrismaClient } from '../../generated/prisma/index.js';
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

export interface ProjNeeds {
  /** `team`'s steps of the matcher tick, as a record. See the head of this file. */
  matcherTickSteps: () => Promise<MatcherTickSteps>;
  /** `team`'s steps of the stall tick, as a record. See the head of this file. */
  stallTickSteps: () => Promise<StallTickSteps>;
}

export const projNeeds = defineNeeds<ProjNeeds>('proj', {
  matcherTickSteps: { required: true },
  stallTickSteps: { required: true },
});
