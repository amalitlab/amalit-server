/**
 * #1706 (Task Management T2) — the stall evaluator loop (plan
 * design:agent-tasks §4). Every minute:
 *
 *   1. evaluate every open task against the four stall rules and raise each
 *      due alarm once per episode (cor:agt:050:13–:17);
 *   2. wake the next owner up the chain of every alarm still unacknowledged
 *      one window on (cor:agt:050:19, :20);
 *   3. write down that a stalled worker acted again (cor:agt:060:07);
 *   4. (#1708) record, once, each task wake whose subject is dormant and so
 *      cannot be delivered (cor:agt:080:11). It launches nothing (T6).
 *   5. (#1709) resolve each session-end request whose grace has passed
 *      (cor:agt:050:10): the session ended, or the platform issues
 *      `worker.end` for it to a live host, or there is no live host.
 *   6. (#2162) end each context reset whose claim lease lapsed, whose session
 *      ended, or whose `worker.reset-context` operation settled, and release
 *      the `resetting` marks they held (cor:agt:050:27). It runs after the
 *      host-operation settle so an operation timed out this pass ends its
 *      reset in the same pass.
 *   7. (#2755) raise the dark-worker alarm for each worker that is OVERDUE or has a wake unacknowledged past the
 *      App's window, once per episode, and end the episodes that cleared (cor:agt:100:06, Proposed). OVERDUE is exempt for
 *      a worker that is only waiting (#8598, see darkWorker.ts).
 *   8. (#2763, #4375) raise the lead-cadence alarm for each lead that made no assignment for 60 minutes while a
 *      worker under it was free for work, once per episode (cor:agt:050:31).
 *   9. (#3819 slice 1) open and end the saturation episodes, raising one task-less, chain-less alarm per episode for a
 *      family/tier/role combination the platform could not give work to (cor:agt:060:14, :15, Proposed).
 *  10. (#4531) open and end the dark-team episode of each App, raising one chain-less, wake-less `team.dark` alarm per
 *      episode and one `team.recovered` when it clears (cor:agt:050:34, Proposed).
 *  11. (#5704) end the relaunch-stuck episodes whose condition is gone and raise one `alarm.relaunch-stuck` for each
 *      episode open longer than its App's `relaunchAlarmMinutes` (cor:agt:070:01, Holger QAI answer A).
 *  12. (#5735) raise the host-delivery alarm for each host with an overdue wake that acknowledged nothing inside the
 *      App's window, once per episode; it runs before step 7, which holds that host's dark-worker wakes.
 *
 * No claim race, unlike the scheduler: every write is idempotent on its own
 * key (the episode's unique index, a conditional wake stamp, a conditional
 * availability update), so several instances may run it at once and a re-run
 * is a no-op. Delivering a wake is the router's, through the due-wake read
(src/lib/agentTasks/taskWakes.ts); this loop never delivers.
 *
 * Off under NODE_ENV=test (tests drive `taskStallTick` with a controllable
 * clock) and when DISABLE_TASK_STALL_EVALUATOR=true.
 */

