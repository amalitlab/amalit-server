/**
 * The words of the App's alarm settings (hadron-server#6888, slice 24 of the #6153 remainder epic #6864).
 *
 * `AgentTaskStallSchedule` is `proj`'s table, and its set door (`setAgentTaskStallSchedule`) and its read
 * (`agentTaskStallSchedule`) are `proj`'s, so the bounds each setting is judged against and the default each read
 * answers with are `proj`'s words. `team` decides with the same numbers (when a host registration lapses, when a
 * session end is forced, when an unreported host operation times out, when a stuck relaunch raises its alarm) and
 * imports them from here, downward; each of its files still hands them out under the same name.
 *
 * This file imports only `platform`'s list of alarm event types, so every module from `proj` up can read it.
 */
import { ALARM_EVENT_TYPES } from '../../../platform/lib/agentTasks/events.js';

/**
 * cor:agt:070:01 (#1763; Holger, team chat #10405): a registration lapses after its App's number of poll intervals
 * without a refresh: a whole number from MIN to MAX, set on the App's stall schedule, DEFAULT when unset.
 */
export const HOST_LAPSE_CHECK_INS_DEFAULT = 3;
export const HOST_LAPSE_CHECK_INS_MIN = 2;
export const HOST_LAPSE_CHECK_INS_MAX = 10;

/** cor:agt:050:10: the grace before a requested session end is forced, in minutes; DEFAULT when the App has not set one. */
export const SESSION_END_GRACE_DEFAULT_MINUTES = 10;
export const SESSION_END_GRACE_MIN_MINUTES = 1;
export const SESSION_END_GRACE_MAX_MINUTES = 1440;

/** #1881: how long a host operation may stay unreported before it is settled as timed out, in minutes. */
export const HOST_REPORT_TIMEOUT_DEFAULT_MINUTES = 60;
export const HOST_REPORT_TIMEOUT_MIN_MINUTES = 5;
export const HOST_REPORT_TIMEOUT_MAX_MINUTES = 1440;

/** The App's limit in minutes (`AgentTaskStallSchedule.relaunchAlarmMinutes`): 1 to 10080, null is the default (#5704). */
export const RELAUNCH_ALARM_DEFAULT_MINUTES = 60;
export const RELAUNCH_ALARM_MIN_MINUTES = 1;
export const RELAUNCH_ALARM_MAX_MINUTES = 10_080;

/**
 * The type of the dark-team alarm's event (#4531, cor:agt:050:34). `team` raises and ends it; `proj`'s acknowledge
 * door knows the word because it refuses to acknowledge that alarm.
 */
export const TEAM_DARK_EVENT_TYPE = 'team.dark';

/**
 * The alarm types a worker may subscribe to (#5794; cor:agt:080:01, :10), in `ALARM_EVENT_TYPES` order: every alarm
 * type but the dark-team alarm, which wakes nobody (cor:agt:050:34). `proj`'s task wakes filter a subscription by it;
 * `team`'s ticker reasons are built on it (hadron-server#6891). Frozen (hadron-server#7539): it is one array shared by
 * both modules, so `readonly` alone would leave a cast or a `push` in either one able to change the other's list.
 */
export const SUBSCRIBABLE_ALARM_TYPES: readonly string[] = Object.freeze(ALARM_EVENT_TYPES.filter((t) => t !== TEAM_DARK_EVENT_TYPE));
