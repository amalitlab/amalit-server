/**
 * #6416 and #6417 (cor:spc:030:02, option (b)): a fence left open at a body's end swallows the server's next anchor.
 *
 * - #6416: an item that starts with a blank line and has a blank line next is empty and ends there (CommonMark 5.2), so a fence below it is
 *   at the top level. `lastFenceInContainer` read it as inside the item and added no closer.
 * - #6417: a fence line after a list marker made `lastFenceInContainer` answer "in a container" whatever the nearest item was. Where the earlier
 *   fence is closed above the item the last fence follows, the answer is the item's own.
 *
 * Each body goes through `neutraliseBodyEnd`; the oracle is the committed differential helper's (three Markdown readers, then linkedom and parse5).
 */
import { describe, expect, it } from 'vitest';
import { losers } from '../../test/specDocumentDifferential.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const ALL = ['commonmark.js', 'markdown-it', 'marked'];

describe('#6416: a fence after an empty list item and a blank line', () => {
  it.each([
    '-\n\n  ~~~', '-\n\n  ```', '- \n\n  ~~~', '*\n\n  ~~~', '-\n\n   ~~~', '1.\n\n   ~~~', '- b\n-\n\n  ~~~', '-\n\n  ```js\ncode',
  ])('%j: lost in all three readers as authored, kept after the pass', (body) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it.each(['-\n\n ~~~', '-\n\n~~~'])('%j: already closed by main (control): kept', (body) => {
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  it.each(['-\n  ~~~', '- a\n\n  ~~~', '- a\n  ~~~', '- a\n  -\n\n  ~~~'])('%j: a fence a list item really holds stays byte for byte', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6417: a fence after a list, with an earlier fence after a list marker', () => {
  it.each([
    '- x\n\n```\ny\n```\n\n- a\n ~~~',
    '- Run:\n  ```\n  npm test\n  ```\n- Note\n ~~~',
  ])('%j: lost in all three readers as authored, kept after the pass', (body) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it.each([
    '- a\n  ```\n  code\n    ```\n\n ```\n x\n ```',
    '- a\n  ```\n10.  b\n    ```',
  ])('%j: control, byte for byte (a closer here would open a fence)', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
