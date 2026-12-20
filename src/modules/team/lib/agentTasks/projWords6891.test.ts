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

describe("#6891 proj's own words and helpers", () => {
  it('the alarm types a worker may subscribe to: every alarm type but the dark-team alarm', () => {
    expect(words.SUBSCRIBABLE_ALARM_TYPES).toEqual(ALARM_EVENT_TYPES.filter((t) => t !== 'team.dark'));
    expect(words.SUBSCRIBABLE_ALARM_TYPES).not.toContain(words.TEAM_DARK_EVENT_TYPE);
    expect(words.SUBSCRIBABLE_ALARM_TYPES.length).toBe(ALARM_EVENT_TYPES.length - 1);
    expect(alarmReasons.SUBSCRIBABLE_ALARM_TYPES).toBe(words.SUBSCRIBABLE_ALARM_TYPES);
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
