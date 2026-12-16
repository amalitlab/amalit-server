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
  ])('keeps the anchor in every reader, idempotent: %j', (body) => {
    expect(losers(body)).toContain('marked');
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it('escapes only the start that is still open: the quote markers and the `<?>` are untouched', () => {
    expect(neutraliseBodyEnd('> e\n> <?><!<script>')).toBe('> e\n> <?><!&lt;script>');
  });

  // Where the `<?>` does not sit on a paragraph's continuation line, main's reading holds and nothing moves.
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
    '> > e\n> <?><!<script>',
    '> - e\n>   <?><!<script>',
    '> e\n- <?><!<script>',
    '> e\n1. <?><!<script>',
    '> e\n> - <?><!<script>',
  ])('leaves what main keeps as it is: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // The list item shape main already keeps: its output is main's output, byte for byte.
  it('the list item shape keeps main\'s output', () => {
    expect(losers('- e\n  <?><!<script>')).toEqual([]);
    expect(neutraliseBodyEnd('- e\n  <?><!<script>')).toBe('- e\n  <?><!&lt;script>');
  });

  // Stated limit: a block quote inside a list item is not reached (the line's containers hold a list item, which this slice leaves as main reads it).
  it('a block quote inside a list item stays as on main (a stated limit)', () => {
    expect(losers('- > e\n  > <?><!<script>')).toContain('marked');
    expect(neutraliseBodyEnd('- > e\n  > <?><!<script>')).toBe('- > e\n  > <?><!<script>');
  });
});
