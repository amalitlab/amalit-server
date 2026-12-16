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
    '- a\n> b\n> <?><!<script>',
    '> - a\n> > b\n> > <?><!<script>',
    '- > a\n> b\n> <?><!<script>',
    '1. > a\n  > b\n> <?><!<script>',
    '  - > a\n  > b\n> <?><!<script>',
    '-   > a\n  > b\n> <?><!<script>',
    '10. > a\n  > b\n> <?><!<script>',
    '> - > a\n> > b\n> > <?><!<script>',
    '- > a\n\t> b\n\t> <?><!<script>',
    '> e\n> > f\n> > <?><!<script>',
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
    '> - a\n>   b\n> <?><!<script>',
    '> - a\n> b\n> <?><!<script>',
    '- > a\n  > b\n> <?><!<script>',
    '- > a\n\t> b\n> <?><!<script>',
    '> a\n\nb\n> <?><!<script>',
    '> a\n>\nb\n> <?><!<script>',
    '\na\n> <?><!<script>',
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
    expect(losers('- > a\n  > b\n  > <?><!<script>')).toContain('marked');
    expect(neutraliseBodyEnd('- > a\n  > b\n  > <?><!<script>')).toBe('- > a\n  > b\n  > <?><!<script>');
    expect(losers('1. > a\n   > b\n   > <?><!<script>')).toContain('marked');
    expect(neutraliseBodyEnd('1. > a\n   > b\n   > <?><!<script>')).toBe('1. > a\n   > b\n   > <?><!<script>');
  });

  // Blind delta (#6989), P1: a text that starts with a line break ended the walk that read the lazy lines above (`\na\n> <?>…`, the real regression case); the paragraph
  // state is kept per line now, so the body returns as it did on main, and a quote line after a first-line break is read as usual.
  it('terminates on a text that starts with a line break', () => {
    expect(neutraliseBodyEnd('\na\n> <?><!<script>')).toBe('\na\n> <?><!<script>');
    expect(neutraliseBodyEnd('\n> a\n> <?><!<script>')).toBe('\n> a\n> <?><!&lt;script>');
    expect(neutraliseBodyEnd('\n\n> a\nb\n> <?><!<script>')).toBe('\n\n> a\nb\n> <?><!&lt;script>');
  });

  // A long lazy run with a `<?>` continuation line after it keeps the repair (the cost is one scan: the state is a running value, nothing is walked back).
  it('a long lazy run keeps the repair', () => {
    const body = `> a\n${'b\n'.repeat(5000)}> <?><!<script>`;
    expect(neutraliseBodyEnd(body)).toBe(`> a\n${'b\n'.repeat(5000)}> <?><!&lt;script>`);
  });
});
