/**
 * #7260: markdown-it reads a line of four or more columns of indent that holds a `>` as a quote line after any quote line that is no paragraph,
 * not only after an empty one (#6424): after a heading, a thematic break, a closed fence, an HTML block or a comment in the quote, too. A
 * raw-text start in such a line is live to markdown-it and takes the next part's anchor; CommonMark and marked read the line as indented code.
 * The walk read it as code unless the quote line before it was empty, and a fence line did not record its quote depth at all. Now it reads the
 * line as the quote line markdown-it sees after any non-paragraph quote line, so the start is escaped at the body's end (cor:spc:030:02).
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#7260 the filed bodies: markdown-it loses the anchor on main, every reader keeps it now, the rest stays byte for byte', () => {
  it.each([
    ['> # h\n    > <style>', '> # h\n    > &lt;style>'],
    ['> ---\n    > <style>', '> ---\n    > &lt;style>'],
    ['> ***\n    > <style>', '> ***\n    > &lt;style>'],
    ['> ```\n> x\n> ```\n    > <style>', '> ```\n> x\n> ```\n    > &lt;style>'],
    ['> <div>x</div>\n    > <style>', '> <div>x</div>\n    > &lt;style>'],
    ['> <!-- c -->\n    > <style>', '> <!-- c -->\n    > &lt;style>'],
    ['> ~~~\n> x\n> ~~~\n    > <style>', '> ~~~\n> x\n> ~~~\n    > &lt;style>'],
  ])('%j', (body, written) => {
    expect(losers(body)).toEqual(['markdown-it']);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7260 the same class: indented code, a nested or listed fence, a tab, more indent, a deeper quote, another raw-text tag', () => {
  it.each([
    '>     code\n    > <style>',
    '> > ```\n> > x\n> > ```\n    > <style>',
    '> ---\n\t> <style>',
    '> ---\n     > <style>',
    '> ---\n    > > <style>',
    '> # h\n    > <title>',
    '> <pre>x</pre>\n    > <style>',
  ])('%j', (body) => {
    expect(losers(body)).toContain('markdown-it');
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7260 where every reader keeps the anchor: nothing moves', () => {
  it.each([
    // A closed fence outside the quote: the line after it is at depth 0 and is indented code to every reader (the fence line records its depth).
    '> a\n```\nx\n```\n    > <style>',
    '> a\n~~~\nx\n~~~\n    > <title>',
    '> a\n>\n```\nx\n```\n    > <style>',
    '> # h\n    <style>',
    '> # h\n\n    > <style>',
    '> # h\n    > x',
    '> # h\n    > <b>x</b>',
  ])('stays as written: %j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });
});
