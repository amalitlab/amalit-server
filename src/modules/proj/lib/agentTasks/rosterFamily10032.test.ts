/** #10032 — the roster shows an unknown family as custom, a known one as itself, and none as none (NO_FAMILY unchanged). */
import { describe, expect, it } from 'vitest';
import { agentTaskMatchingFieldResolvers } from '../../api/graphql/schema/resolvers.agentTaskMatching.js';
import { renderRosterEntry } from '../../mcp/agentTaskTools.js';
import { rosterState } from './roster.js';

const R = agentTaskMatchingFieldResolvers.TeamRosterEntry as any;

describe('#10032 roster family label', () => {
  it('a typo shows as custom, and the raw family field is untouched', () => {
    const row = { family: 'claud' };
    expect(R.familyLabel(row)).toBe('custom');
    expect(R.familyKnown(row)).toBe(false);
  });
  it('a known family shows as itself', () => {
    expect(R.familyLabel({ family: 'claude' })).toBe('claude');
    expect(R.familyKnown({ family: 'claude' })).toBe(true);
  });
  it('no family keeps NO_FAMILY for a bound worker and shows no label', () => {
    expect(R.familyLabel({ family: null })).toBeNull();
    expect(R.familyKnown({ family: null })).toBe(false);
    const f = { alarmEventIds: [], unreactedChildTaskId: null, unavailable: false, waiting: false, started: false, pending: false, free: false, bound: true };
    expect(rosterState(f)).toBe('NO_FAMILY');
  });
  it('the roster text line names a custom family as custom, with the value', () => {
    const base: any = { role: null, bound: true, liveSession: true, launchableFamilies: [], free: false, freeFamilies: [], unavailable: null, unavailableFamilies: [], startedTaskIds: [], pendingTaskIds: [], waitingOnTaskIds: [], alarmEventIds: [], unreactedChildTaskId: null };
    expect(renderRosterEntry({ ...base, family: 'claud' }, new Date())).toContain('bound as custom (claud)');
    expect(renderRosterEntry({ ...base, family: 'custom' }, new Date())).toContain('bound as custom (custom)');
    expect(renderRosterEntry({ ...base, family: 'claude' }, new Date())).toContain('bound as claude');
  });
});
