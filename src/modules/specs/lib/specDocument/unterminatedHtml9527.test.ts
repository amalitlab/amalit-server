/**
 * #9527 (cor:spc:030:02 (b)): a fence opened at column 0 under a heading or a rule, with a list marker as its content, was left open.
 *
 * `outerFenceOpenAtEnd` answered 'cannot-tell' for the heading or rule line above the fence (it reads plain prose only), so the walk of list
 * containers judged the fence instead, read the marker inside the fence as an item and gave up: the body was returned unchanged, and the next
 * part's anchor was swallowed by the open fence in all three readers. Without the line above the fence the same body was closed.
 *
 * Each body goes through `neutraliseBodyEnd`; the oracle is the committed differential helper's (three Markdown readers, then linkedom and parse5).
 */
import { describe, expect, it } from 'vitest';
import { losers } from '../../test/specDocumentDifferential.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const ALL = ['commonmark.js', 'markdown-it', 'marked'];

describe('#9527: a list marker inside an open fence, after a heading or a rule', () => {
  // Victor's check (spec FIT): one closing line that matches the open fence keeps the anchor in all three readers.
  it.each([
    ['# h\n~~~\n- a\n\n  ```', '# h\n~~~\n- a\n\n  ```\n~~~'],
    ['---\n~~~\n- b\n    ~~~', '---\n~~~\n- b\n    ~~~\n~~~'],
    ['# h\n```\n- b\np\n  ~~~', '# h\n```\n- b\np\n  ~~~\n```'],
  ])('%j: lost in all three readers as authored, closed by the matching run, kept', (body, expected) => {
    expect(losers(body)).toEqual(ALL);
    expect(neutraliseBodyEnd(body)).toBe(expected);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
    expect(neutraliseBodyEnd(neutraliseBodyEnd(body))).toBe(expected);
  });

  // The neighbour main already closes (the same fence with nothing above it): its exact output stays.
  it('the neighbour without a line above the fence keeps main\'s exact output', () => {
    expect(neutraliseBodyEnd('~~~\n- a\n\n  ```')).toBe('~~~\n- a\n\n  ```\n~~~');
    expect(losers(neutraliseBodyEnd('~~~\n- a\n\n  ```'))).toEqual([]);
  });
});
