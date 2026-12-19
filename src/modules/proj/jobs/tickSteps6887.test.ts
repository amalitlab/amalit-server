/**
 * hadron-server#6887 (slice 23 of #6864): the matcher tick and the stall tick run `team`'s steps through `proj`'s slots
 * `matcherTickSteps` and `stallTickSteps` (`src/modules/proj/needs.ts`), at the places they ran before.
 *
 * Each test fills the two slots with recorders, under `team`'s name as the composition does, and puts the setup's own
 * fillers back afterwards. A recorder writes down the step of the pass it ran in (the `jobStep` name of the
 * `job.pass` line), so the pins hold three things the step-name list of `jobPass7098.test.ts` does not: which of
 * `team`'s functions runs in which step, what each is handed, and that a failing step stops none of the others.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';
import { currentWorkScope } from '../../../shared/lib/telemetry/workScope.js';
import { projNeeds, type MatcherTickSteps, type StallTickSteps } from '../needs.js';
import { TASK_MATCHER_JOB, taskMatcherTick } from './taskMatcher.js';
import { TASK_STALL_JOB, taskStallTick } from './taskStallEvaluator.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const NOW = new Date('2026-12-19T04:00:00.000Z');

type Call = { member: string; step: string | null; args: unknown[] };

/** A record whose every member writes down its call and answers `answer(member)`, or throws for a member in `failing`. */
function recorder<T extends object>(members: readonly (keyof T & string)[], answer: (member: string) => unknown, failing: ReadonlySet<string>, calls: Call[]): T {
  const record: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const member of members) {
    record[member] = async (...args: unknown[]) => {
      calls.push({ member, step: currentWorkScope()?.name ?? null, args });
      if (failing.has(member)) throw new Error(`${member} failed on purpose (#6887)`);
      return answer(member);
    };
  }
  return Object.freeze(record) as T;
}

/**
 * Every member of the slot's interface, as a `Record<keyof T, true>`: a member added to `MatcherTickSteps` or
 * `StallTickSteps` fails to compile here until the recorder lists it (#7247), which a `satisfies readonly (keyof T)[]`
 * list does not do (it allows a member to be missing).
 */
const MATCHER_RECORD: Record<keyof MatcherTickSteps, true> = {
  sweepLostHosts: true, sweepExpiredStopSignals: true, contextCapTick: true, startDesiredWorkers: true,
};
const STALL_RECORD: Record<keyof StallTickSteps, true> = {
  evaluateHostDelivery: true, evaluateDarkWorkers: true, evaluateStaleSweeps: true, evaluateTeamDark: true,
  evaluateRelaunchStuck: true, sweepSessionEndRequests: true, sweepUnreportedHostOperations: true, sweepContextResets: true,
};
const MATCHER_MEMBERS = Object.keys(MATCHER_RECORD) as (keyof MatcherTickSteps & string)[];
const STALL_MEMBERS = Object.keys(STALL_RECORD) as (keyof StallTickSteps & string)[];

/** The failure line each team step logs when it throws (`taskMatcher.ts`, `taskStallEvaluator.ts`): proj's own steps log others. */
const MATCHER_TEAM_FAILURE_LINES = [
  '[task-matcher] host lapse sweep failed:', '[task-matcher] stop signal expiry sweep failed:',
  '[task-matcher] context cap pass failed:', '[task-matcher] desired-state starts failed:',
];
const STALL_TEAM_FAILURE_LINES = [
  '[task-stall] host-delivery evaluation failed:', '[task-stall] dark-worker evaluation failed:',
  '[task-stall] stale-sweep evaluation failed:', '[task-stall] team-dark evaluation failed:',
  '[task-stall] relaunch-stuck evaluation failed:', '[task-stall] resolving session-end requests failed:',
  '[task-stall] settling unreported host operations failed:', '[task-stall] sweeping context resets failed:',
];

/** The step of the pass each member runs in, in run order: the places the steps held before the slot. */
const MATCHER_PLACES = [
  ['sweepLostHosts', 'lost-hosts'], ['sweepExpiredStopSignals', 'expired-stop-signals'], ['contextCapTick', 'context-cap'],
  ['startDesiredWorkers', 'desired-starts'],
];
const STALL_PLACES = [
  ['evaluateHostDelivery', 'host-delivery'], ['evaluateDarkWorkers', 'dark-workers'], ['evaluateStaleSweeps', 'stale-sweeps'],
  ['evaluateTeamDark', 'team-dark'], ['evaluateRelaunchStuck', 'relaunch-stuck'], ['sweepSessionEndRequests', 'session-ends'],
  ['sweepUnreportedHostOperations', 'host-operations'], ['sweepContextResets', 'context-resets'],
];

/** What each member answers: an evaluator its raised ids, a sweep its count; distinct per member so a mix-up shows. */
const answers: Record<string, unknown> = {
  sweepLostHosts: 3, sweepExpiredStopSignals: ['s1', 's2'], contextCapTick: 9, startDesiredWorkers: 4,
  evaluateHostDelivery: ['h1'], evaluateDarkWorkers: ['d1', 'd2'], evaluateStaleSweeps: ['w1', 'w2', 'w3'],
  evaluateTeamDark: ['t1', 't2', 't3', 't4'], evaluateRelaunchStuck: ['r1', 'r2', 'r3', 'r4', 'r5'],
  sweepSessionEndRequests: 6, sweepUnreportedHostOperations: 7, sweepContextResets: 8,
};