import type { PrismaClient } from '../../../generated/prisma/index.js';
import { evaluateStalls, recordEndedEscalations, wakeDueOwners } from '../lib/agentTasks/stall.js';
import { clearStalledMarks } from '../lib/agentTasks/availability.js';
import { recordUndeliverableTaskWakes } from '../lib/agentTasks/taskWakes.js';
import { anchorNow } from '../../../shared/lib/clockAnchor.js';
import { recordStallPass } from '../lib/agentTasks/stallGap.js';
import { evaluateLeadCadence } from '../lib/agentTasks/leadCadence.js';
import { evaluateSaturation } from '../lib/agentTasks/saturation.js';
import { projNeeds } from '../needs.js';
import { jobStep, runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

/**
 * #6887: `team`'s steps of this tick (`proj/needs.ts`, `stallTickSteps`). Read in each step, inside its `try`, so a
 * filler that fails fails that step only, as a failing step of `team` always did.
 */
const teamSteps = () => projNeeds.use('stallTickSteps')();

/** #7098: the job name of this loop's `job.pass` line. */
export const TASK_STALL_JOB = 'task-stall';

export type TaskStallTickResult = { raised: number; woken: number; cleared: number; undeliverable: number; sessionEnds: number; hostOperationsSettled: number; contextResetsEnded: number; darkRaised: number; cadenceRaised: number; staleSweepRaised: number; saturationRaised: number; teamDarkRaised: number; relaunchStuckRaised: number; hostDeliveryRaised: number };

/** The line each of `team`'s eight steps logs when it throws, in run order (#7326): the test reads this list, so a reworded line cannot drift from it. */
export const STALL_TEAM_FAILURE_LINES: readonly string[] = [
  '[task-stall] host-delivery evaluation failed:',
  '[task-stall] dark-worker evaluation failed:',
  '[task-stall] stale-sweep evaluation failed:',
  '[task-stall] team-dark evaluation failed:',
  '[task-stall] relaunch-stuck evaluation failed:',
  '[task-stall] resolving session-end requests failed:',
  '[task-stall] settling unreported host operations failed:',
  '[task-stall] sweeping context resets failed:',
];

/**
 * One pass at `now`. Each step runs even when an earlier one failed. The host-delivery, dark-worker, stale-sweep,
 * team-dark and relaunch-stuck passes and the session-end, host-operation and context-reset sweeps are `team`'s, run
 * through `proj`'s slot at these places (#6887). #7098: each step is a `jobStep`, timed and counted
 * in the `job.pass` line when the pass runs under `runJobPass` (the loop below), and a pass-through otherwise.
 */
export async function taskStallTick(db: PrismaClient, now = new Date()): Promise<TaskStallTickResult> {
  const result: TaskStallTickResult = { raised: 0, woken: 0, cleared: 0, undeliverable: 0, sessionEnds: 0, hostOperationsSettled: 0, contextResetsEnded: 0, darkRaised: 0, cadenceRaised: 0, staleSweepRaised: 0, saturationRaised: 0, teamDarkRaised: 0, relaunchStuckRaised: 0, hostDeliveryRaised: 0 };
  // #2022: the monotonic half of `now`'s sample, so a raise decides at its own moment (stall.ts raiseStallAlarm).
  const anchor = anchorNow();
  try {
    result.raised = await jobStep('stalls', async () => (await evaluateStalls(db, now, anchor)).length);
  } catch (err) {
    console.error('[task-stall] evaluation failed:', err);
  }
  // #5735: before the dark-worker pass, so a dark alarm raised in this pass is already held.
  try {
    result.hostDeliveryRaised = await jobStep('host-delivery', async () => (await (await teamSteps()).evaluateHostDelivery(db, now)).length);
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[0], err);
  }
  // #2755: before the escalation below, so an episode whose conditions cleared is ended first and its next owner is not
  // woken on a stale schedule (the task alarms re-derive that inside wakeDueOwners; the dark alarm settles it here).
  try {
    result.darkRaised = await jobStep('dark-workers', async () => (await (await teamSteps()).evaluateDarkWorkers(db, now)).length);
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[1], err);
  }
  // #2763: with the dark-worker pass, before the escalation, for the same reason.
  try {
    result.cadenceRaised = await jobStep('lead-cadence', async () => (await evaluateLeadCadence(db, now)).length);
  } catch (err) {
    console.error('[task-stall] lead-cadence evaluation failed:', err);
  }
  // #4233: a host whose sweep stopped reporting; before the escalation, for the same reason.
  try {
    result.staleSweepRaised = await jobStep('stale-sweeps', async () => (await (await teamSteps()).evaluateStaleSweeps(db, now)).length);
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[2], err);
  }
  // #3819 slice 1: the saturation episodes and their alarm (cor:agt:060:14, :15). Its alarm has no chain, so the
  // escalation below never wakes anyone for it; it runs with the other episode passes for one ordering.
  try {
    result.saturationRaised = await jobStep('saturation', async () => (await evaluateSaturation(db, now)).length);
  } catch (err) {
    console.error('[task-stall] saturation evaluation failed:', err);
  }
  // #4531: the dark-team episode and its alarm (cor:agt:050:34). Its alarm has no chain and no schedule row, so the
  // escalation below never wakes anyone for it; it runs with the other episode passes for one ordering.
  try {
    result.teamDarkRaised = await jobStep('team-dark', async () => (await (await teamSteps()).evaluateTeamDark(db, now)).length);
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[3], err);
  }
  // #5704: a host that has reported for longer than the App's limit that it cannot bring a worker back. Before the
  // escalation, so an episode whose condition is gone is ended first and its next owner is not woken.
  try {
    result.relaunchStuckRaised = await jobStep('relaunch-stuck', async () => (await (await teamSteps()).evaluateRelaunchStuck(db, now)).length);
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[4], err);
  }
  try {
    result.woken = await jobStep('wake-due-owners', () => wakeDueOwners(db, now));
  } catch (err) {
    console.error('[task-stall] escalation failed:', err);
  }
  try {
    // #3934 (V77): after the episode passes above, record the end of every alarm whose escalation has stopped (once).
    const recorded = await jobStep('escalation-ends', () => recordEndedEscalations(db, now));
    // The first pass after deploy drains the existing unacknowledged history once; say so, so the drain is visible.
    if (recorded > 0) console.log(`[task-stall] recorded ${recorded} escalation end(s)`);
  } catch (err) {
    console.error('[task-stall] recording escalation ends failed:', err);
  }
  try {
    result.cleared = await jobStep('clear-stall-marks', () => clearStalledMarks(db, now));
  } catch (err) {
    console.error('[task-stall] clearing stall marks failed:', err);
  }
  try {
    result.undeliverable = await jobStep('undeliverable-wakes', () => recordUndeliverableTaskWakes(db, now));
  } catch (err) {
    console.error('[task-stall] recording undeliverable task wakes failed:', err);
  }
  try {
    result.sessionEnds = await jobStep('session-ends', async () => (await teamSteps()).sweepSessionEndRequests(db, now));
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[5], err);
  }
  try {
    // #1881 (cor:agt:070:02): nothing stays in flight forever.
    result.hostOperationsSettled = await jobStep('host-operations', async () => (await teamSteps()).sweepUnreportedHostOperations(db, now));
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[6], err);
  }
  try {
    result.contextResetsEnded = await jobStep('context-resets', async () => (await teamSteps()).sweepContextResets(db, now));
  } catch (err) {
    console.error(STALL_TEAM_FAILURE_LINES[7], err);
  }
  return result;
}

