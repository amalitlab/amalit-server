/**
 * hadron-server#6887 (slice 23 of #6864): the test setup and the composition fill `proj`'s slots `matcherTickSteps`
 * and `stallTickSteps` under `team`'s name, each with `team`'s own functions as they are (`test/registerHooks.ts`,
 * `../hooks.ts`). hadron-server#6889 (slice 25) added the third slot, `stoppedAndHeld`, and hadron-server#6888 (slice
 * 24) the fourth, `alarmDoors`, and hadron-server#6891 (slice 27) the fifth, `registerAnswers`, all held here the same way. The file was `projNeedsSetup6887.test.ts` until
 * hadron-server#7386: it holds five slots of #6153 now.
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
    stoppedAndHeld: await loadTeamStoppedAndHeld(),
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

function expectSameMembers(record: object, teamOwn: Record<string, unknown>) {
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
  });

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
});
