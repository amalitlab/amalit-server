/**
 * hadron-internal#205: the body-end pass takes time in proportion to the body on one long run of blanks. A closer tag at the start of a body,
 * a run of blanks (spaces, tabs, carriage returns) and a later fence line are the shape; each timing-bound case below runs one length (131,072 blanks, 65,536
 * for the list-item case) and bounds the whole call by the clock, with a margin of several times what the call takes.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd, trimBlankEndForTests, trimEndCrAndBlanksForTests, trimSpacesTabsEndForTests, hashFenceOpenerForTests, indentedLineForTests, listMarkerRestForTests, shapeFenceOpenerForTests, fenceRunNoBacktickForTests } from './unterminatedHtml.js';

const quiet = (): void => undefined;
const msOf = (body: string): number => {
  const start = performance.now();
  neutraliseBodyEnd(body, quiet);
  return performance.now() - start;
};

/** The requirement: a run of up to 131,072 blanks takes under a second; the bound here is two seconds so a loaded host does not turn a pass red. */
const BOUND_MS = 2000;

describe('hadron-internal#205: the body-end pass on a long run of blanks', () => {
  it.each([
    ['a </textarea> closer, spaces', '</textarea>', ' '],
    ['a </pre> closer, tabs', '</pre>', '\t'],
    ['a </textarea> closer, carriage returns', '</textarea>', '\r'],
  ])('%s: 131,072 blanks then a later fence line takes under two seconds', (_name, closer, blank) => {
    const body = `${closer}${blank.repeat(131_072)}y\na\n  ~~~`;
    expect(msOf(body)).toBeLessThan(BOUND_MS);
  }, 120_000);

  it('a fence opened under a list item after the run (the pass that reads the body most often): 65,536 blanks take under two seconds', () => {
    const body = `a${' '.repeat(65_536)}y\n- a\n  \`\`\``;
    expect(msOf(body)).toBeLessThan(BOUND_MS);
  }, 120_000);
});

describe('hadron-internal#205: what the pass writes is unchanged', () => {
  // Outputs of the pass before the change (a closer and a short run: the same shapes as the timing cases above, small enough to read).
  it.each([
    ['</textarea>   y\na\n  ~~~', '</textarea>   y\na\n  ~~~\n~~~'],
    ['</pre>\t\t\ty\na\n  ~~~', '</pre>\t\t\ty\na\n  ~~~\n~~~'],
    ['</textarea> \t\r y\na\n  ~~~', '</textarea> \t\r y\na\n  ~~~\n~~~'],
    ['a   y\n- a\n  ```', 'a   y\n- a\n  ```'],
    ['</textarea>  \r\n  y\r\n~~~\r\n', '</textarea>  \r\n  y\r\n&#126;&#126;&#126;\r\n'],
  ])('%j gives %j', (body, written) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(written);
  });

  // The two trims are compared with the patterns they replace over every string of up to seven characters from the alphabet that decides
  // them (blanks of each kind, a letter, a line feed): the empty string and 5 + 25 + ... + 5^7 more: 97,656 strings, each by all three patterns.
  it('the three trims equal the patterns they replace on every short string', () => {
    const alphabet = [' ', '\t', '\r', 'x', '\n'];
    let seen = 0;
    const walk = (prefix: string, left: number): void => {
      expect(trimBlankEndForTests(prefix)).toBe(prefix.replace(/[ \t\r]+$/, ''));
      expect(trimEndCrAndBlanksForTests(prefix)).toBe(prefix.replace(/[ \t]*\r?$/, ''));
      expect(trimSpacesTabsEndForTests(prefix)).toBe(prefix.replace(/[ \t]*$/, ''));
      seen += 1;
      if (left === 0) return;
      for (const c of alphabet) walk(prefix + c, left - 1);
    };
    walk('', 7);
    expect(seen).toBe(97_656);
  }, 120_000);
});

