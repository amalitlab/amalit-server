/**
 * #9517: when the statement counts of two runs differ, the failure prints BOTH statement lists (normalised text, in order) with the
 * statements only one run ran marked, so one more occurrence of the flaky count names the statement. When the lists agree it prints
 * nothing (the dump stays off).
 */
import { describe, expect, it } from 'vitest';
import { normaliseStatement, statementDiff } from './statementDiff9517.js';

describe('#9517 statementDiff', () => {
  it('normalises whitespace and nothing else', () => {
    expect(normaliseStatement('SELECT  "a"\n  FROM   "t"\tWHERE x = $1 ')).toBe('SELECT "a" FROM "t" WHERE x = $1');
  });

  it('equal lists print nothing', () => {
    expect(statementDiff('lists', ['SELECT 1', 'SELECT 2'], 'pages', ['SELECT  1', 'SELECT\n2'])).toBe('');
  });

  it('a list one statement short prints both lists in order, and marks the statement the other did not run', () => {
    const out = statementDiff('lists', ['SELECT a', 'SELECT b', 'SELECT c'], 'pages (limit: 200)', ['SELECT a', 'SELECT c']);
    expect(out).toContain('lists (3 statements)');
    expect(out).toContain('pages (limit: 200) (2 statements)');
    const lines = out.split('\n');
    const idx = (s: string) => lines.findIndex((l) => l.includes(s));
    expect(idx('SELECT a')).toBeLessThan(idx('SELECT b'));
    expect(idx('SELECT b')).toBeLessThan(idx('SELECT c'));
    expect(lines.filter((l) => l.startsWith('only in lists: ')).map((l) => l.slice("only in lists: ".length))).toEqual(['SELECT b']);
    expect(lines.filter((l) => l.startsWith('only in pages (limit: 200): '))).toEqual([]);
  });

  it('a repeated statement is counted, not collapsed: three of one against two marks one', () => {
    const out = statementDiff('x', ['S', 'S', 'S'], 'y', ['S', 'S']);
    expect(out.split('\n').filter((l) => l.startsWith('only in x: '))).toEqual(['only in x: S']);
  });

  it('same count but different statements still marks both sides', () => {
    const out = statementDiff('x', ['A', 'B'], 'y', ['A', 'C']);
    expect(out).toContain('only in x: B');
    expect(out).toContain('only in y: C');
  });
});