/**
 * #3775 A (cor:agt:050:32): the production pass. Records that a pass starts at `now` (a gap of more than 5 minutes since
 * the previous recorded pass joins its end to the silence floors) and then runs {@link taskStallTick}. A failure to
 * record SKIPS this pass (BLIND P2, #4452): running the tick un-floored after a real gap would raise alarms that count the
 * downtime as silence, and they persist. The recorded pass time does not move, so the next pass records the same gap and
 * floors it; the cost is one deferred minute. `taskStallTick` itself keeps no gap bookkeeping, so tests of the other stall rules tick any clock they like.
 */
export async function taskStallPass(db: PrismaClient, now = new Date()): Promise<TaskStallTickResult> {
  try {
    await jobStep('record-pass', () => recordStallPass(db, now));
  } catch (err) {
    console.error('[task-stall] recording the pass failed; skipping this pass:', err);
    return { raised: 0, woken: 0, cleared: 0, undeliverable: 0, sessionEnds: 0, hostOperationsSettled: 0, contextResetsEnded: 0, darkRaised: 0, cadenceRaised: 0, staleSweepRaised: 0, saturationRaised: 0, teamDarkRaised: 0, relaunchStuckRaised: 0, hostDeliveryRaised: 0 };
  }
  return taskStallTick(db, now);
}

/** Start the periodic loop (default 60s). Returns the interval handle. */
export function startTaskStallEvaluatorLoop(db: PrismaClient, opts: { intervalMs?: number } = {}): NodeJS.Timeout {
  const intervalMs = opts.intervalMs ?? 60_000;
  let running = false;
  return setInterval(() => {
    // A pass slower than the interval is skipped rather than stacked.
    if (running) return;
    running = true;
    runJobPass(TASK_STALL_JOB, () => taskStallPass(db))
      .catch((err) => console.error('[task-stall] tick error:', err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
}
