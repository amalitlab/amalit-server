/**
 * hadron-server#6888 (slice 24 of #6864): the bounds of the App's alarm settings and the type word of the dark-team
 * alarm are `proj`'s words (`src/modules/proj/lib/agentTasks/alarmWords.ts`), and `team` reads them from there. The
 * values did not move with them, and each of `team`'s files still hands out the same value under the same name.
 */
import { describe, expect, it } from 'vitest';
import * as words from '../../../proj/lib/agentTasks/alarmWords.js';
import * as roleLists from '../../../proj/lib/agentTasks/appRoleLists.js';
import * as hosts from './hosts.js';
import * as relaunch from './relaunchStuck.js';
import * as teamDark from './teamDark.js';
import * as sessionEnd from '../hostOperations/sessionEnd.js';
import * as settle from '../hostOperations/settle.js';

describe('#6888 the alarm settings\' bounds are proj\'s words', () => {
  it('each bound has the value it had', () => {
    // hadron-server#6891 added the list of subscribable alarm types to the file; `projWords6891.test.ts` holds it.
    const { SUBSCRIBABLE_ALARM_TYPES: _subscribable, ...bounds } = words;
    expect(bounds).toEqual({
      HOST_LAPSE_CHECK_INS_DEFAULT: 3, HOST_LAPSE_CHECK_INS_MIN: 2, HOST_LAPSE_CHECK_INS_MAX: 10,
      SESSION_END_GRACE_DEFAULT_MINUTES: 10, SESSION_END_GRACE_MIN_MINUTES: 1, SESSION_END_GRACE_MAX_MINUTES: 1440,
      HOST_REPORT_TIMEOUT_DEFAULT_MINUTES: 60, HOST_REPORT_TIMEOUT_MIN_MINUTES: 5, HOST_REPORT_TIMEOUT_MAX_MINUTES: 1440,
      RELAUNCH_ALARM_DEFAULT_MINUTES: 60, RELAUNCH_ALARM_MIN_MINUTES: 1, RELAUNCH_ALARM_MAX_MINUTES: 10_080,
      TEAM_DARK_EVENT_TYPE: 'team.dark',
    });
  });

  it.each([
    ['hosts.ts', hosts as Record<string, unknown>, 'HOST_LAPSE_CHECK_INS'],
    ['sessionEnd.ts', sessionEnd as Record<string, unknown>, 'SESSION_END_GRACE'],
    ['settle.ts', settle as Record<string, unknown>, 'HOST_REPORT_TIMEOUT'],
    ['relaunchStuck.ts', relaunch as Record<string, unknown>, 'RELAUNCH_ALARM'],
    ['teamDark.ts', teamDark as Record<string, unknown>, 'TEAM_DARK_EVENT_TYPE'],
  ])("team's %s hands out proj's value under the same name", (_file, teamFile, prefix) => {
    const names = Object.keys(words).filter((name) => name.startsWith(prefix));
    expect(names.length).toBe(prefix === 'TEAM_DARK_EVENT_TYPE' ? 1 : 3);
    for (const name of names) expect(teamFile[name], name).toBe((words as Record<string, unknown>)[name]);
  });

  it("the role-list words are proj's too: three purposes, each with its column and its field", () => {
    expect(roleLists.APP_ROLE_PURPOSES).toEqual({
      DEFECT_LINK: { column: 'defectLinkRoles', field: 'defectLink' },
      REGISTER_PICK: { column: 'registerPickRoles', field: 'registerPick' },
      REVIEW_WITHDRAW: { column: 'reviewWithdrawRoles', field: 'reviewWithdraw' },
    });
    expect(roleLists.isAppRolePurpose('DEFECT_LINK')).toBe(true);
    expect(roleLists.isAppRolePurpose('toString')).toBe(false);
    expect(roleLists.normalizeRoleList([' Lead ', 'qa', 'lead'])).toEqual(['lead', 'qa']);
  });
});
