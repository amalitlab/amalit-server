/** #6321: the list's glob dialect. The fixture is the contract shared with the CLI hook, which does the matching. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pathPatternProblem } from './listPatterns.js';

const fixture = JSON.parse(readFileSync(new URL('./listPatterns.fixture.json', import.meta.url), 'utf8')) as {
  matches: Array<{ pattern: string; path: string; match: boolean }>; refused: string[];
};

/** The reference matcher of the dialect. Test code only: the server stores patterns and never matches one. */
function matches(pattern: string, path: string): boolean {
  if (pattern.startsWith('/') && !path.startsWith('/')) return false;
  const segment = (p: string, s: string) => new RegExp(`^${[...p].map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[.+^$()|]/g, '\\$&'))).join('')}$`, 'u').test(s);
  const walk = (p: string[], s: string[]): boolean => {
    if (p.length === 0) return s.length === 0;
    if (p[0] === '**') return walk(p.slice(1), s) || (s.length > 0 && walk(p, s.slice(1)));
    return s.length > 0 && segment(p[0], s[0]) && walk(p.slice(1), s.slice(1));
  };
  return walk(pattern.split('/'), path.split('/'));
}

describe('the glob dialect', () => {
  it.each(fixture.matches)('$pattern on $path is $match', ({ pattern, path, match }) => {
    expect(pathPatternProblem(pattern)).toBeNull();
    expect(matches(pattern, path)).toBe(match);
  });
  it.each(fixture.refused.map((pattern) => ({ pattern })))('refuses $pattern', ({ pattern }) => {
    expect(pathPatternProblem(pattern)).toEqual(expect.any(String));
  });
});
