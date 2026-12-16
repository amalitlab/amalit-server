/**
 * #6714 (a slice of #5288, cor:spc:030:02): marked lets no `<?>` interrupt a paragraph, and that holds on a block quote's continuation line too, so the
 * `<!<script>` after the `<?>` there is a live raw-text start and the next part's anchor is lost. #6421 repaired the top level only.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#6714 a `<?>` on a block quote paragraph continuation', () => {
  it.each([
    '> e\n> <?><!<script>',
    '> e\n> <??><!<script>',
    '> e\n> <?><!<textarea>',
    '> e\n> <?>x<!<script>y',
    '> e\n> <?x?><!<script>',
    '> > e\n> > <?><!<script>',
    '> e\r\n> <?><!<script>',
    '> a\nb\n> <?><!<script>',
    '> a\nb\nc\n> <?><!<script>',
    '> e\n>     <?><!<script>',
    '>e\n><?><!<script>',
    '  > e\n> <?><!<script>',
    '> e\n  > <?><!<script>',
    'a\n> b\n> <?><!<script>',
  ])('keeps the anchor in every reader, idempotent: %j', (body) => {
    expect(losers(body)).toContain('marked');
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it('escapes only the start that is still open: the quote markers and the `<?>` are untouched', () => {
    expect(neutraliseBodyEnd('> e\n> <?><!<script>')).toBe('> e\n> <?><!&lt;script>');
  });

  // Where the `<?>` does not sit on a paragraph's continuation line, every reader's reading holds and nothing moves.
  it.each([
    '> <?><!<script>',
    '> e\n>\n> <?><!<script>',
    '> e\n> =\n> <?><!<script>',
    '> e\n> ---\n> <?><!<script>',
    '> # h\n> <?><!<script>',
    '> <div>\n> <?><!<script>',
    '> ```\n> <?><!<script>\n> ```',
    '>     e\n> <?><!<script>',
    '> [a]: /u\n> <?><!<script>',
    '> e\n> > <?><!<script>',
    '> - e\n> <?><!<script>',
    '> > e\n> <?><!<script>',
    '> - e\n>   <?><!<script>',
    '> e\n- <?><!<script>',
    '> e\n1. <?><!<script>',
    '> e\n> - <?><!<script>',
  ])('leaves a body every reader keeps as it is: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // The list item shape: every reader keeps the anchor, and the neutraliser's output for it is the one it gave before this change (the start is escaped).
  it('the list item shape is unchanged by this fix', () => {
    expect(losers('- e\n  <?><!<script>')).toEqual([]);
    expect(neutraliseBodyEnd('- e\n  <?><!<script>')).toBe('- e\n  <?><!&lt;script>');
  });

  // Stated limit: a block quote inside a list item is not reached (a list item among the line's containers is not read as a paragraph line here).
  it('a block quote inside a list item is not repaired (a stated limit)', () => {
    expect(losers('- > e\n  > <?><!<script>')).toContain('marked');
    expect(neutraliseBodyEnd('- > e\n  > <?><!<script>')).toBe('- > e\n  > <?><!<script>');
  });

  // Stated limit, the other way: a continuation line of a list item inside a quote (`>   b`) reads as plain quoted text here, so the `<?>` below it counts as a
  // paragraph line and the start is escaped although every reader keeps the anchor. The escape is the usual one and changes no rendered text.
  it('a list item continued inside a quote gains an escape no reader needs (a stated limit)', () => {
    expect(losers('> - a\n>   b\n> <?><!<script>')).toEqual([]);
    expect(neutraliseBodyEnd('> - a\n>   b\n> <?><!<script>')).toBe('> - a\n>   b\n> <?><!&lt;script>');
  });
});
