/** #589 — the path-pattern dialect of hrn:node:hadronmemory.com:specs:cor:api:020:01. */
import { describe, expect, it } from 'vitest';
import { compileGlob, GlobBudgetError, matchGlob, splitPath } from './pathGlob.js';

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
