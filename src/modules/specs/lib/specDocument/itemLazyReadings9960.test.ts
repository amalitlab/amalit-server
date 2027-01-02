/**
 * #9960 slice 1 (cor:spc:030:02 (b); Victor's spec note https://github.com/amalitlab/amalit-server/issues/9960#issuecomment-8276149937 and Xenophon's
 * gate https://github.com/amalitlab/amalit-server/issues/9960#issuecomment-8276562862): a body that a reader keeps the anchor in as written must not lose
 * it because of the pass.
 *
 * In these bodies a plain line stands left of a list item's content column, and CommonMark and marked take it differently. CommonMark reads it on
 * lazily in the item's paragraph where marked ends the item (the line above it is four or more columns into the item: marked's list loop takes no
 * lazy line after it), or CommonMark ends the item (a fence holds the item, so no paragraph is open) where marked takes the line in lazily. The fence
 * runs after that line then pair differently in the two readers, and a closer chosen for one opened a fence in the other. Where a closer costs the
 * anchor in a reading that keeps it as written, the pass now leaves the body as written, as #9889 does for the nested form; a body lost as written in
 * that reading keeps its closer.
 */
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { READERS, lives } from '../../test/specDocumentDifferential.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const pass = (body: string) => neutraliseBodyEnd(body, () => undefined);
const mirror = (body: string) => reference.neutraliseBodyEnd(body, () => undefined);
type Reader = 'commonmark.js' | 'markdown-it' | 'marked';

/**
 * Kept as written in the listed readers and lost after main's closer in one of them: the pass leaves each byte for byte. `keeps` is the readers that
 * keep the anchor as written (and so after the pass); the others lose it as written and still do (the rule allows that: the pass cannot be sure
 * which closer serves them without costing a reader that keeps it).
 */
const AS_WRITTEN: Array<[string, string, Reader[]]> = [
  // Xenophon's gate, slice 1 (a): the one-level form. CommonMark reads `x` on in the item's paragraph and opens the top-level fence at the last
  // line; marked ends the item at `x` (the line above is four columns into the item), so its fences pair and nothing is open. Main appended three
  // backticks, which opened a fence in marked.
  ['the one-level form: marked ends the item at a line CommonMark reads on lazily', '- c\n      ~~~\nx\n  ```\n```', ['marked']],
  // Xenophon's gate, slice 1 (b): Clark's QA shape at 111888cb. CommonMark ends both items at `x` (the inner item holds a fence); marked takes `x`
  // and the indented run into the outer item, and closes its top-level fence on the last line.
  ['Clark\'s shape: an inner fence, a bare line at column 0, then runs of three backticks', '- b\n  - d\n    ~~~\nx\n  ```\n```\n```', ['marked']],
  ['an indented line four columns into the item, then a lazy line, then a tilde fence at the item\'s column', '* c\n      x\nx\n  ~~~\n~~~', ['marked']],
  ['an indented fence-looking line, a lazy paragraph line, then a tilde fence', '* c\n      ```\np\n  ~~~\n~~~', ['marked']],
  ['two lazy lines, then a fence in the item and one after a blank line', '- c\n      x\nx\nx\n  ```\n\n```', ['marked']],
  // The other direction: marked takes the line into the item's fence, CommonMark ends the item and pairs the later runs; main's closer was marked's.
  ['a backtick fence in the item, a lazy line marked keeps in it, then tilde runs', '* c\n  ```\n    x\nx y\n  ~~~\n~~~~', ['commonmark.js', 'markdown-it']],
  ['a tilde fence in the item, a lazy line, then a backtick fence CommonMark pairs at the item\'s column', '* c\n  ~~~\n    ```\np\n  ```\np\n````', ['commonmark.js', 'markdown-it']],
];

/** A disputed line stands in the body, but the closer costs no reading that keeps the anchor: it stays, as main writes it. */
const CLOSER_STAYS: Array<[string, string, string]> = [
  ['a lazy line after an inner fence, then a fence both readers leave open', '- b\n  - d\n    ```\n  x\nx\n   ```\n~~~~', '\n~~~~'],
  // Victor's ruling on the trade (#10098, issuecomment-8299087663): a plain line at or right of the outer item's content column and left of the
  // nested item's keeps main's closer, which saves every reader in these bodies (row 3 of the trade: main saved all three, the head none).
  ['Victor\'s row 3, a line between the two items\' columns after the inner fence', '- b\n  - d\n    ~~~~\n   x\np\n  ````\n````', '\n````'],
  ['Victor\'s row 3, a line between the two items\' columns after the inner item\'s paragraph', '- b\n  1. d\n      x\n   p\n     ````\n   ```\n```', '\n```'],
];

