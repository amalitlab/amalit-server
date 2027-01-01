/**
 * #9900 (cor:spc:030:02 (b)): the type-7 clause of `fenceStandsOutsideItem` asks `SOLID_BREAK_LINE` alone, because every line
 * `SPACED_BREAK_LINE` matches is a `SOLID_BREAK_LINE` line. This pins that over every short string, and pins the pass and its reference
 * copy to the same two regexes, so a change to one copy alone turns this red.
 */
import { describe, expect, it } from 'vitest';
import { breakLinesForTests as pass } from './unterminatedHtml.js';
import { breakLinesForTests as reference } from '../../test/bodyEndReference.js';

/** Every string of up to `max` characters over `alphabet`, each passed to `visit`. */
function everyString(alphabet: readonly string[], max: number, visit: (s: string) => void): number {
  let count = 0;
  const go = (s: string, left: number): void => {
    visit(s);
    count += 1;
    if (left === 0) return;
    for (const c of alphabet) go(s + c, left - 1);
  };
  go('', max);
  return count;
}

describe('#9900 SPACED_BREAK_LINE is a subset of SOLID_BREAK_LINE', () => {
  const { SOLID_BREAK_LINE: solid, SPACED_BREAK_LINE: spaced } = pass;

  it.each([
    ['the marks, underscore, plus, blank, tab, CR and a letter, up to seven characters', ['-', '*', '_', '+', ' ', '\t', '\r', 'a'], 7],
    // An indent of up to three blanks, and one past it, around a spaced break of up to five marks: longer than seven characters.
    ['the two marks, blank and tab, up to ten characters', ['-', '*', ' ', '\t'], 10],
  ] as const)('over %s', (_name, alphabet, max) => {
    let spacedLines = 0;
    const notSolid: string[] = [];
    const checked = everyString(alphabet, max, (s) => {
      if (!spaced.test(s)) return;
      spacedLines += 1;
      if (!solid.test(s) && notSolid.length < 5) notSolid.push(JSON.stringify(s));
    });
    expect(notSolid).toEqual([]);
    // Not vacuous: the enumeration holds a good number of spaced lines, and the regex is not empty.
    expect(checked).toBeGreaterThan(1_000_000);
    expect(spacedLines).toBeGreaterThan(1_000);
  }, 120_000);

  it('the two regexes do differ: SOLID matches what SPACED does not (`---`, `___`)', () => {
    for (const line of ['---', '***', '___', '_ _ _']) {
      expect(solid.test(line), line).toBe(true);
      expect(spaced.test(line), line).toBe(false);
    }
    for (const line of ['- - -', '* * *', '- - - -', '-\t-\t-', '   - - -']) {
      expect(spaced.test(line), line).toBe(true);
      expect(solid.test(line), line).toBe(true);
    }
  });

  it('the pass and the reference copy hold the same two regexes', () => {
    expect(reference.SOLID_BREAK_LINE.source).toBe(pass.SOLID_BREAK_LINE.source);
    expect(reference.SOLID_BREAK_LINE.flags).toBe(pass.SOLID_BREAK_LINE.flags);
    expect(reference.SPACED_BREAK_LINE.source).toBe(pass.SPACED_BREAK_LINE.source);
    expect(reference.SPACED_BREAK_LINE.flags).toBe(pass.SPACED_BREAK_LINE.flags);
  });
});
