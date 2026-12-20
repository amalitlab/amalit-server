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
    // The line opens an HTML block after up to three spaces or in a list item (types 3, 4 and 6, and type 1 with a space after the name):
    // the start is raw in it.
    '<!\n\n <?x<style>',
    '<!\n\n- <?x<style>',
    '<!\n\n* <?x<style>',
    '<!\n\n+ <?x<style>',
    '<!\n\n1. <?x<title>',
    '<!\n\n <!A x<style>',
    '<!\n\n <div x<style>',
    '<!\n\n  </div <style>',
    '<!\n\n * <div x<style>',
    '<!\n\n <pre x<style>',
    '<!\n\n <pre\t<title>',
    '<!\n\n <!A<style>',
    // A tab before the line's text: indented code to every reader.
    '<!\n\n\t#<a<style>',
  ])('stays as written: %j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });
});

describe('#7289 a name right before the start opens no block, and the line may be indented up to three spaces or follow two blank lines', () => {
  // `<pre<style>`: CommonMark's type 1 needs a space, tab, `>` or a line end after `pre`, so the line is a paragraph and `<style>` is inline.
  it.each([
    ['<!\n\n<pre<style>', '<!\n\n<pre&lt;style>'],
    ['<!\n\n<pre<title>', '<!\n\n<pre&lt;title>'],
    ['<!\n\n<pre/<style>', '<!\n\n<pre/&lt;style>'],
    ['<!\n\n   #<a<style>', '<!\n\n   #<a&lt;style>'],
    ['<!\n\n\n#<a<style>', '<!\n\n\n#<a&lt;style>'],
  ])('%j', (body, written) => {
    expect(losers(body)).toEqual(['commonmark.js', 'markdown-it', 'marked']);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7289 a comment or CDATA block that opens the line and never closes: the escape would keep no anchor, so the body stays as written', () => {
  it.each([
    '<!\n\n <!--x<style>',
    '<!\n\n <![CDATA[x<style>',
  ])('%j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
