/**
 * hadron-server#6891 (slice 27 of #6864): three small things `proj` used from `team` are `proj`'s own now, and `team`
 * reads them from there, downward. Each of `team`'s files still hands out the same value or function under its name.
 */
import { describe, expect, it } from 'vitest';
import { ALARM_EVENT_TYPES } from '../../../platform/lib/agentTasks/events.js';
import * as words from '../../../proj/lib/agentTasks/alarmWords.js';
import * as combinations from '../../../proj/lib/agentTasks/workerCombinations.js';
import * as projRole from '../../../proj/lib/agentTasks/workerRole.js';
import * as utilization from './utilization.js';
import * as alarmReasons from '../tickers/alarmReasons.js';
import { openRegisterAnswers } from '../actionRegister/answerCore.js';

describe("#6891 proj's own words and helpers", () => {
  it('the alarm types a worker may subscribe to: every alarm type but the dark-team alarm', () => {
    expect(words.SUBSCRIBABLE_ALARM_TYPES).toEqual(ALARM_EVENT_TYPES.filter((t) => t !== 'team.dark'));
    expect(words.SUBSCRIBABLE_ALARM_TYPES).not.toContain(words.TEAM_DARK_EVENT_TYPE);
    expect(words.SUBSCRIBABLE_ALARM_TYPES.length).toBe(ALARM_EVENT_TYPES.length - 1);
    expect(alarmReasons.SUBSCRIBABLE_ALARM_TYPES).toBe(words.SUBSCRIBABLE_ALARM_TYPES);
    // hadron-server#7539: one array shared by proj and team, frozen, so neither can change the other's list.
    expect(Object.isFrozen(words.SUBSCRIBABLE_ALARM_TYPES)).toBe(true);
    expect(alarmReasons.ALARM_REASONS).toEqual(words.SUBSCRIBABLE_ALARM_TYPES.map((t) => `alarm:${t}`));
  });

  it("the worker combinations: team's utilization hands out proj's functions", () => {
    expect(utilization.combinationKey).toBe(combinations.combinationKey);
    expect(utilization.groupWorkerCombinations).toBe(combinations.groupWorkerCombinations);
    expect(combinations.combinationKey({ family: 'claude', tier: 'mid', role: 'reviewer' }))
      .toBe(combinations.combinationKey({ family: 'claude', tier: 'mid', role: 'reviewer' }));
    expect(combinations.combinationKey({ family: 'claude', tier: 'mid', role: 'reviewer' }))
      .not.toBe(combinations.combinationKey({ family: 'claude', tier: 'mid', role: null }));
    expect(combinations.groupWorkerCombinations([])).toEqual(new Map());
  });

  it("the role check is proj's file", () => {
    expect(typeof projRole.workerHasRole).toBe('function');
  });
});

/** The first model the Team Agent's lookup reads: the App rows its installations start from (`platform/lib/appInstallations.ts`). */
const FIRST_TEAM_READ = 'app';

describe("#6891 team's opener of the register answers", () => {
  /** A client whose every read throws: the hint must answer without one. */
  const noReads = new Proxy({}, { get: (_t, name) => { throw new Error(`unexpected read: ${String(name)}`); } }) as never;

  it('a team memory the caller already knows is answered as it was handed in, with no read', async () => {
    const deadline = Date.now() + 60_000;
    expect(await openRegisterAnswers(noReads, { db: noReads } as never, 'app', deadline, 'memory-1').teamMemory()).toBe('memory-1');
    // null is an answer too: the App is known to have no team memory.
    expect(await openRegisterAnswers(noReads, { db: noReads } as never, 'app', deadline, null).teamMemory()).toBeNull();
  });

  it('with no hint the lookup reads: the App, for its installed Agents, on the context it was handed', async () => {
    // hadron-server#7539: the read that was attempted, not just "it threw". The Team Agent is located through the App's
    // installations (platform's locateTeamAgent), read on the handed context's client, never on the transaction argument.
    const reads: string[] = [];
    const recording = new Proxy({}, { get: (_t, name) => { reads.push(String(name)); throw new Error(`unexpected read: ${String(name)}`); } }) as never;
    await expect(openRegisterAnswers(noReads, { db: recording } as never, 'app', Date.now() + 60_000).teamMemory())
      .rejects.toThrow(`unexpected read: ${FIRST_TEAM_READ}`);
    expect(reads).toEqual([FIRST_TEAM_READ]);
  });
});
