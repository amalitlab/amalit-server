/**
 * #6424: after an empty quote line, markdown-it reads a line of four or more columns of indent that holds a `>` as a quote line (`>` then
 * `    > <style>`), so a raw-text start in it is live; CommonMark and marked read the line as indented code. The walk followed CommonMark and
 * left the start as written. It now reads such a line as the quote line markdown-it sees, so the start is judged as inline HTML and escaped.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#6424 the four bodies of the issue', () => {
  it.each([
    ['>\n    > <style>', '>\n    > &lt;style>'],
    ['a\n>\n    > <style>', 'a\n>\n    > &lt;style>'],
    ['>\n    > <title>', '>\n    > &lt;title>'],
    ['>\n    >> <style>', '>\n    >> &lt;style>'],
  ])('loses the anchor in markdown-it on main, keeps it in every reader now: %j', (body, written) => {
    expect(losers(body)).toEqual(['markdown-it']);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6424 the same shape with more indent, a tab, a deeper or empty outer quote, or a paragraph in the quote: anchor kept', () => {
  it.each([
    '>\n     > <style>',
    '>\n\t> <style>',
    '>\n    > > <style>',
    '> >\n    > <style>',
    '>\n    > a\n    > <style>',
    '>\n    > <script>',
  ])('%j', (body) => {
    expect(losers(body)).toEqual(['markdown-it']);
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6424 where the line is code to every reader, or the anchor already holds: nothing moves', () => {
  it.each([
    '>\n    <style>',
    '>\n    -\n    > <style>',
    '>\n\n    > <style>',
    '>\n    > x',
    '>\n    > <b>x</b>',
    '    > <style>',
  ])('stays as written: %j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });
});
