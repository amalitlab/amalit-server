/**
 * #7042 (a slice of #5288, cor:spc:030:02(b)): whether a quote line still sits inside the list item that holds the open paragraph is judged by
 * the line's indentation after the OUTER quote markers, in columns. The columns were counted on the text left after the markers were sliced off, so
 * a tab stop restarted at 0: in `> 10. > a` / `>\t> b` the tab after the marker counted 4 columns, as wide as the item's content, and kept the
 * paragraph in the item; CommonMark counts from the line's start (the marker takes the tab's first column), so it is 2 columns, the line leaves the item,
 * and the `<!<script>` after the `<?>` below was not repaired (marked loses the anchor there).
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#7042 a tab after an outer quote marker, in a list item that holds the open paragraph', () => {
  it.each([
    '> 10. > a\n>\t> b\n> > <?><!<script>',
    '> 1. > a\n>\t> b\n> > <?><!<script>',
    '> 10. > a\r\n>\t> b\r\n> > <?><!<script>',
    '> > 10. > a\n> >\t> b\n> > > <?><!<script>',
    ' > 10. > a\n >\t> b\n > > <?><!<script>',
  ])('keeps the anchor in every reader, idempotent: %j', (body) => {
    // `marked` is the reader that loses the anchor on main; if an upgrade of it fixes that, this line goes and the body joins the unchanged ones below.
    expect(losers(body)).toContain('marked');
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it('reads the tab shape as its space-indented twin: the same escape, only that start', () => {
    expect(neutraliseBodyEnd('> 10. > a\n>   > b\n> > <?><!<script>')).toBe('> 10. > a\n>   > b\n> > <?><!&lt;script>');
    expect(neutraliseBodyEnd('> 10. > a\n>\t> b\n> > <?><!<script>')).toBe('> 10. > a\n>\t> b\n> > <?><!&lt;script>');
  });

  // The tab and its space twin agree where there is no list item to measure against (paraWidth 0): nothing to leave, and nothing changed by this fix.
  it('a tab after the marker with no list item is read as its space twin', () => {
    expect(neutraliseBodyEnd('> a\n>\t> b\n> > <?><!<script>')).toBe('> a\n>\t> b\n> > <?><!&lt;script>');
    expect(neutraliseBodyEnd('> a\n>   > b\n> > <?><!<script>')).toBe('> a\n>   > b\n> > <?><!&lt;script>');
  });

  // Bodies every reader keeps as they are, and that stay byte for byte, as before this fix.
  it.each([
    // Two tabs: the tab stop is at column 8, so the indent is 6 columns, past the item's content (width 4): the line stays in the item.
    '> 10. > a\n>\t\t> b\n> > <?><!<script>',
    '> 10. > a\n>     > b\n> > <?><!<script>',
    // Outer quote nested twice: the `<?>` sits in the quote that is the item's, a shape every reader keeps.
    '> > 10. > a\n> >\t> b\n> > <?><!<script>',
    // A space then a tab after the marker (`> \t`): the line is not judged by the branch this fix changes (its containers are read as continuing the
    // paragraph's before it), so main and this fix agree on it; the case is here to hold that, not to show the tab reaching the item's content.
    '> 10. > a\n> \t> b\n> > <?><!<script>',
    // A lazy paragraph continuation (`>\tb` has no quote of its own): not a tab reaching content either, and nothing to repair.
    '> 10. a\n>\tb\n> <?><!<script>',
  ])('leaves a body every reader keeps as it is: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // Stated limit (counted on 1,836 enumerated bodies: 20 over-escapes, each this shape): an empty nested quote line after the tab. Every reader keeps
  // such a body, and main already escapes its space-indented twin the same way, so the tab shape now matches it instead of staying apart. Over-escaping rewrites a `<` as `&lt;` only where the next part's anchor is at stake (cor:spc:030:02(b)): the trade is the rule's, and the figure is recorded on #7296.
  it('an empty quote line after the tab is escaped as its space twin is (a stated over-escape)', () => {
    const tab = '> 10. > a\n>\t>\n> > <?><!<script>';
    const twin = '> 10. > a\n>   >\n> > <?><!<script>';
    expect(losers(tab)).toEqual([]);
    expect(neutraliseBodyEnd(twin)).toBe('> 10. > a\n>   >\n> > <?><!&lt;script>');
    expect(neutraliseBodyEnd(tab)).toBe('> 10. > a\n>\t>\n> > <?><!&lt;script>');
  });
});
