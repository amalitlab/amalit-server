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
import { neutraliseBodyEnd, outerFenceOpenAtEnd } from './unterminatedHtml.js';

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

// A body from the generated corpus (seed 88): marked reads the line ` `````~` as a closer, so the closer written for the open fence would open one
// there and take the anchor, where marked keeps it today. Under a heading the pass keeps the answer it had (unchanged); #7708 handles the closer's trailer.
describe('#9527: a trailer of the other fence character under a heading (#9682: the fence only CommonMark and markdown-it hold open is closed)', () => {
  it.each([
    '# h\n````  \n `````~\n- i\n  ```\n  ~~~',
    '---\n````  \n `````~\n- i\n  ```\n  ~~~',
  ])('%j gets `Gx`, then `G`: all three readers keep the anchor', (body) => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(`${body}\n\`\`\`\`x\n\`\`\`\``);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// Direct pins on each guard of the new line rule (a mutant of each is red without the generated corpus).
describe('#9527: outerFenceOpenAtEnd skips a heading or a rule only where it is one', () => {
  it.each(['# h\n~~~\n- a', '###### h\n~~~\n- a', '#\n~~~\n- a', '---\n~~~\n- a', '   ---\n~~~\n- a', '***\n~~~\n- a', '___ \n~~~\n- a', '----\n~~~\n- a'])(
    '%j: open', (body) => {
      expect(outerFenceOpenAtEnd(body)).toBe('open');
    });
  it.each(['#x\n~~~\n- a', '####### h\n~~~\n- a', '--\n~~~\n- a', '    ---\n~~~\n- a', '- - -\n~~~\n- a', '--- x\n~~~\n- a', '*** x\n~~~\n- a', '___ x\n~~~\n- a'])('%j: not read as a heading or a rule, cannot tell', (body) => {
    expect(outerFenceOpenAtEnd(body)).toBe('cannot-tell');
  });
  it('main\'s pass before #7376 (legacy) keeps its answer', () => {
    expect(outerFenceOpenAtEnd('# h\n~~~\n- a', true)).toBe('cannot-tell');
  });
  it.each(['# h\n````  \n `````~\n- i\n  ```\n  ~~~', '---\n~~~\n ~~~~`\n- i\n'])('%j: a closer with the other fence character as a trailer, cannot tell', (body) => {
    expect(outerFenceOpenAtEnd(body)).toBe('cannot-tell');
  });
});
