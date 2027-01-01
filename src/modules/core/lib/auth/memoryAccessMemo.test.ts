/**
 * #7039 (ruling 7782280237, P3; Jamir BLIND P3, Riana SECURITY P3 1 and 2): the access-map memo is never shared across
 * scopes (tool calls), callers or database clients, nothing is memoized outside a scope, and a forget inside a scope
 * (the App pin) makes the next read build afresh.
 */
import { describe, expect, it } from 'vitest';
import { forgetMemoizedMemoryAccess, memoizedMemoryAccess, withMemoryAccessMemo } from './memoryAccessMemo.js';

const counting = () => {
  let builds = 0;
  return { build: async () => new Map([[`m${++builds}`, 'READ_ONLY']]), count: () => builds };
};

describe('memoryAccessMemo', () => {
  it('one build per caller and client within a scope; another caller, another client or another scope builds again', async () => {
    const { build, count } = counting();
    const db = {}, otherDb = {}, caller = {}, otherCaller = {};
    await withMemoryAccessMemo(async () => {
      const first = await memoizedMemoryAccess(db, caller, build);
      expect(await memoizedMemoryAccess(db, caller, build)).toBe(first);
      expect(count()).toBe(1);
      expect(await memoizedMemoryAccess(db, otherCaller, build)).not.toBe(first);
      expect(await memoizedMemoryAccess(otherDb, caller, build)).not.toBe(first);
      expect(count()).toBe(3);
    });
    await withMemoryAccessMemo(() => memoizedMemoryAccess(db, caller, build));
    expect(count()).toBe(4);
  });

  it('outside a scope every read builds; a forget inside a scope makes the next read build', async () => {
    const { build, count } = counting();
    const db = {}, caller = {};
    await memoizedMemoryAccess(db, caller, build);
    await memoizedMemoryAccess(db, caller, build);
    expect(count()).toBe(2);
    forgetMemoizedMemoryAccess(); // no scope: nothing to forget, no throw
    await withMemoryAccessMemo(async () => {
      const before = await memoizedMemoryAccess(db, caller, build);
      forgetMemoizedMemoryAccess();
      const after = await memoizedMemoryAccess(db, caller, build);
      expect(after).not.toBe(before);
      expect(await memoizedMemoryAccess(db, caller, build)).toBe(after);
    });
    expect(count()).toBe(4);
  });

  it('a failed build is not kept', async () => {
    let calls = 0;
    const db = {}, caller = {};
    await withMemoryAccessMemo(async () => {
      await expect(memoizedMemoryAccess(db, caller, async () => { calls++; throw new Error('db down'); })).rejects.toThrow('db down');
      expect((await memoizedMemoryAccess(db, caller, async () => { calls++; return new Map(); })).size).toBe(0);
    });
    expect(calls).toBe(2);
  });
});
