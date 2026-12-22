/**
 * #7415: the walk judges the line after a fence line against the fence line's quote depth, and reads it as a line after no paragraph, in
 * either reader model (follow-up of #7260). The #7260 pins judge the marked model only through `neutraliseBodyEnd`, whose output the CommonMark walk
 * decides alone; these pins call the walk with `'marked'` directly.
 *
 * What the marked walk answers there: the four-space line after a closed fence in a quote is indented code to marked (no live start, `-1`), while
 * CommonMark's walk reads it as the quote line markdown-it sees and finds the start. In marked the recorded quote depth only feeds `opensQuote`, and
 * right after a fence line `prev` already says no paragraph is open, so a mutant that records the depth for CommonMark only gives the same answers in
 * both models: no output can pin it (the PR description has the search that found no difference).
 */
import { describe, expect, it } from 'vitest';
import { firstUnterminatedForTests as walk } from './unterminatedHtml.js';

describe('#7415 the walk after a fence line, per reader model', () => {
  it.each([
    ['> ```\n> x\n> ```\n    > <style>'],
    ['> ~~~\n> x\n> ~~~\n    > <style>'],
    ['> - ```\n>   x\n>   ```\n    > <style>'],
    ['> > ```\n> > x\n> > ```\n    > <style>'],
  ])('%j: marked reads the indented line as code, CommonMark finds the start', (body) => {
    expect(walk(body, 0, 'marked')).toBe(-1);
    expect(walk(body, 0, 'commonmark')).toBe(body.indexOf('<style>'));
  });

  it('a fence open in a quote ends at the four-space line (the indent ends the quote and its fence): the start is live in both models', () => {
    const body = '> ```\n> x\n    > <style>';
    expect(walk(body, 0, 'marked')).toBe(body.indexOf('<style>'));
    expect(walk(body, 0, 'commonmark')).toBe(body.indexOf('<style>'));
  });

  it('fence content has no live start: a fence still open at the line, in a quote or outside any, hides it in both models', () => {
    for (const body of ['> ```\n> x\n>     > <style>', '```\nx\n    > <style>']) {
      expect(walk(body, 0, 'marked')).toBe(-1);
      expect(walk(body, 0, 'commonmark')).toBe(-1);
    }
  });

  it('an unquoted fence after a quote line resets the depth to 0: the indented `>` line is code in both models', () => {
    for (const body of ['> a\n```\nx\n```\n    > <style>', '> ---\n```\nx\n```\n    > <style>']) {
      expect(walk(body, 0, 'marked')).toBe(-1);
      expect(walk(body, 0, 'commonmark')).toBe(-1);
    }
  });
});