describe('#9960 slice 1: where CommonMark and marked read an item\'s lazy line differently, the pass does not cost a reader the anchor', () => {
  describe.each(AS_WRITTEN)('%s', (_name, body, keeps) => {
    it.each(READERS)('%s as written', (reader) => {
      expect(lives(body, reader)).toBe((keeps as string[]).includes(reader));
    });

    it('the pass leaves it byte for byte, and the mirror agrees', () => {
      expect(pass(body)).toBe(body);
      expect(mirror(body)).toBe(body);
    });
  });

  describe.each(CLOSER_STAYS)('%s', (_name, body, append) => {
    it.each(READERS)('%s loses the anchor as written', (reader) => {
      expect(lives(body, reader)).toBe(false);
    });

    it('the closer stays, the mirror agrees, and a second pass writes nothing', () => {
      expect(pass(body)).toBe(`${body}${append}`);
      expect(mirror(body)).toBe(`${body}${append}`);
      expect(pass(pass(body))).toBe(pass(body));
    });

    it.each(READERS)('%s keeps the anchor after the pass', (reader) => {
      expect(lives(pass(body), reader)).toBe(true);
    });
  });
});

/**
 * #10174 (LOCAL F2 and BLIND F1 on #10098): a body the pass returns byte for byte as main did. The first of the four bodies of #10098's row-3
 * block that the head costs marked (marked keeps the anchor as written, and loses it after main's closer as it does today; CommonMark and
 * markdown-it lose it as written and keep it after). No row pinned one: each row above stays as written or keeps main's closer for a body all three
 * readers lose. The pass must not write to it: a change that rewrites or drops main's closer turns this red. Slice 2's input, not a fix.
 */
describe('#10174: a body the pass returns as main did (slice 2\'s), each reader asserted', () => {
  const body = '- b\n  1. d\n    x\n     ```\nx\n   ```\n~~~~\n   ```\n~~~~';
  const mains = `${body}\n~~~~`;
  const keptAsWritten: string[] = ['marked'];
  const keptAfter: string[] = ['commonmark.js', 'markdown-it'];

  it.each(READERS)('%s as written', (reader) => {
    expect(lives(body, reader)).toBe(keptAsWritten.includes(reader));
  });

  it('the pass writes main\'s closer and nothing else, the mirror agrees, and a second pass writes nothing', () => {
    expect(pass(body)).toBe(mains);
    expect(mirror(body)).toBe(mains);
    expect(pass(mains)).toBe(mains);
  });

  it.each(READERS)('%s after the pass', (reader) => {
    expect(lives(pass(body), reader)).toBe(keptAfter.includes(reader));
  });
});

// Andi's F1 on #9889 (LOCAL delta at aeb35e41): the item reading takes a bare marker for an empty nested item only at most three columns past the
// content column of an open item (`lineCols - … <= 3`); four or more in, it is that item's code. Without the limit `       1.` below (five past the
// inner item's column) is read as an item, the comment opener's line then leaves that item, and the pass leaves the opener as written: every reader
// loses the anchor. With it, the opener is escaped and every reader keeps it.
describe('#9889 F1: a bare marker four or more columns past an item\'s content is no empty item', () => {
  const body = '- a\n  - b\n    *\n   ````\n    ````\n       1.\n     <!--';
  const out = '- a\n  - b\n    *\n   ````\n    ````\n       1.\n     &lt;!--';

  it.each(READERS)('%s loses the anchor as written', (reader) => {
    expect(lives(body, reader)).toBe(false);
  });

  it('the pass escapes the comment opener, the mirror agrees, and a second pass writes nothing', () => {
    expect(pass(body)).toBe(out);
    expect(mirror(body)).toBe(out);
    expect(pass(out)).toBe(out);
  });

  it.each(READERS)('%s keeps the anchor after the pass', (reader) => {
    expect(lives(out, reader)).toBe(true);
  });
});
