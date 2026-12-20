/**
 * #1707 (Task Management T3) — the matcher's sweep (plan design:agent-tasks
 * §5). Every minute:
 *
 *   1. write down every host registration that lapsed (`host.lost`,
 *      cor:agt:070:01);
 *   2. write down every worker availability whose `until` passed (#1766,
 *      cor:agt:060:02), before matching, so the worker is matched in this
 *      same pass;
 *   3. write down every stop signal whose until passed (#2022, cor:agt:090:05),
 *      with its notices, so a worker it no longer covers is matched in this pass;
 *   4. (#3246) release each match-now reservation whose one attempt never ran (the process died between the create
 *      commit and the attempt) after a fixed, tunable time, and make that attempt (cor:agt:060:10);
 *   5. (#3825) purge match outcomes past the 168 h retention;
 *   6. match every App's queued tasks to workers free for work
 *      (cor:agt:060:06), and record the stop holds of what stays queued;
 *   7. (#4231) start every long-lived worker that should run and has no
 *      session, in each App that applies its sweep (src/lib/desiredState/desiredStart.ts).
 *
 * The sweep backs up the event-driven runs (`matchAfterChange`: a task created
 * with no assignee, a task finished or cancelled, an availability change) and
 * catches what they don't see: a worker binding a session, a stall mark
 * clearing, an `until` lapsing (recorded in step 2). Overlapping runs, here or
 * on another instance, are safe: see the concurrency note in
 * src/lib/agentTasks/matcher.ts, and step 2's guarded update.
 *
 * Off under NODE_ENV=test (tests drive `taskMatcherTick` with a controllable
 * clock) and when DISABLE_TASK_MATCHER=true, which also turns off the
 * event-driven runs and the lapse recording.
 */

import type { PrismaClient } from '../../../generated/prisma/index.js';
import { matchQueuedTasks, recoverInterruptedMatches } from '../lib/agentTasks/matcher.js';
import { purgeMatchOutcomes } from '../lib/agentTasks/matchOutcomes.js';
import { recordLapsedAvailability } from '../lib/agentTasks/availability.js';
import { projNeeds } from '../needs.js';
import { anchorNow } from '../../../shared/lib/clockAnchor.js';
import { jobStep, runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

/**
 * #6887: `team`'s steps of this tick (`proj/needs.ts`, `matcherTickSteps`). Read in each step, inside its `try`, so a
 * filler that fails fails that step only, as a failing step of `team` always did.
 */
const teamSteps = () => projNeeds.use('matcherTickSteps')();

/** #7098: the job name of this loop's `job.pass` line. */
export const TASK_MATCHER_JOB = 'task-matcher';

export type TaskMatcherTickResult = { lost: number; lapsed: number; expired: number; recovered: number; matched: number; desiredStarts: number };

/** The line each of `team`'s four steps logs when it throws, in run order (#7326): the test reads this list, so a reworded line cannot drift from it. */
export const MATCHER_TEAM_FAILURE_LINES: readonly string[] = [
  '[task-matcher] host lapse sweep failed:',
  '[task-matcher] stop signal expiry sweep failed:',
  '[task-matcher] context cap pass failed:',
  '[task-matcher] desired-state starts failed:',
];

/**
 * One pass at `now`. Each step runs even when an earlier one failed. Four steps are `team`'s, run through `proj`'s slot
 * at these places (#6887): lost hosts, expired stop signals, the context cap and desired starts, in the order the pass
 * runs them. #7098: each step is a `jobStep`, timed and counted in the `job.pass` line when the pass runs under
 * `runJobPass` (the loop below), and a pass-through otherwise.
 */
export async function taskMatcherTick(db: PrismaClient, now = new Date()): Promise<TaskMatcherTickResult> {
  // #2022: the monotonic half of `now`'s sample, so every stop decision of the pass is made at its own moment.
  const anchor = anchorNow();
  const result: TaskMatcherTickResult = { lost: 0, lapsed: 0, expired: 0, recovered: 0, matched: 0, desiredStarts: 0 };
  try {
    result.lost = await jobStep('lost-hosts', async () => (await teamSteps()).sweepLostHosts(db, now));
  } catch (err) {
    console.error(MATCHER_TEAM_FAILURE_LINES[0], err);
  }
  try {
    result.lapsed = await jobStep('lapsed-availability', () => recordLapsedAvailability(db, now));
  } catch (err) {
    console.error('[task-matcher] availability lapse sweep failed:', err);
  }
  try {
    result.expired = await jobStep('expired-stop-signals', async () => (await (await teamSteps()).sweepExpiredStopSignals(db, now, anchor)).length);
  } catch (err) {
    console.error(MATCHER_TEAM_FAILURE_LINES[1], err);
  }
  try {
    // #3246: before the matching pass, so a task released here is assigned or marked in this same pass.
    result.recovered = await jobStep('interrupted-matches', () => recoverInterruptedMatches(db, now));
  } catch (err) {
    console.error('[task-matcher] recovering interrupted matches failed:', err);
  }
  try {
    // #4225 S4b: a long-lived worker over its Agent's context cap, proven idle (cor:agt:050:27 part 12).
    await jobStep('context-cap', async () => (await teamSteps()).contextCapTick(db, now));
  } catch (err) {
    console.error(MATCHER_TEAM_FAILURE_LINES[2], err);
  }
  try {
    // #3825: match outcomes older than the 168 h retention (no window can read them); bounded per pass.
    await jobStep('purge-match-outcomes', () => purgeMatchOutcomes(db));
  } catch (err) {
    console.error('[task-matcher] purging match outcomes failed:', err);
  }
  try {
    result.matched = await jobStep('match', async () => (await matchQueuedTasks(db, now, { anchor })).length);
  } catch (err) {
    console.error('[task-matcher] matching failed:', err);
  }
  try {
    // #4231: after matching, so a task's own start (cor:agt:070:08) goes first.
    result.desiredStarts = await jobStep('desired-starts', async () => (await teamSteps()).startDesiredWorkers(db, now, anchor));
  } catch (err) {
    console.error(MATCHER_TEAM_FAILURE_LINES[3], err);
  }
  return result;
}

/** Start the periodic loop (default 60s). Returns the interval handle. */
export function startTaskMatcherLoop(db: PrismaClient, opts: { intervalMs?: number } = {}): NodeJS.Timeout {
  const intervalMs = opts.intervalMs ?? 60_000;
  let running = false;
  return setInterval(() => {
    // A pass slower than the interval is skipped rather than stacked.
    if (running) return;
    running = true;
    runJobPass(TASK_MATCHER_JOB, () => taskMatcherTick(db))
      .catch((err) => console.error('[task-matcher] tick error:', err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
}