describe('hadron-internal#205: a closer line that holds blanks and a carriage return in the run', () => {
  // The walk reads a closer tag as alone on its line when only blanks follow it (a carriage return counts as one), then trimmed the line's end with a
  // pattern for spaces and tabs (now a loop from the end): a carriage return before the end stopped that pattern after every blank of the run.
  it.each([
    ['</textarea>, spaces, a fence line after', '</textarea>', ' ', '\r \n~~~\nq\n~~~'],
    ['</pre>, tabs, a fence line after', '</pre>', '\t', '\r\t\nz\n~~~'],
    ['</textarea>, spaces, a fence under a list item after', '</textarea>', ' ', '\r \n- a\n  ```'],
  ])('%s: 131,072 blanks take under two seconds', (_name, closer, blank, tail) => {
    expect(msOf(`${closer}${blank.repeat(131_072)}${tail}`)).toBeLessThan(BOUND_MS);
  }, 120_000);

  it.each([
    ['</textarea>   \r \n~~~\nq\n~~~', '</textarea>   \r \n~~~\nq\n~~~'],
    ['</pre>\t\t\r\t\nz\n~~~', '</pre>\t\t\r\t\nz\n&#126;&#126;&#126;'],
    ['</textarea>   \r \n- a\n  ```', '</textarea>   \r \n- a\n  ```'],
    ['</textarea>  \r\n~~~\nq\n~~~', '</textarea>  \r\n~~~\nq\n~~~'],
  ])('%j gives %j', (body, written) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(written);
  });
});

describe('hadron-internal#205: a fence line, a run of blanks, then a carriage return and text', () => {
  // The pass reads a short fence opener at the end of the body with a pattern that had two adjacent runs of blanks around the info string: a
  // carriage return after the run failed the match, and the run was split between the two in every way.
  it.each([
    ['four backticks, spaces', '  ````', ' ', '\ry'],
    ['four tildes, tabs', '  ~~~~', '\t', '\ry'],
    ['four backticks, spaces, then a line', '  ````', ' ', '\ry\n````'],
  ])('%s: 131,072 blanks take under two seconds', (_name, opener, blank, tail) => {
    expect(msOf(`${opener}${blank.repeat(131_072)}${tail}`)).toBeLessThan(BOUND_MS);
  }, 120_000);

  it.each([
    ['  ````   \ry', '  ````   \ry'],
    ['  ~~~~\t\t\ry', '  ~~~~\t\t\ry'],
    ['  ```` js  \r\n', '  ```` js  \r\n````'],
    ['  ```   ', '  ```   \n```'],
    ['a\n\n  ```` x  y', 'a\n\n  ```` x  y\n````'],
    ['  ```` js \ry', '  ```` js \ry'],
  ])('%j gives %j', (body, written) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(written);
  });
});

describe('hadron-internal#205: the fence-opener pattern matches what it matched, with the same groups', () => {
  // The pattern before the change, as it was written.
  const before = /^( {2,3})(`{3,}|~{3,})([ \t]*[A-Za-z0-9_+.-]{0,40}[ \t]*)\r?$/;
  it('on every opener of three or four marks, two or three spaces, and a tail of up to six characters from the alphabet that decides it', () => {
    const alphabet = [' ', '\t', 'a', '.', '\r', '`', '\n'];
    let seen = 0;
    const walk = (tail: string, left: number): void => {
      for (const head of ['  ```', '   ~~~~', '  ````']) {
        const s = head + tail;
        expect(hashFenceOpenerForTests.exec(s)).toEqual(before.exec(s));
        seen += 1;
      }
      if (left === 0) return;
      for (const c of alphabet) walk(tail + c, left - 1);
    };
    walk('', 6);
    expect(seen).toBe(3 * ((7 ** 7 - 1) / 6));
    // An info string of 40 characters matches and one of 41 does not, with the blanks around it, in both.
    for (const s of [`  \`\`\` ${'a'.repeat(40)} `, `  \`\`\` ${'a'.repeat(41)} `, `  \`\`\`${'a'.repeat(40)}\t\r`, `  \`\`\`${' '.repeat(50)}${'a'.repeat(40)}${' '.repeat(50)}`]) {
      expect(hashFenceOpenerForTests.exec(s)).toEqual(before.exec(s));
    }
  }, 120_000);
});

