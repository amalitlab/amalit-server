/**
 * #9721 item 1 (cor:spc:030:02 (b), Victor's FIT https://github.com/amalitlab/amalit-server/issues/9721#issuecomment-8266122306): a line that ends a
 * list item also ends the fence that item holds, at EVERY level of a nested list, not only the innermost.
 *
 * In these bodies an inner item holds the first fence. A less indented fence run ends the inner item and its fence and opens a fence in the outer
 * item; a column-0 run then ends the outer item and that fence and opens a top-level one. `topFenceOpenPastItems` modelled items one level deep and
 * gave no answer for a nested marker, so the pass fell back to the plain walk, took the outer item's fence for open and appended a closer for it:
 * that closer opened a new fence, which took the anchor in all three readers.
 */
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { READERS, lives, losers } from '../../test/specDocumentDifferential.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const pass = (body: string) => neutraliseBodyEnd(body, () => undefined);
const mirror = (body: string) => reference.neutraliseBodyEnd(body, () => undefined);

/** The three bodies of the FIT: all three readers keep the anchor as written, so the pass must append nothing. */
const KEPT: Array<[string, string]> = [
  ['a tilde fence in a bullet item, ended by a backtick run in the outer item', '- b\n  - d\n    ~~~\n   ```\n~~~\n~~~~'],
  ['a backtick fence in an ordered item, ended by a tilde run in the outer item', '- b\n  1. d\n     ```\n  ~~~\n ~~~\n~~~~'],
  ['backtick fences at every level', '- b\n  - d\n    ```\n  ```\n ```\n```'],
];

/** The FIT's lost-as-written body: the last fence really is open (a top-level `~~~`). The pass appended three backticks, which close nothing; `~~~` does. */
const LOST = '- b\n  - d\n    ~~~\n   ```\n~~~';

/**
 * The walk's two item readings (`liveInItemReading`): a line that cuts an inner item's fence and still reaches the outer item's content column is the outer
 * item's line. Without that, the reading without `endOnCut` keeps the inner item open (body 1), and the `endOnCut` reading ends every item (body 2).
 */
const MORE_KEPT: Array<[string, string]> = [
  ['a cut at four columns, inside the outer ordered item (the reading without endOnCut)', '1. b\n   1. d\n      ~~~\n    ~~~\n   ```\n ~~~\n~~~~'],
  ['the outer item\'s fence ended by a heading (the endOnCut reading)', '- b\n  - d\n    ~~~\n  ```\n# h\n~~~\n~~~~'],
  ['the outer item\'s fence ended by a thematic break (the endOnCut reading)', '- b\n  - d\n    ~~~\n  ```\n---\n~~~\n~~~~'],
];

/** `topFenceOpenPastItems` holds the OUTERMOST item a plain line ended (marked may read on in it): a run at the outer item's column is then no certain answer. */
const HELD: Array<[string, string]> = [
  ['a backtick fence, then a tilde run at the outer column', '- b\n  - d\n    ```\nx\n  ~~~'],
  ['a four-backtick fence, then a backtick run at the outer column', '- b\n  - d\n    ````\nx\n  ```'],
];

/**
 * Lost as written, saved by the pass: a cut that reaches the outer item's column in the reading WITHOUT `endOnCut`. Without that rule the reading keeps the
 * inner item open, finds the anchor live as written, and the pass leaves the body lost.
 */
const CLOSED_AFTER_CUT: Array<[string, string, string]> = [
  ['a four-backtick fence in an ordered item, cut by a tilde run inside the outer item', '1. b\n   1. d\n      ````\n    ~~~\n   ~~~\n ~~~', '\n~~~'],
  ['a paragraph line, then a fence in the inner item, cut by a paragraph line in the outer item', '- b\n  - d\n    x\n    ```\n  x\n   ```\n````', '\n````'],
];