let restore: Array<() => void> = [];
let calls: Call[] = [];

function fill(failing: ReadonlySet<string> = new Set()) {
  const matcher = recorder<MatcherTickSteps>(MATCHER_MEMBERS, (m) => answers[m], failing, calls);
  const stall = recorder<StallTickSteps>(STALL_MEMBERS, (m) => answers[m], failing, calls);
  projNeeds.provide('matcherTickSteps', 'team', async () => matcher);
  projNeeds.provide('stallTickSteps', 'team', async () => stall);
}

beforeEach(async () => {
  await cleanDb(db);
  calls = [];
  const matcherFiller = projNeeds.use('matcherTickSteps');
  const stallFiller = projNeeds.use('stallTickSteps');
  restore = [
    () => projNeeds.provide('matcherTickSteps', 'team', matcherFiller),
    () => projNeeds.provide('stallTickSteps', 'team', stallFiller),
  ];
});
afterEach(() => { for (const undo of restore) undo(); restore = []; vi.restoreAllMocks(); });

describe("#6887 the ticks run team's steps through proj's slots, at their places", () => {
  it('the matcher tick runs each of its four team steps once, in its own step, in order, and counts what each answers', async () => {
    fill();
    const result = await runJobPass(TASK_MATCHER_JOB, () => taskMatcherTick(db, NOW));
    expect(calls.map((c) => [c.member, c.step])).toEqual(MATCHER_PLACES);
    expect(result).toEqual({ lost: 3, lapsed: 0, expired: 2, recovered: 0, matched: 0, desiredStarts: 4 });
  });

  it('the stall tick runs each of its eight team steps once, in its own step, in order, and counts what each answers', async () => {
    fill();
    const result = await runJobPass(TASK_STALL_JOB, () => taskStallTick(db, NOW));
    expect(calls.map((c) => [c.member, c.step])).toEqual(STALL_PLACES);
    expect(result).toMatchObject({
      hostDeliveryRaised: 1, darkRaised: 2, staleSweepRaised: 3, teamDarkRaised: 4, relaunchStuckRaised: 5,
      sessionEnds: 6, hostOperationsSettled: 7, contextResetsEnded: 8,
    });
  });

  it("each team step is handed the tick's client and clock, and the stop-signal steps the pass's one anchor", async () => {
    fill();
    await taskMatcherTick(db, NOW);
    await taskStallTick(db, NOW);
    for (const call of calls) {
      expect(call.args[0], call.member).toBe(db);
      expect(call.args[1], call.member).toBe(NOW);
    }
    const anchored = calls.filter((c) => c.member === 'sweepExpiredStopSignals' || c.member === 'startDesiredWorkers');
    expect(anchored.map((c) => c.args.length)).toEqual([3, 3]);
    expect(typeof anchored[0]!.args[2]).toBe('number');
    expect(anchored[1]!.args[2], 'one anchor per pass').toBe(anchored[0]!.args[2]);
    for (const call of calls.filter((c) => !anchored.includes(c))) expect(call.args, call.member).toHaveLength(2);
  });

  it('a team step that throws is logged and counted as 0; every other step of the pass still runs', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    fill(new Set(['sweepLostHosts', 'evaluateDarkWorkers', 'sweepUnreportedHostOperations']));
    const matched = await taskMatcherTick(db, NOW);
    const stalled = await taskStallTick(db, NOW);
    expect(calls.map((c) => c.member)).toEqual([...MATCHER_MEMBERS, ...STALL_MEMBERS]);
    expect(matched).toMatchObject({ lost: 0, expired: 2, desiredStarts: 4 });
    expect(stalled).toMatchObject({ darkRaised: 0, hostOperationsSettled: 0, hostDeliveryRaised: 1, contextResetsEnded: 8 });
    const logged = errors.mock.calls.map((c) => String(c[0]));
    expect(logged).toEqual(expect.arrayContaining([
      '[task-matcher] host lapse sweep failed:', '[task-stall] dark-worker evaluation failed:',
      '[task-stall] settling unreported host operations failed:',
    ]));
  });

  it("a slot whose filler fails fails the team steps only: proj's own steps of the pass still run", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    projNeeds.provide('matcherTickSteps', 'team', async () => { throw new Error('no team (#6887)'); });
    projNeeds.provide('stallTickSteps', 'team', async () => { throw new Error('no team (#6887)'); });
    await expect(taskMatcherTick(db, NOW)).resolves.toEqual({ lost: 0, lapsed: 0, expired: 0, recovered: 0, matched: 0, desiredStarts: 0 });
    await expect(taskStallTick(db, NOW)).resolves.toMatchObject({ darkRaised: 0, contextResetsEnded: 0 });
    const logged = errors.mock.calls.map((c) => String(c[0]));
    // Only the team steps' own failure lines are counted, so a log from one of proj's own steps breaks nothing here.
    expect(logged.filter((l) => MATCHER_TEAM_FAILURE_LINES.includes(l))).toEqual(MATCHER_TEAM_FAILURE_LINES);
    expect(logged.filter((l) => STALL_TEAM_FAILURE_LINES.includes(l))).toEqual(STALL_TEAM_FAILURE_LINES);
  });
});
