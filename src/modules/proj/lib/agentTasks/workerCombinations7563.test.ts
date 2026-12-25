/**
 * hadron-server#7563 (follow-up of #6891, slice 27): the role of a worker combination compares case-insensitively.
 * `combinationKey` lowercases the role (`combinationsOf` does the same for a match outcome), so a worker row's role and
 * a match outcome's land on one key whatever the case. The code moved to `workerCombinations.ts` unchanged and nothing
 * pinned the `toLowerCase()`: removing it left 180 tests green.
 */
import { describe, expect, it } from 'vitest';
import { combinationKey, groupWorkerCombinations } from './workerCombinations.js';

const worker = (id: string, role: string | null) => ({
  id,
  role,
  bindingModel: null,
  families: ['claude'],
  availability: { ownInEffect: false, familyAvailable: new Map([['claude', true]]) },
}) as never;

describe('#7563 the role of a combination compares case-insensitively', () => {
  it('two roles that differ only in case have one key', () => {
    const upper = combinationKey({ family: 'claude', tier: 'high', role: 'Server-Engineer' });
    expect(upper).toBe(combinationKey({ family: 'claude', tier: 'high', role: 'server-engineer' }));
    expect(upper).toBe(JSON.stringify(['claude', 'high', 'server-engineer']));
  });

  it('family and tier stay case-sensitive, and an open dimension is the empty string', () => {
    expect(combinationKey({ family: 'Claude', tier: 'high', role: 'x' })).not.toBe(combinationKey({ family: 'claude', tier: 'high', role: 'x' }));
    expect(combinationKey({ family: null, tier: null, role: null })).toBe(JSON.stringify(['', '', '']));
  });

  it('workers whose roles differ only in case fall into one combination', () => {
    const groups = groupWorkerCombinations([worker('w1', 'Dev'), worker('w2', 'dev')]);
    expect(groups.size).toBe(1);
    expect([...groups.values()][0]!.workers).toEqual(['w1', 'w2']);
  });
});
