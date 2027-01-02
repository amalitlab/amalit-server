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

  it.each([['-\n\n ~~~', '-\n\n ~~~\n~~~'], ['-\n\n~~~', '-\n\n~~~\n~~~']])('%j: already closed by main (control): exact output, kept', (body, expected) => {
    expect(neutraliseBodyEnd(body)).toBe(expected);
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

describe('#6713 review: exact output, CRLF and parent-green preservation', () => {
  it('exact output: the closer is appended on its own line', () => {
    expect(neutraliseBodyEnd('-\n\n  ~~~')).toBe('-\n\n  ~~~\n~~~');
    expect(neutraliseBodyEnd('- x\n\n```\ny\n```\n\n- a\n ~~~')).toBe('- x\n\n```\ny\n```\n\n- a\n ~~~\n~~~');
  });

  // The fence scan read a line ending in \r as a fence line and then failed to match its run (QA at e9955c67: a TypeError).
  it.each([
    '- Run:\r\n  ```\r\n  command\r\n  ```\r\n- note\r\n ~~~',
    '-\r\n\r\n  ~~~',
  ])('%j: CRLF does not throw, keeps the anchor and is idempotent', (body) => {
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  // Parent-green (LOCAL at e9955c67): an indented code line is no earlier fence, so the closer the parent added stays.
  it('an indented code line above the list is no earlier fence', () => {
    const body = '    ~~~\n- a\n-\n1. a\n  ```';
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  // The indented code line must not pair with the list's own fence below it.
  it('an indented code run above the list does not pair with a later list fence', () => {
    const out = neutraliseBodyEnd('    ```\n- a\n  ```\n  x\n  ```\n- b\n ~~~');
    expect(losers(out)).toEqual([]);
  });

  // A fence at column 0 is top level, so the marker lines after it are its code (the walk's answer, as before): the closer stays.
  it.each(['```\n1. a\n ~~~', '```\n- b\n ~~~\n1. a\n- a'])('%j: a top-level fence above the item keeps the closer main added', (body) => {
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  // An empty-looking marker line inside a fence a list item holds is code: the empty-item rule does not apply, the answer stays conservative (as on main).
  it('an empty marker line inside a list fence keeps the conservative answer', () => {
    // #9975: the models read the body (the item's fence is its own, the `-` is code in it) and close the run that is left open at the end, in both families.
    expect(neutraliseBodyEnd('- a\n  ```\n-\n\n  ~~~')).toBe('- a\n  ```\n-\n\n  ~~~\n~~~');
  });

  // An empty-looking marker line inside an open top-level fence is code, not an item: the open fence gets its closer.
  it('an empty marker line inside an open fence does not open the empty-item rule', () => {
    expect(neutraliseBodyEnd('```\n-\n\n  ~~~')).toBe('```\n-\n\n  ~~~\n```');
  });

  // A run indented four or more past the opener is code, not its closer: the answer stays the conservative one.
  // #7593: the item's fence (two spaces) ends with the item, so the run after it opens a fence of its own: the anchor was lost in all three readers, and is kept now.
  it('an over-indented run is not a closer', () => {
    const body = '- a\n  ```\n      ```\n- b\n ~~~';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  // QA delta at d3c8cce1: main kept this anchor (its marker regex missed `-\r`, so its fallback did not fire). The new checks only relax the fallback.
  it('a CRLF body main kept stays kept', () => {
    const body = '  -\r\n    ```\r\ntext\r\n  - a\r\n  ```\r\n\r\n- a';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n\`\`\``);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  // BLIND delta: fences a list item closed correctly keep their bytes when nothing is open at the end.
  it.each([
    '- Run:\n  ```\n  npm test\n  ```\n- Note',
    '- a\n  ```\n  x\n  ```\n\n- b\n  ```\n  y\n  ```',
  ])('%j: a closed fence is left as written', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // BLIND delta: a run further in than the opener is not taken as its closer (the container's bound is unknown), so the answer stays conservative.
  it('a closer further in than its opener is not trusted', () => {
    const body = '- a\n  ```\n     ```\n- b\n ~~~';
    // #7593: the anchor was lost in all three readers; the pass now closes the fence the run after the item opens.
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  // BLIND delta at 2309f7bd: a genuine final closer after each original boundary (empty item and blank line; a run further in than the opener):
  // nothing is open at the end, so nothing is added and the anchor stays.
  it.each([
    '-\n\n  ~~~\ncode\n~~~',
    '-\n\n  ~~~\n  ~~~',
    '- a\n  ```\n     ```\n  ```',
  ])('%j: a fence closed at the end is left as written and keeps the anchor', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });

  // BLIND delta at 9fd12ba0: an empty-looking marker line INSIDE a correctly closed fence is code: nothing is added and the anchor stays.
  it.each([
    '```\n-\n\n  ~~~\n```',
    '~~~\n-\n\n  ```\n~~~',
    '- a\n  ```\n  -\n\n  ```',
  ])('%j: an empty marker line inside a closed fence is left as written and keeps the anchor', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });
});
