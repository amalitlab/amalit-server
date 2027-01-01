/**
 * #9508 item 2 (from #9397's seats): `hasGitMirrorBinding` is the one column list the transfer blocker and #6909's refusals
 * read. One row per column set alone, and none set, so dropping any column from the list turns exactly its row red.
 */
import { describe, expect, it } from 'vitest';
import { hasGitMirrorBinding } from './memoryGitFields.js';

const NONE = { source: null, sourceTokenEncrypted: null, sourceTokenExpiresAt: null, readBranch: null, writeBranch: null };

describe('#9508: hasGitMirrorBinding judges every column of a mirror binding', () => {
  it.each([
    ['source', { source: 'https://example.test/repo.git' }],
    ['sourceTokenEncrypted', { sourceTokenEncrypted: 'enc:token' }],
    ['sourceTokenExpiresAt', { sourceTokenExpiresAt: new Date('2030-01-01T00:00:00Z') }],
    ['readBranch', { readBranch: 'main' }],
    ['writeBranch', { writeBranch: 'amalit' }],
  ])('%s alone is a binding', (_column, set) => {
    expect(hasGitMirrorBinding({ ...NONE, ...set })).toBe(true);
  });

  it('no column set is no binding', () => {
    expect(hasGitMirrorBinding(NONE)).toBe(false);
  });
});
