/** #589 — the path-pattern dialect of hrn:node:hadronmemory.com:specs:cor:api:020:01. */
import { describe, expect, it, vi } from 'vitest';
import { compileGlob, GlobBudgetError, matchGlob, matchingPatterns, splitPath } from './pathGlob.js';

const matches = (pattern: string, path: string) => matchGlob(compileGlob(pattern), splitPath(path), { steps: 1e6 });

describe('the dialect', () => {
  it.each([
    ['*.dart', 'a.dart', true],
    ['*.dart', 'lib/a.dart', false],
    ['lib/*', 'lib/a', true],
    ['lib/*', 'lib/a/b', false],
    ['**/*.dart', 'a.dart', true],
    ['**/*.dart', 'lib/x/a.dart', true],
    ['lib/**', 'lib', true],
    ['lib/**', 'lib/a/b', true],
    ['lib/**', 'libx/a', false],
    ['a/**/b', 'a/b', true],
    ['a/**/b', 'a/x/y/b', true],
    ['a/**/b', 'a/x/y/c', false],
    ['a/**/x/**/b', 'a/1/x/2/3/b', true],
    ['**', 'anything/at/all', true],
    ['a**b', 'axxb', true],
    ['a**b', 'ax/xb', false],
    ['a?c', 'abc', true],
    ['a?c', 'ac', false],
    ['a?c', 'a/c', false],
    ['a?c', 'a\u{1F600}c', true],
    ['A.dart', 'a.dart', false],
    ['a.dart', 'axdart', false],
    ['{a,b}', 'a', false],
    ['{a,b}', '{a,b}', true],
    ['[ab]', 'a', false],
    ['!a', '!a', true],
    ['.*', '.env', true],
    ['*', '.env', true],
    ['lib', 'lib/a', false],
  ])('%s vs %s → %s', (pattern, path, expected) => {
    expect(matches(pattern, path)).toBe(expected);
  });

  it('stops a pathological pattern at its step budget', () => {
    const pattern = compileGlob(`${'*a'.repeat(400)}b`);
    expect(() => matchGlob(pattern, splitPath('a'.repeat(1024)), { steps: 1000 })).toThrow(GlobBudgetError);
  });
});

describe('the budget bounds the work, not only the backtracking', () => {
  it('keeps one star of a run and one globstar of a run', () => {
    expect(compileGlob(`a${'*'.repeat(1022)}b`)).toEqual(compileGlob('a*b'));
    expect(compileGlob('**/**/**/x')).toEqual(compileGlob('**/x'));
    expect(matches('a***/**/**/b', 'ax/y/b')).toBe(true);
  });

  it('charges a pattern for its length when it is compiled', () => {
    const budget = { steps: 1000 };
    compileGlob('*'.repeat(600), budget);
    expect(budget.steps).toBe(400 - 8); // the length, and 8 for the one segment
    expect(() => compileGlob('*'.repeat(600), budget)).toThrow(GlobBudgetError);
  });

  it('charges a pattern its length plus 8 steps for each / separated segment', () => {
    for (const [pattern, segments] of [['abc', 1], ['a/b', 2], ['**/*.dart', 2], ['a/b/c/d', 4], ['a//b', 3]] as const) {
      const budget = { steps: 10_000 };
      compileGlob(pattern, budget);
      expect(10_000 - budget.steps, pattern).toBe(pattern.length + 8 * segments);
    }
  });

  it('hands the event loop back with setImmediate when no pause is given', async () => {
    const spy = vi.spyOn(globalThis, 'setImmediate');
    try {
      const patterns = Array.from({ length: 20 }, () => 'x'.repeat(200));
      await matchingPatterns(patterns, [splitPath('y')], { steps: 100_000, pauseBelow: 99_000 }, 1_000);
      // 20 patterns of 200 steps against a 1,000-step slice: about four pauses. No `pause` argument is passed, so each
      // one is the default pause, which is what calls setImmediate here.
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('pauses between the patterns of one node, not only between nodes', async () => {
    let pauses = 0;
    const budget = { steps: 10_000, pauseBelow: 9_000 };
    const patterns = Array.from({ length: 20 }, () => `${'x'.repeat(200)}`);
    const found = await matchingPatterns(patterns, [splitPath('y')], budget, 1_000, async () => void pauses++);
    expect(found).toEqual([]);
    expect(pauses).toBeGreaterThan(1);
  });

  it('returns the patterns that match any path, in stored order', async () => {
    const found = await matchingPatterns(['*.md', 'nope', 'a/**'], [splitPath('r.md'), splitPath('a/b')], { steps: 1e6 }, 1e6);
    expect(found).toEqual(['*.md', 'a/**']);
  });
});
