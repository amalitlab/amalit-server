/**
 * #6712 (follow-ups to #6535 / #6024, cor:spc:030:02): the P3 cleanups in `markedFenceUnder`. Items 1, 5, 6 and 7 are code-only. Items 2, 3 and 4 were
 * run through the three-reader differential (a `</pre>` line, one to four lines from a 26-line alphabet, one of five final fences: 2,376,420 bodies)
 * and none of them changes a body any reader loses the anchor on, so each stays as a pin of today's result (the Decided exception of cor:spc:030:02
 * escapes only to keep the next part's anchor in a block of its own). Items 8 and 9 are in the next commit.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

const keptRaw = (body: string): void => {
  expect(losers(body)).toEqual([]);
  expect(neutraliseBodyEnd(body)).toBe(body);
};
const escapedToKeep = (body: string, out: string): void => {
  expect(losers(body)).toContain('marked');
  expect(neutraliseBodyEnd(body)).toBe(out);
  expect(losers(out)).toEqual([]);
};

describe('#6712 item 2: a quote paragraph is not carried into a new list item', () => {
  // Every reader keeps the anchor, so nothing is escaped. Carrying `continues` past the item line (the issue's fix) would escape the `~~~` in
  // 60 bodies of the differential where no reader loses the anchor: outside the exception, so dropped.
  it.each(['</pre>\n> q\n- a\n  -', '</pre>\n> q\n- a\n  -\n  ~~~', '</pre>\n> q\n- a\n  -\n  ```'])('pins the result for %j', keptRaw);
  it('a top-level fence after it is still escaped (control)', () => {
    escapedToKeep('</pre>\n> q\n- a\n  -\n~~~', '</pre>\n> q\n- a\n  -\n&#126;&#126;&#126;');
  });
  // The 60 bodies the dropped change would have escaped.
  it.each(['</pre>\n- a\n-\n***\n-\n  ~~~', '</pre>\n- a\n-\n_ _ _\n-\n  ```'])('does not over-escape %j', keptRaw);
});

describe('#6712 item 3: the item column is measured on the tab-expanded line', () => {
  // ` \t` is five columns to marked (every tab four spaces) and four to a tab stop; the open item's column is at most 3 here (a fence opener has
  // at most three spaces before it), where both are past it, so the pins below hold either way.
  it.each([
    ['</pre>\n- a\n \t~~~\n \t~~~\nx\n~~~', '</pre>\n- a\n \t~~~\n \t~~~\nx\n&#126;&#126;&#126;'],
    ['</pre>\n- a\n  ~~~\n \t~~~\nx\n~~~', '</pre>\n- a\n  ~~~\n \t~~~\nx\n&#126;&#126;&#126;'],
    ['</pre>\n- a\n \t~~~\nx\n~~~', '</pre>\n- a\n \t~~~\nx\n&#126;&#126;&#126;'],
  ])('a tab-indented closer closes the item fence: %j', escapedToKeep);
  it('a tab-indented line stays in the open item', () => keptRaw('</pre>\n- a\n  ~~~\n \t~~~\n  ```\nx'));
});

describe('#6712 item 4: only the first fence of an item is examined', () => {
  // The first fence closes inside the item, the second opens in it and `x` ends the item with it open. `markedFenceUnder` returns -1 (the doc
  // comment said the second fence is returned; it is corrected). Marked, CommonMark and markdown-it all keep the anchor, so escaping it would only
  // over-escape (12 bodies of the differential).
  it.each([
    '</pre>\n- a\n  ~~~\n  ~~~\n  ```\nx',
    '</pre>\n- a\n  ~~~\n  ~~~\n  ```',
    '</pre>\n- a\n  ```\n  ```\n  ~~~\n',
    '</pre>\n- a\n  ~~~\n  ~~~~\n  ```\nx',
  ])('leaves %j as it is', keptRaw);
  it('the first fence the item ends while open is escaped (control)', () => {
    expect(losers('</pre>\n- a\n  ~~~\nx')).toEqual([]);
    expect(neutraliseBodyEnd('</pre>\n- a\n  ~~~\nx')).toBe('</pre>\n- a\n  &#126;&#126;&#126;\nx');
  });
});