describe('hadron-internal#205: a list marker or an indented line, a long run of blanks, then a carriage return and text', () => {
  // Two more patterns of the pass read such a line with a run of blanks beside a `.*` (or beside a second run), so a carriage return, which `.` does not
  // match, failed the match after the run and it was split in every way: the list marker line twice over, the indented line (outside a fence, before one
  // that stays open) by three nested choices.
  it('a list marker, 131,072 blanks, a carriage return and text, then a fence line take under two seconds', () => {
    expect(msOf(`1.${' '.repeat(131_072)}\ry\n~~~`)).toBeLessThan(BOUND_MS);
  }, 120_000);

  it('an indented line, 4,096 blanks, a carriage return and text, then an item fence take under two seconds', () => {
    expect(msOf(`    ${' '.repeat(4_096)}\ry\n- a\n  \`\`\``)).toBeLessThan(BOUND_MS);
  }, 120_000);

  it.each([
    ['1.   \ry\n~~~', '1.   \ry\n~~~\n~~~'],
    ['- \t \ry\n- a\n  ```', '- \t \ry\n- a\n  ```'],
    ['    \t  \ry\n- a\n  ```', '    \t  \ry\n- a\n  ```'],
    ['    code  y\n- a\n  ```', '    code  y\n- a\n  ```'],
    ['\tcode\n- a\n  ```', '\tcode\n- a\n  ```'],
    ['1) x\n~~~', '1) x\n~~~\n~~~'],
    ['    a\r\n- a\r\n  ```\r\n', '    a\r\n- a\r\n  ```\r\n'],
  ])('%j gives %j', (body, written) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(written);
  });
});

describe('hadron-internal#205: the list marker and indented-line patterns match what they matched, with the same groups', () => {
  // The patterns before the change, as they were written.
  const listBefore = /^([-*+]|(\d{1,9})[.)])([ \t]+)(.*)$/;
  const indentBefore = /^(?: {4,}| {0,3}\t)[ \t]*(.*)$/;
  const walk = (heads: string[], alphabet: string[], depth: number, check: (s: string) => void): number => {
    let seen = 0;
    const go = (tail: string, left: number): void => {
      for (const head of heads) { check(head + tail); seen += 1; }
      if (left === 0) return;
      for (const c of alphabet) go(tail + c, left - 1);
    };
    go('', depth);
    return seen;
  };
  it('list marker: every marker (and a nine-digit and a ten-digit number) with a tail of up to five characters (a line separator too)', () => {
    const seen = walk(['-', '*', '+', '1.', '12)', '123456789.', '1234567890.', 'x.', ''], [' ', '\t', 'a', '\r', '\n', '.', '\u2028'], 5, (s) => {
      expect(listMarkerRestForTests.exec(s)).toEqual(listBefore.exec(s));
    });
    expect(seen).toBe(9 * ((7 ** 6 - 1) / 6));
  }, 120_000);
  it('indented line: every indent of zero to six spaces or a tab (also after spaces) with a tail of up to six characters', () => {
    const seen = walk(['', ' ', '  ', '   ', '    ', '     ', '      ', '\t', ' \t', '   \t', '    \t'], [' ', '\t', 'a', '\r', '\n', '\u2028'], 6, (s) => {
      expect(indentedLineForTests.exec(s)).toEqual(indentBefore.exec(s));
    });
    expect(seen).toBe(11 * ((6 ** 7 - 1) / 5));
  }, 120_000);
  it('an indented line of 131,072 blanks, a carriage return and text, then an item fence, takes under two seconds', () => {
    expect(msOf(`    ${' '.repeat(131_072)}\ry\n- a\n  \`\`\``)).toBeLessThan(BOUND_MS);
  }, 120_000);
});

