/**
 * hadron-internal#205: the body-end pass takes time in proportion to the body on one long run of blanks. A closer tag at the start of a body,
 * a run of blanks (spaces, tabs, carriage returns) and a later fence line are the shape; each case below doubles the run's length up to 128 KB
 * and bounds the whole call by the clock, with a margin of several times what the call takes.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const quiet = (): void => undefined;
const msOf = (body: string): number => {
  const start = performance.now();
  neutraliseBodyEnd(body, quiet);
  return performance.now() - start;
};

/** Clark's table: n blanks up to 131,072 in under a second; the bound here is two seconds so a loaded host does not turn a pass red. */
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

  it('doubling the run does not multiply the time by four: the ratio at 32,768 to 131,072 stays below ten', () => {
    const at = (n: number): number => Math.max(msOf(`</textarea>${' '.repeat(n)}y\na\n  ~~~`), 1);
    // 4x the length: linear is about 4x, the old shape about 16x; warm the function once so the first call is not the slow one.
    at(2_048);
    expect(at(131_072) / at(32_768)).toBeLessThan(10);
  }, 120_000);
});
