/**
 * The digests of the keep-organizations plan file, as pure functions. Apart from `keep-organizations.test.ts` (#8163 item 5), whose
 * `beforeEach` rebuilds the database for every test: these need none.
 */
import { describe, expect, it } from 'vitest';
import { movedDigest } from './keep-organizations/engine.js';
import type { Moved } from './keep-organizations/rename.js';

describe('keep-organizations: the digest of the plan\'s moved list', () => {
  it('the hash of moved changes with an entry, its order and its kind (#8135 item 2)', () => {
    const a: Moved = { kind: 'agent', old: 'gone.test:a', new: 'client.test:a' };
    const m: Moved = { kind: 'memory', old: 'gone.test:m', new: 'client.test:m' };
    const hashes = [[], [a], [a, m], [m, a], [{ ...a, kind: 'memory' as const }], [{ ...a, new: 'client.test:b' }]].map(
      (list) => movedDigest(list),
    );
    expect(new Set(hashes).size).toBe(hashes.length);
    // Key order in the file does not matter: the hash reads the three fields by name.
    expect(movedDigest([{ new: a.new, old: a.old, kind: a.kind }])).toBe(movedDigest([a]));
  });
});