describe('hadron-internal#205: a long run of fence marks, then a carriage return and text, or a backtick', () => {
  // Not blanks, the same stall: two more patterns read a line that begins with a run of fence marks with a greedy `.*` or `[^`]*` that can take the
  // marks too, so a carriage return (which `.` does not match) or a backtick that failed the match after the run split it in every way. The server
  // stores such a body in a tenth of a second (importNode), and the pass took time quadratic in the run: about 80 s at 300,000 marks.
  it.each([
    ['backticks, a carriage return and text, then a fence line', '`'.repeat(131_072), '\ry\n  ```'],
    ['tildes, a carriage return and text, then a fence line', '~'.repeat(131_072), '\ry\n  ~~~'],
    ['backticks, a line separator and text, then a fence line', '`'.repeat(131_072), '\u2028y\n  ```'],
    ['backticks, a carriage return and text, then an item fence', '`'.repeat(131_072), '\ry\n- a\n  ```'],
    ['four spaces, tildes, a backtick, then an item fence', `    ${'~'.repeat(131_072)}`, '`\n- a\n  ```'],
    ['four spaces, tildes, a backtick and text, then an item fence', `    ${'~'.repeat(131_072)}`, '`y\n- a\n  ```'],
  ])('%s: 131,072 marks take under two seconds', (_name, run, tail) => {
    expect(msOf(`${run}${tail}`)).toBeLessThan(BOUND_MS);
  }, 120_000);

  it.each([
    ['````\ry\n  ```', '````\ry\n  ```\n````'],
    ['~~~~\ry\n  ~~~', '~~~~\ry\n  ~~~\n~~~~'],
    ['````\u2028y\n  ```', '````\u2028y\n  ```\n````'],
    ['```\ry\n- a\n  ```', '```\ry\n- a\n  ```'],
    ['    ~~~~`\n- a\n  ```', '    ~~~~`\n- a\n  ```'],
    ['    ~~~~`y\n- a\n  ```', '    ~~~~`y\n- a\n  ```'],
    ['```` js\n- a\n  ```', '```` js\n- a\n  ```\n````'],
    ['~~~~~\n- a\n  ```', '~~~~~\n- a\n  ```\n~~~~~'],
    ['    ~~~`\n- a\n  ```', '    ~~~`\n- a\n  ```'],
    ['    ``` x\n- a\n  ```', '    ``` x\n- a\n  ```'],
  ])('%j gives %j', (body, written) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(written);
  });
});

describe('hadron-internal#205: the two fence-mark patterns match what they matched, with the same groups', () => {
  // The patterns before the change, as they were written.
  const openerBefore = /^(`{3,}|~{3,})(.*)$/;
  const runBefore = /^(?:`{3,}|~{3,})[^`]*$/;
  it('on every run of one to six marks of either kind and a tail of up to five characters', () => {
    const alphabet = ['`', '~', ' ', 'a', '\r', '\n', '\u2028'];
    let seen = 0;
    const go = (tail: string, left: number): void => {
      for (const head of ['``', '```', '````', '~~', '~~~', '~~~~', '~~~~~~', '`~`', '~`~']) {
        const s = head + tail;
        expect(shapeFenceOpenerForTests().exec(s)).toEqual(openerBefore.exec(s));
        expect(fenceRunNoBacktickForTests().test(s)).toBe(runBefore.test(s));
        seen += 1;
      }
      if (left === 0) return;
      for (const c of alphabet) go(tail + c, left - 1);
    };
    go('', 5);
    expect(seen).toBe(9 * ((7 ** 6 - 1) / 6));
  }, 120_000);
});

