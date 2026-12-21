/**
 * hadron-server#6887 (slice 23 of #6864): the test setup and the composition fill `proj`'s slots `matcherTickSteps`
 * and `stallTickSteps` under `team`'s name, each with `team`'s own functions as they are (`test/registerHooks.ts`,
 * `../hooks.ts`). The same holds for the three slots added after: `stoppedAndHeld` (hadron-server#6889, slice 25),
 * `alarmDoors` (hadron-server#6888, slice 24) and `registerAnswers` (hadron-server#6891, slice 27). The file was
 * `projNeedsSetup6887.test.ts` until hadron-server#7386: it holds five slots of #6153 now.
 *
 * The first test loads nothing of the composition's hooks, so what it reads is what the setup provided. The second
 * loads the composition's hooks file in a fresh module graph and reads what it provided. The third holds that the
 * composition builds the three records of #7386 on the call, not at load (amalit-server#7698).
 *
 * The first test loads nothing of the composition's hooks, so what it reads is what the setup provided. The second
 * loads the composition's hooks file in a fresh module graph and reads what it provided.
 */
import { describe, expect, it, vi } from 'vitest';
import { projNeeds } from '../../modules/proj/needs.js';
import { loadTeamStoppedAndHeld } from './teamStoppedAndHeld.js';

/** `team`'s own tick-step functions, as `team` defines them: what the slots must hold, not what a test substitutes. */
async function teamFunctions() {
  const hosts = await import('../../modules/team/lib/agentTasks/hosts.js');
  const stopSweep = await import('../../modules/team/lib/stopSignals/sweep.js');
  const capSweep = await import('../../modules/team/lib/contextReset/capSweep.js');
  const desired = await import('../../modules/team/lib/desiredState/desiredStart.js');
  const hostDelivery = await import('../../modules/team/lib/agentTasks/hostDelivery.js');
  const darkWorker = await import('../../modules/team/lib/agentTasks/darkWorker.js');
  const sweepRuns = await import('../../modules/team/lib/agentTasks/sweepRuns.js');
  const teamDark = await import('../../modules/team/lib/agentTasks/teamDark.js');
  const relaunch = await import('../../modules/team/lib/agentTasks/relaunchStuck.js');
  const sessionEnd = await import('../../modules/team/lib/hostOperations/sessionEnd.js');
  const settle = await import('../../modules/team/lib/hostOperations/settle.js');
  const contextReset = await import('../../modules/team/lib/contextReset/contextReset.js');
  const answerCore = await import('../../modules/team/lib/actionRegister/answerCore.js');
  return {
    registerAnswers: { openRegisterAnswers: answerCore.openRegisterAnswers },
    alarmDoors: {
      lockAppHostLapse: hosts.lockAppHostLapse, cancelLiveReset: contextReset.cancelLiveReset,
      holdForStopLease: contextReset.holdForStopLease, teamHealthView: teamDark.teamHealthView,
    },
    // The one spelling the setup fills the slot from (`./teamStoppedAndHeld.ts`); the composition's own is compared to it.
    // `exemptPending` is `team`'s own set, not the loader's copy: the record must hold equal members, never this object.
    stoppedAndHeld: { ...(await loadTeamStoppedAndHeld()), exemptPending: darkWorker.EXEMPT_PENDING },
    matcher: {
      sweepLostHosts: hosts.sweepLostHosts, sweepExpiredStopSignals: stopSweep.sweepExpiredStopSignals,
      contextCapTick: capSweep.contextCapTick, startDesiredWorkers: desired.startDesiredWorkers,
    },
    stall: {
      evaluateHostDelivery: hostDelivery.evaluateHostDelivery, evaluateDarkWorkers: darkWorker.evaluateDarkWorkers,
      evaluateStaleSweeps: sweepRuns.evaluateStaleSweeps, evaluateTeamDark: teamDark.evaluateTeamDark,
      evaluateRelaunchStuck: relaunch.evaluateRelaunchStuck, sweepSessionEndRequests: sessionEnd.sweepSessionEndRequests,
      sweepUnreportedHostOperations: settle.sweepUnreportedHostOperations, sweepContextResets: contextReset.sweepContextResets,
    },
  };
}

