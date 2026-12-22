/**
 * #7415: the walk judges the line after a fence line against the fence line's quote depth, and reads it as a line after no paragraph, in
 * either reader model (follow-up of #7260). The #7260 pins judge the marked model only through `neutraliseBodyEnd`, whose output the CommonMark walk
 * decides alone; these pins call the walk with `'marked'` directly.
 *
 * What the marked walk answers there: the four-space line after a closed fence in a quote is indented code to marked (no live start, `-1`), while
 * CommonMark's walk reads it as the quote line markdown-it sees and finds the start. Only the fence line's `prev` kind (no paragraph open) decides the
 * marked answer: marked never reads the recorded quote depth, so a mutant that records it for CommonMark only is equivalent and no output can pin it
 * (#7415, searched over 200 000 seeded bodies in both models: no difference).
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

  it('a fence still open at the line: both models read it as fence content, so the start is found in both', () => {
    const body = '> ```\n> x\n    > <style>';
    expect(walk(body, 0, 'marked')).toBe(body.indexOf('<style>'));
    expect(walk(body, 0, 'commonmark')).toBe(body.indexOf('<style>'));
  });
});
