/**
 * #7289: after a bare `<!` and a blank line, Markdown has ended the `<!`'s paragraph and reads the next line afresh, so a raw-text start on that
 * line is live in every reader, also when it does not open the line (`#<a<style>`). A browser reading the raw string would take `<!` as a
 * bogus comment to the start's own `>`, and the walk jumped there, leaving the start as written: the anchor was lost in commonmark.js,
 * markdown-it and marked. The start is now escaped at the body's end (cor:spc:030:02).
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#7289 the four filed bodies: every reader loses the anchor on main and keeps it now', () => {
  it.each([
    ['<!\n\n#<a<style>'],
    ['<!\n\n#<a href=x<style>'],
    ['<!\n\n#<!--x<style>'],
    ['<!\n\n#<?x<style>'],
  ])('%j', (body) => {
    expect(losers(body)).toEqual(['commonmark.js', 'markdown-it', 'marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7289 only the start is escaped: the rest of the body stays byte for byte', () => {
  it.each([
    ['<!\n\n#<a<style>', '<!\n\n#<a&lt;style>'],
    ['<!\n\n#<a href=x<style>', '<!\n\n#<a href=x&lt;style>'],
    ['<!\n\n#<!--x<style>', '<!\n\n#<!--x&lt;style>'],
    ['<!\n\n#<?x<style>', '<!\n\n#<?x&lt;style>'],
  ])('%j', (body, written) => {
    expect(neutraliseBodyEnd(body)).toBe(written);
  });
});

describe('#7289 where the anchor already holds: nothing moves', () => {
  it.each([
    // A declaration (`<!x`), a closed element, indented code and a code span: every reader keeps the anchor on main already.
    '<!x\n\n#<a<style>',
    '<!\n\n#<a<style>x</style>',
    '<!\n\n    #<a<style>',
    '<!\n\n`#<a<style>`',
    // The line opens an HTML block (a processing instruction, type 3) after up to three spaces or in a list item: the start is raw in it.
    '<!\n\n <?x<style>',
    '<!\n\n- <?x<style>',
    '<!\n\n1. <?x<title>',
  ])('stays as written: %j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });
});
