/**
 * #9531: `TeamHostChanges` names its keys, so a misspelt setting is a compile error. `tsc --noEmit` is the proof: the
 * `@ts-expect-error` line below fails the typecheck if the misspelling ever compiles (an unused directive is an error).
 */
import { describe, expect, it } from 'vitest';
import { TEAM_HOST_SETTING_KEYS, type TeamHostChanges } from './events.js';

describe('#9531 TeamHostChanges keys', () => {
  it('accepts the four setting names and an empty map', () => {
    const ok: TeamHostChanges = { pollIntervalSeconds: { old: null, new: 30 }, resetContextEnabled: { old: false, new: true } };
    const none: TeamHostChanges = {};
    expect(Object.keys(ok)).toEqual(['pollIntervalSeconds', 'resetContextEnabled']);
    expect(none).toEqual({});
    expect([...TEAM_HOST_SETTING_KEYS].sort()).toEqual(['deliveryEnabled', 'pollIntervalSeconds', 'resetContextEnabled', 'resetWorktreeOnStart']);
  });

  it('a misspelt setting name does not compile', () => {
    // @ts-expect-error resetWorktreeOnStart misspelt
    const typo: TeamHostChanges = { resetWorktreeOnStar: { old: null, new: true } };
    expect(typo).toBeDefined();
  });
});
