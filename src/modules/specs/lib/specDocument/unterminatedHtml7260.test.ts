/**
 * #7260: markdown-it reads a line of four or more columns of indent that holds a `>` as a quote line after any quote line that is no paragraph,
 * not only after an empty one (#6424): after a heading, a thematic break, a closed fence, an HTML block or a comment in the quote, too. A
 * raw-text start in such a line is live to markdown-it and takes the next part's anchor; CommonMark and marked read the line as indented code.
 * Before #7260 the walk read it as code unless the quote line before it was empty, and a fence line did not record its quote depth. It reads
 * the line as the quote line markdown-it sees after any non-paragraph quote line, so the start is escaped at the body's end (cor:spc:030:02).
 * `losers()` judges all three readers (commonmark.js, markdown-it 14.3.3 as pinned in package.json, marked) on every body here, the marked model included.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#7260 the filed bodies: markdown-it lost the anchor before #7260; every reader keeps it, the rest stays byte for byte', () => {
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

describe('#7260 the same class: indented code, a nested or listed fence, a tab, more indent, a deeper quote, another raw-text tag, a setext heading, a depth drop of two or three', () => {
  it.each([
    ['>     code\n    > <style>', '>     code\n    > &lt;style>', ['markdown-it']],
    ['> > ```\n> > x\n> > ```\n    > <style>', '> > ```\n> > x\n> > ```\n    > &lt;style>', ['markdown-it']],
    // A closed fence in a list item in the quote: marked lost the anchor too (the fence line records the depth in either model).
    ['> - ```\n>   x\n>   ```\n    > <style>', '> - ```\n>   x\n>   ```\n    > &lt;style>', ['markdown-it', 'marked']],
    ['> ---\n\t> <style>', '> ---\n\t> &lt;style>', ['markdown-it']],
    ['> ---\n     > <style>', '> ---\n     > &lt;style>', ['markdown-it']],
    ['> ---\n    > > <style>', '> ---\n    > > &lt;style>', ['markdown-it']],
    ['> # h\n    > <title>', '> # h\n    > &lt;title>', ['markdown-it']],
    ['> <pre>x</pre>\n    > <style>', '> <pre>x</pre>\n    > &lt;style>', ['markdown-it']],
    ['> a\n> ===\n    > <style>', '> a\n> ===\n    > &lt;style>', ['markdown-it']],
    ['> a\n> ---\n    > <style>', '> a\n> ---\n    > &lt;style>', ['markdown-it']],
    ['> > # h\n    > <style>', '> > # h\n    > &lt;style>', ['markdown-it']],
    ['> > > ---\n    > <style>', '> > > ---\n    > &lt;style>', ['markdown-it']],
  ] as Array<[string, string, string[]]>)('%j', (body, written, lost) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7260 read as before: a paragraph line above, an open fence, the empty quote line of #6424', () => {
  // After a paragraph line the indented line is no code to any reader (the code branch needs `prev` other than a paragraph, and with the quote
  // ending here `opensQuote` is false), so dropping the blank-line conjunct changes nothing; a fence still open, or ended by a line with no `>`,
  // keeps its reading. Each body was already escaped this way before #7260.
  it.each([
    ['> a\n    > <style>', '> a\n    > &lt;style>'],
    ['> a\n    > > <style>', '> a\n    > > &lt;style>'],
    ['> - a\n    > <style>', '> - a\n    > &lt;style>'],
    ['> > ---\n> x\n    > <style>', '> > ---\n> x\n    > &lt;style>'],
    ['> a\n>\n    > <style>', '> a\n>\n    > &lt;style>'],
    ['>\n    > <style>', '>\n    > &lt;style>'],
    ['> - ```\n>   x\n    > <style>', '> - ```\n>   x\n    > &lt;style>'],
    ['> ```\n> x\ny\n    > <style>', '> ```\n> x\ny\n    > &lt;style>'],
  ])('%j', (body, written) => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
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