describe('#9721 a nested item\'s fence ends with the item, at every level', () => {
  describe.each(KEPT)('%s', (_name, body) => {
    it.each(READERS)('%s keeps the anchor as written', (reader) => {
      expect(lives(body, reader)).toBe(true);
    });

    it('the pass leaves it byte for byte, and the mirror agrees', () => {
      expect(pass(body)).toBe(body);
      expect(mirror(body)).toBe(body);
    });
  });

  describe('the lost-as-written body is closed with ~~~', () => {
    it.each(READERS)('%s loses the anchor as written', (reader) => {
      expect(lives(LOST, reader)).toBe(false);
    });

    it('the pass appends ~~~ (not three backticks), and the mirror agrees', () => {
      expect(pass(LOST)).toBe(`${LOST}\n~~~`);
      expect(mirror(LOST)).toBe(`${LOST}\n~~~`);
    });

    it.each(READERS)('%s keeps the anchor after the pass', (reader) => {
      expect(lives(pass(LOST), reader)).toBe(true);
    });
  });

  // From the old-against-new run on nested bodies (each guard of the fix has a row that is red without it).
  describe.each(MORE_KEPT)('kept as written, %s', (_name, body) => {
    it.each(READERS)('%s keeps the anchor as written', (reader) => {
      expect(lives(body, reader)).toBe(true);
    });

    it('the pass leaves it byte for byte, and the mirror agrees', () => {
      expect(pass(body)).toBe(body);
      expect(mirror(body)).toBe(body);
    });
  });

  it.each(HELD)('marked may hold the outer item past a plain line, %s: no answer, so the pass leaves it as main does', (_name, body) => {
    expect(losers(body)).toEqual(['commonmark.js', 'markdown-it']);
    expect(pass(body)).toBe(body);
    expect(mirror(body)).toBe(body);
  });

  it.each(CLOSED_AFTER_CUT)('lost as written, %s: the pass closes it and every reader keeps the anchor', (_name, body, closer) => {
    expect(losers(body)).toEqual(READERS);
    expect(pass(body)).toBe(`${body}${closer}`);
    expect(mirror(body)).toBe(`${body}${closer}`);
    expect(losers(pass(body))).toEqual([]);
    expect(pass(pass(body))).toBe(pass(body));
  });

  // BLIND F1 at 111888cb (Jimmy): a tilde fence opened in the outer item, left of the inner item's content column, ends the inner items, so the later
  // lines are read from the outer item's column: the inner `````-run is that fence's content, `~~~~` closes it, and the `<!--` after it is live. The head
  // read the `````-run as a fence of the inner item and left the body lost; the pass now escapes the opener, as it does for any live one.
  it('lost as written, a tilde fence in the outer item left of the inner item\'s content: the pass escapes the live opener (BLIND F1)', () => {
    const body = '* a\n  1) b\n    ~~~ x\n        `````\n    ~~~~\n    <!--\n        `````';
    expect(losers(body)).toEqual(READERS);
    expect(pass(body)).toBe(body.replace('<!--', '&lt;!--'));
    expect(mirror(body)).toBe(pass(body));
    expect(losers(pass(body))).toEqual([]);
    expect(pass(pass(body))).toBe(pass(body));
  });

  // An empty item (a bare marker) indented to an open item's content is nested in it; the walk takes it for one now, so the fence under it is read from
  // the outer item's column once a line ends it. Lost as written; main escaped the live opener, the head before this row left the body lost.
  it('lost as written, a fence under an empty nested item: the pass escapes the live opener', () => {
    const body = '1) a\n   - b\n    -\n     ```\n    ````\n    <!--\n    ```';
    expect(losers(body)).toEqual(READERS);
    expect(pass(body)).toBe(body.replace('<!--', '&lt;!--'));
    expect(mirror(body)).toBe(pass(body));
    expect(losers(pass(body))).toEqual([]);
  });

  // A bare `-` right under an item's paragraph line, at its content column, is a setext underline (and an empty item cannot interrupt a paragraph):
  // it opens no item, so the fence below is the outer item's.
  it('lost as written, a bare marker that underlines the item\'s paragraph: no empty item, the pass escapes the live opener', () => {
    const body = '1) a\n   -\n     ```\n   ```\n   <!--';
    expect(losers(body)).toEqual(READERS);
    expect(pass(body)).toBe(body.replace('<!--', '&lt;!--'));
    expect(mirror(body)).toBe(pass(body));
    expect(losers(pass(body))).toEqual([]);
  });

  // Victor's acceptance 3 (https://github.com/amalitlab/amalit-server/pull/9889#issuecomment-8273665991): marked keeps these as written. A fence run four
  // or more columns into an item after a nested item is no certain answer in topFenceOpenPastItems, so the pass leaves them, as main does. A closer here
  // saved commonmark.js and markdown-it and cost marked the anchor.
  it.each([
    ['a sibling list at column 1 after a nested item', '1) a\n   - b\n - c\n        ~~~~\nx\n   ```\n`````\n  '],
    ['a sibling list at column 1 after two nested items at four columns', '1) a\n    - b\n    - b\n - c\n       ~~~~\n x\n   ```\n`````'],
  ])('kept by marked as written, %s: the pass leaves the body as it is', (_name, body) => {
    expect(losers(body)).toEqual(['commonmark.js', 'markdown-it']);
    expect(pass(body)).toBe(body);
    expect(mirror(body)).toBe(body);
  });

  // Known limits (#9960, Victor's acceptance 3): lost as written in every reader, saved by main's pass, left lost by this one. The walk sees no marker
  // past three columns of indent and no HTML start on an item's continuation line, so it reads these bodies otherwise than the readers do. No reader
  // that keeps the anchor as written loses it here; the rows pin the current output so that #9960 sees what changes.
  it.each<[string, string, string[]]>([
    ['a continuation line, then a column-0 comment opener (main saved commonmark.js and markdown-it)', '1. a\n   - b\n       x\n<!--\n      ````\n   ~~~\n````', ['marked']],
    ['a continuation line, then a comment opener at column 1 (main saved commonmark.js and markdown-it)', '- a\n   - b\n        x\n <!--\n     ```\n  ~~~ x\n ~~~~', ['marked']],
    ['a sibling item at four columns (main saved all three)', '1) a\n   - b\n    - b\n     ```\n \n    ````\n        `````\n    <!--\n      ``` x', READERS],
    ['an ordered item at four columns, then tags on continuation lines (main saved all three)', '1. a\n   - b\n    1) b\n        ````\n   <!--\n    <div>\n     ``` x\n     <!--\n    ````', ['commonmark.js', 'markdown-it']],
  ])('known limit (#9960), lost as written: %s', (_name, body, lostAfter) => {
    expect(losers(body)).toEqual(READERS);
    expect(losers(pass(body))).toEqual(lostAfter);
    expect(mirror(body)).toBe(pass(body));
  });

  it('a second pass changes nothing', () => {
    for (const body of [...KEPT.map(([, b]) => b), ...MORE_KEPT.map(([, b]) => b), LOST]) expect(pass(pass(body))).toBe(pass(body));
  });

  it('control: a one-level item fence ended by a column-0 run is still closed (#9514)', () => {
    const body = '- i\n  ```\n~~~';
    expect(losers(pass(body))).toEqual([]);
    expect(mirror(body)).toBe(pass(body));
  });
});