function expectSameMembers(record: object, teamOwn: object) {
  expect(Object.isFrozen(record)).toBe(true);
  expect(Object.keys(record).sort()).toEqual(Object.keys(teamOwn).sort());
  for (const [member, own] of Object.entries(teamOwn)) {
    const held = (record as Record<string, unknown>)[member];
    // A set is handed over as a copy of `team`'s (`exemptPending`): the same members, never the same object.
    if (own instanceof Set) { expect(held, member).toEqual(own); expect(held, member).not.toBe(own); } else expect(held, member).toBe(own);
  }
}

describe("proj's slots are filled by team, with team's own functions", () => {
  it('in the test setup', async () => {
    expect(projNeeds.providers()).toEqual({
      matcherTickSteps: ['team'], stallTickSteps: ['team'], stoppedAndHeld: ['team'], alarmDoors: ['team'], registerAnswers: ['team'],
      // hadron-server#6890: the task doors' slots; their members are held in `projTaskWriteSlots6890.test.ts`.
      assigneeStops: ['team'], wakeBudget: ['team'], assignmentLaunch: ['team'], sessionEnds: ['team'], contextResets: ['team'],
      hostKeyDoors: ['team'], eventPayloads: ['team'],
    });
    expect(projNeeds.unfilled()).toEqual([]);
    const teamFns = await teamFunctions();
    expectSameMembers(await projNeeds.use('matcherTickSteps')(), teamFns.matcher);
    expectSameMembers(await projNeeds.use('stallTickSteps')(), teamFns.stall);
    expectSameMembers(await projNeeds.use('stoppedAndHeld')(), teamFns.stoppedAndHeld);
    expectSameMembers(await projNeeds.use('alarmDoors')(), teamFns.alarmDoors);
    expectSameMembers(await projNeeds.use('registerAnswers')(), teamFns.registerAnswers);
  }, 30_000);

  it('in the composition', async () => {
    vi.resetModules();
    try {
      await import('../hooks.js');
      const { projNeeds: composed } = await import('../../modules/proj/needs.js');
      expect(composed.providers()).toEqual({
        matcherTickSteps: ['team'], stallTickSteps: ['team'], stoppedAndHeld: ['team'], alarmDoors: ['team'], registerAnswers: ['team'],
        // hadron-server#6890: the task doors' slots; their members are held in `projTaskWriteSlots6890.test.ts`.
        assigneeStops: ['team'], wakeBudget: ['team'], assignmentLaunch: ['team'], sessionEnds: ['team'], contextResets: ['team'],
        hostKeyDoors: ['team'], eventPayloads: ['team'],
      });
      const teamFns = await teamFunctions();
      expectSameMembers(await composed.use('matcherTickSteps')(), teamFns.matcher);
      expectSameMembers(await composed.use('stallTickSteps')(), teamFns.stall);
      expectSameMembers(await composed.use('stoppedAndHeld')(), teamFns.stoppedAndHeld);
      expectSameMembers(await composed.use('alarmDoors')(), teamFns.alarmDoors);
      expectSameMembers(await composed.use('registerAnswers')(), teamFns.registerAnswers);
    } finally {
      vi.resetModules();
    }
  });

  it('builds the matcher, stall and stopped-and-held records on the call, not at load', async () => {
    vi.resetModules();
    try {
      await import('../hooks.js');
      const { projNeeds: composed } = await import('../../modules/proj/needs.js');
      // Replace one export of `team` after the hooks file loaded: a record built at load kept the original.
      const sweep = await import('../../modules/team/lib/agentTasks/hosts.js');
      const stop = await import('../../modules/team/lib/stopSignals/state.js');
      const dark = await import('../../modules/team/lib/agentTasks/darkWorker.js');
      const replaced = [
        vi.spyOn(sweep, 'sweepLostHosts').mockResolvedValue(undefined as never),
        vi.spyOn(dark, 'evaluateDarkWorkers').mockResolvedValue(undefined as never),
        vi.spyOn(stop, 'lockStopFence').mockResolvedValue(undefined as never),
      ];
      expect((await composed.use('matcherTickSteps')()).sweepLostHosts).toBe(sweep.sweepLostHosts);
      expect((await composed.use('stallTickSteps')()).evaluateDarkWorkers).toBe(dark.evaluateDarkWorkers);
      expect((await composed.use('stoppedAndHeld')()).lockStopFence).toBe(stop.lockStopFence);
      for (const spy of replaced) expect(spy).toBeDefined();
    } finally {
      vi.restoreAllMocks();
      vi.resetModules();
    }
  });
});
