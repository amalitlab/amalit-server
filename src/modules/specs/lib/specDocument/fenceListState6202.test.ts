/** #6202 and #6204: list state must not swallow a later body-end fence and the next anchor. */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: source => html.render(parser.parse(source)),
  markdownIt: source => md.render(source),
  marked: source => marked.parse(source, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string) => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);
const all = ['commonmark', 'markdownIt', 'marked'];

describe('#6202 one-space fence after list', () => {
  it.each(['- a\n ~~~', '- a\n ```', '- a\n\n ~~~', '- a\n\n ```', '-\ta\n ~~~'])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('counts tab-expanded list padding when deciding whether a fence is outside', () => {
    const body = '-\ta\n   ~~~';
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each(['- a\n  ~~~', '- a\n   ~~~', '- a\n  ```', '- a\n   ```', '-     a\n  ~~~'])('safe in-list fence stays byte-for-byte: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([
    '* a\n ~~~', '+ a\n ```', '1. a\n  ~~~', '12. a\n   ```',
    '  - a\n   ~~~', '-    a\n   ~~~', '-\ta\n   ```',
    '123456789. a\n ~~~', '- - -\n ~~~', '* * *\n ~~~',
    '- a\n  - b\n  - c\n ~~~',
  ])('keeps the anchor when the fence is outside the item column: %j', body => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('keeps the existing closer for a ten-digit non-list marker', () => {
    const body = '1234567890. a\n ~~~';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    '* a\n  ~~~', '+ a\n  ```', '1. a\n   ~~~', '12. a\n    ```',
    '-    a\n     ~~~', '-     a\n  ~~~', '-   \n  ~~~', '- a\n\t~~~', '-\ta\n\t~~~',
  ])('preserves a safe fence in the item column: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([['- a\n~~~', '- a\n~~~\n~~~'], ['a\n ~~~', 'a\n ~~~\n~~~'], ['</textarea>\n- a\n ~~~', '</textarea>\n- a\n &#126;&#126;&#126;']])('already-neutralised control stays live: %j', (body, expected) => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
  });
  it('also closes the #6029 blank-line variant', () => {
    const body = '</textarea>\n- a\n\n ~~~';
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('the once-held #6024 heading variant is neutralised', () => {
    const body = '</textarea>\n- a\n# h\n  ~~~';
    expect(neutraliseBodyEnd(body)).not.toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    '- a\n  - b\n  ```\n  code',
    '- a\n  1. b\n  ```\n  code',
    '- a\n  - b\n\n  ```\n  code',
    '-   \n  ```\n  code',
  ])('keeps an enclosing or blank-first-line list fence unchanged: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('preserves closed fences across a list and a following fence pair', () => {
    const body = '- a\n  ```\n  code\n    ```\n\n ```\n x\n ```';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('preserves a dedented ordered item after a list-contained fence', () => {
    const body = '- a\n  ```\n10.  b\n    ```';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each(['```\nx\n```\n- a\n ~~~', '```\nx\n```\n\n- a\n ~~~'])('keeps the anchor after a closed unrelated earlier fence: %j', body => {
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #6426 (1), #6029's first control: a column-0 fence after a blank line ends the list, so it is the open body-end fence.
  it('#6426: closes a column-0 fence after a blank line following a list item (#6029 control)', () => {
    const body = '</textarea>\n- a\n\n~~~';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #6426 (2), #6029's second control: a fence in the item column after a blank line is inside the item and safe.
  it('#6426: leaves an in-item fence after a blank line byte for byte (#6029 control)', () => {
    const body = '</textarea>\n\n- a\n\n  ~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #6426 (3): the sibling-skip guard in lastFenceInContainer. Without it the second item is taken as enclosing
  // the fence, the body comes back unchanged, and all three readers lose the anchor.
  it('#6426: a sibling item cannot enclose a fence in a later item (sibling-skip guard)', () => {
    const body = ' - a\n -  b\n   ~~~';
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

// #6024: a line that ends a list item in marked (one starting with `#`, `>` or a thematic break, below the item's content column) leaves a
// later fence outside the item, so marked holds it open over the next anchor. `losers(body)` pins the readers' current behaviour on purpose:
// it shows the body really loses the anchor without the pass (a reader upgrade that changes it is worth a look, not a regression).
describe('#6024 a line that ends the list item before the fence', () => {
  it.each([
    '- a\n# h\n  ~~~',
    '- a\n## heading\n  ~~~',
    '- a\n#\n  ~~~',
    '- a\n # heading\n  ~~~',
    '- a\n#x\n  ~~~',
    '- a\r\n# h\r\n  ~~~',
    '1. a\n# h\n   ~~~',
    '1. a\n  # h\n   ~~~',
    '- a\n***\n  ~~~',
    '- a\n---\n  ~~~',
    '- a\n___\n  ~~~',
    '- a\n- - -\n  ~~~',
    '- a\n * * *\n  ~~~',
    '- a\n***\r\n  ~~~',
    '- a\n> q\n  ~~~',
    '- a\n>\n  ~~~',
    '- a\n  ***\n ~~~',
    '- a\n  - b\n# h\n  ~~~',
    '- a\n  - b\n***\n  ~~~',
    '- a\n  - b\n> q\n  ~~~',
    '- a\n  - b\n  # h\n ~~~',
    // Charles's QA delta at d4fa9c72: a marker with nothing after it cannot start an item under a paragraph line (the `</textarea>`
    // line is one), so marked reads `-` as a setext underline, and an ordered marker other than 1 as paragraph text: no item is open.
    '-\n  - b\n  #\n  ~~~',
    '- \n  - b\n  # h\n  ~~~',
    '-\n  - b\n  ***\n  ~~~',
    '-\n  ~~~',
    '2. a\n   - b\n   # h\n   ~~~',
    '2) a\n   - b\n   # h\n   ~~~',
    // Bradley's BLIND delta at c6db935a (D1): `#x` and `#######` end the item in marked but are paragraph text, not a heading, so a bare
    // `-` after them is a setext underline and `2.` continues the paragraph.
    '- a\n#x\n-\n  ~~~',
    '- a\n#x\n2. b\n   ~~~',
    '- a\n#######\n-\n  ~~~',
    // Charles's QA delta at c6db935a (P2-1): marked lets only a literal `1.` interrupt a paragraph, `#` four columns in is no heading, and an
    // item whose line before is blank or whose marker line is empty takes no lazy line: a line indented less than its content ends it.
    '01. a\n*\n  2. b\n  ~~~',
    '    #\n*\n  2. b\n  ~~~',
    '#\n-\n|a|\n  -\n  ~~~',
    '+ a\n-\n=\n  -\n  ~~~',
    '01. a\n-\ntext\n  -\n  ~~~',
    // Charles's QA delta at 85f590d3: after a `#` line inside an item marked takes no lazy line either, so an unindented line ends the item.
    '- a\n  #\ntext\n  -\n  ~~~',
    '- a\n  #\n|a|\n  -\n  ~~~',
    '- a\n  # h\ntext\n  -\n  ~~~',
    '- a\n  2. b\n  #\n=\n  ~~~',
    '- a\n  #\n====\n  2. b\n  ~~~',
    // Charles's QA delta at 3ac421a4: a fence inside an item ends with the item, and an unclosed fence after the item takes the anchor.
    '- a\n  ```\n~~~',
    '- a\n  2. b\n  ```\n~~~',
    '* a\n   - - -\n  ```\n~~~',
    '- * -\n  -\n  ```\n~~~',
    '- a\n  ```\nx\n~~~',
    '- a\n  ```\n  <b>\n~~~',
    '- a\n  - b\n    ```\n~~~',
    '- a\n  ```\ntext\n-\n  ~~~',
    // Bradley's BLIND delta at 3ac421a4 (D11): an indented-code or thematic-break line inside an item takes no lazy line either.
    '- a\n      code\ntext\n-\n  ~~~',
    '- a\n  ***\ntext\n-\n  ~~~',
    '- a\n  - - -\ntext\n-\n  ~~~',
    // Charles's QA delta at dc8e6e16: a paragraph that starts a block may be a setext heading's text in marked, which takes `_ _ _` or `***`
    // as one more line, so `*` and `  -` below open no item and the fence is outside any.
    ' * * *\n|a|\n_ _ _\n*\n  -\n  ```',
    '- * * *\n|a|\n_ _ _\n*\n  -\n  ```',
  ])('neutralises %j so the next anchor survives in every reader', tail => {
    const body = `</textarea>\n${tail}`;
    expect(losers(body)).toEqual(['marked']);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    '- a\nx\n  ~~~',
    '- a\n  # h\n  ~~~',
    '- a\n  ***\n  ~~~',
    '- a\n  > q\n  ~~~',
    '- a\n***\n    ~~~',
    '- a\n  - b\n  # h\n  ~~~',
    '- a\n  - b\n  # h\n   ~~~',
    '- a\n  - b\n  ***\n  ~~~',
    '- a\n  - b\n  > q\n  ~~~',
    '- a\n    - b\n    # h\n    ~~~',
    // Where a bare or ordered marker does open an item: a sibling of an open item, after a heading, after a blank line, or `1.`.
    '- a\n-\n  - b\n  # h\n  ~~~',
    '- a\n\n-\n  - b\n  # h\n  ~~~',
    'x\n\n-\n  - b\n  # h\n  ~~~',
    '# t\n-\n  - b\n  # h\n  ~~~',
    '1. a\n   - b\n   # h\n   ~~~',
    // A fence inside an item, then a fence line that stays inside the item: that line is the item's code.
    '- a\n  ```\n  ~~~',
    '- a\n  ```\n  x\n  ~~~',
  ])('keeps %j byte-for-byte: the line stays inside an open item that holds the fence', tail => {
    const body = `</textarea>\n${tail}`;
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // The same reading (the line stays inside the item that holds the fence; the end tag's paragraph ends at the break), but behind
  // `</textarea>` #6427's body-end walk counts the marker line as inside a type 7 HTML block and appends its marked-item closer
  // (`~~~x` and `~~~`), as main does for `</textarea>\n- a\n  ~~~`. Every reader keeps the anchor before and after; the closer is #6427's.
  it.each([
    '- a\n  ~~~',
    '- a\n  - - -\n  ~~~',
    // A bare marker under an item's own paragraph is that paragraph's setext underline, inside the item.
    '- a\n  -\n  ~~~',
    // The end tag's own paragraph continues one that began before it, so there a thematic break ends it and the item below opens.
    'x\n_ _ _\n*\n  -\n  ```',
    'x\n***\n*\n  -\n  ```',
  ])('keeps the anchor of %j and leaves the fence line itself as written', tail => {
    const body = `</textarea>\n${tail}`;
    const out = neutraliseBodyEnd(body);
    expect(losers(body)).toEqual([]);
    expect(losers(out)).toEqual([]);
    expect(out.startsWith(body)).toBe(true);
  });
});

describe('#6024 (Bradley\'s BLIND delta at 208112a5, D15): a thematic break indented four or more is paragraph text', () => {
  it.each([
    '> q\n    ***\n-\n  -\n  ```',
    '> q\n    ***\n-\n  -\n  ~~~',
    '> q\n    _ _ _\n-\n  -\n  ```',
    '> q\n    ---\n-\n  -\n  ```',
    '> q\n    * * *\n-\n  -\n  ```',
    '> q\nx\n    ***\n-\n  -\n  ```',
  ])('%j: main keeps the anchor, and so does the pass (the fence is escaped, no item opens)', (tail) => {
    const body = `</textarea>\n${tail}`;
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(out.endsWith('-\n  -\n  &#96;&#96;&#96;') || out.endsWith('-\n  -\n  &#126;&#126;&#126;')).toBe(true);
  });
});

describe('#6204 hash line between list and fence', () => {
  it.each([
    ['</textarea>\n- a\n#not-heading\n  ~~~', ['marked']],
    ['- a\n#not-heading\n  ~~~', ['marked']],
    ['- a\n#not-heading\n  ```', ['marked']],
    ['- a\n#not-heading\n   ~~~', ['marked']],
    ['- a\n#x\n\n  ~~~', ['marked']],
    ['- a\n#not-heading\n\n  ~~~', ['marked']],
    ['- a\n# heading\n  ~~~', all],
    ['- a\n# heading\n   ~~~', all],
  ])('keeps the anchor after %j', (body, expected) => {
    expect(losers(body)).toEqual(expected);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('a lazy paragraph continuation with an in-list fence stays byte-for-byte', () => {
    const body = '- a\nb\n  ~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // A `#x` line is no heading: CommonMark keeps the list item open across it, so a column-0 closer would open a new fence there.
  // #6580 escapes a fence with plain prose after it, so only the line between the hash line and the fence is pinned here.
  it.each(['- a\n#x\ny\n  ~~~'])('adds no closer after a non-heading hash line: %j', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).not.toContain('commonmark');
  });
  it('closes a fence that follows a real heading and holds content', () => {
    const body = '- a\n# heading\n  ~~~\ncode';
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // The earlier fence may still be open inside the item, so the walk keeps #6414's conservative answer and does not stop at the heading.
  it('adds no closer after a heading when an earlier fence sits in the list', () => {
    const body = '- a\n  ```\n  c\n# h\n    ~~~';
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).not.toContain('commonmark');
  });
  // Anchor survival alone does not tell a closed fence from an escaped one, so these pin the exact output.
  it.each(['##', '## h', '### h', '#### h', '##### h', '###### h', '##\th'])('closes, never escapes, the fence after a %j heading', heading => {
    const body = `- a\n${heading}\n  ~~~`;
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #6414's conservative rule leaves the walk out of this one; the hash-line escape must not step in for a real heading of any level. #9975: the
  // models of marked's and CommonMark's open fences close it (the heading ends the item in marked, so `~~~` is a top-level fence), with no escape.
  it.each(['#', '# h', '##', '## h'])('closes, never escapes, the fence after a %j heading when an earlier fence sits in the list', heading => {
    const body = `- z\n  \`\`\`\n  c\n- a\n${heading}\n  ~~~`;
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // The last line is code inside a fence that is already open: rewriting it would show the entities in the code block.
  // #6580 closes that outer fence at the end (unterminatedHtml6580.test.ts); the lines it holds are still not rewritten.
  it.each(['```\n- a\n#x\n  ~~~', '~~~~\n- a\n#x\n  ~~~', '```\n- a\n#x\n\n  ~~~'])('never rewrites a line inside an open fence: %j', body => {
    expect(neutraliseBodyEnd(body).startsWith(body)).toBe(true);
  });
  it('escapes from two spaces in', () => {
    const body = '- z\n  ```\n  c\n  ```\n- a\n#x\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe(body.replace('~~~', '&#126;&#126;&#126;'));
  });
  // From one space in the fence is top level in every reader, so it gets a closer (#6417: the closed fence above the item no longer keeps it as written).
  it('closes, not escapes, a one-space fence', () => {
    const body = '- z\n  ```\n  c\n  ```\n- a\n#x\n ~~~';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // Each holds one guard of the hash-line escape: a real heading (the first body), and a line between the item and the hash line that is neither the
  // item's marker nor a continuation of it (the other three: a quote, a thematic break, and one under an earlier closed fence). #7593 moved the body that
  // held the second guard to the test below, where the closer now fits it; #7779 gave the guard its own bodies back. Without the guard each is escaped.
  it.each([
    '- z\n  ```\n  c\n  ```\n- a\n> q\n#x\n  ~~~',
  ])('leaves %j byte for byte', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #9975: the first body of the guard above: the heading ends the item in marked, the models read the run after it as a top-level fence and close it (still no escape).
  it('closes, never escapes, the fence after a heading that follows a closed item fence (#9975)', () => {
    const body = '- z\n  ```\n  c\n  ```\n- a\n##\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #9524: a quote ends the item, so the fence after the `#x` line is a top-level one: it is closed (never escaped), and every reader keeps the anchor.
  it('closes, never escapes, the fence after a quote and a `#x` line', () => {
    const body = '- a\n> q\n#x\n  ~~~';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #7767: the break ends the item, so the fence after the `#x` paragraph is a top-level one and gets its closer (it left the anchor lost in all three readers before).
  it('closes the top-level fence after a thematic break and a hash line', () => {
    expect(neutraliseBodyEnd('- a\n***\n#x\n  ~~~')).toBe('- a\n***\n#x\n  ~~~\n~~~');
  });
  // #7593: the item's fence on a continuation line ends with the item, so the bare run after it opens a fence the closer then ends; it lost the anchor in all three readers before.
  it('closes the fence the bare run opens after an item\'s two-space fence', () => {
    const body = '- z\n  ```\n  c\n- a\n```\n#x\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n\`\`\``);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #7779: what the closer rests on, in every reader, and the stability the two-pass check asks of it (a second pass leaves the closed text as it is).
  // The bare run sits at column 0, left of the item's content column, so it is no part of the item: with the item's own fence read as the item's,
  // the run opens a fence of its own. The item's content column is the marker's width, so `10. ` (four columns) holds it too, and a CRLF text is read the same.
  // The walk's other conditions for reading a fence as the item's (a quote on the line, a list inside a quote, a fence on a marker line, no item open)
  // changed no output of this pass in a search of 20,000 generated bodies; see the note at `inItem` in unterminatedHtml.ts. The two that do (the flag, the column) are
  // held by this test and by the plain-walk pins of bodyEndLookups153.test.ts, unterminatedHtml6416.test.ts and unterminatedHtml6580.test.ts.
  it.each([
    ['- z\n  ```\n  c\n- a\n```\n#x\n  ~~~', '```'],
    ['- z\r\n  ```\r\n  c\r\n- a\r\n```\r\n#x\r\n  ~~~', '```'],
    ['10. z\n    ```\n    c\n10. a\n```\n#x\n  ~~~', '```'],
    ['10. z\r\n    ```\r\n    c\r\n10. a\r\n```\r\n#x\r\n  ~~~', '```'],
    ['- z\n  ~~~\n  c\n- a\n~~~\n#x\n  ```', '~~~'],
  ])('closes the run an item\'s fence leaves bare, in every reader, and a second pass leaves it: %j', (body, run) => {
    const once = neutraliseBodyEnd(body);
    expect(once).toBe(`${body}\n${run}`);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
  // What the reader shows, not only what the pass wrote: the content stays a code block and no fence line or entity shows as text.
  it.each(['- a\n## heading\n  ~~~\nlet x = 1', '- a\n###### h\n  ```\nlet x = 1', '100. a\n#x\n  ~~~\nlet x = 1', '1. a\n#x\n  ~~~\nlet x = 1'])(
    'still renders a fenced code block in every reader: %j', body => {
      for (const render of Object.values(readers)) {
        const { document } = parseHTML(`<!doctype html><html><body>${render(`${neutraliseBodyEnd(body)}\n\n<a id="srv-a"></a>`)}</body></html>`);
        expect([...document.querySelectorAll('pre code')].map(code => code.textContent?.trim())).toEqual(['let x = 1']);
        expect(document.body.textContent).not.toMatch(/~~~|```|&#/);
      }
    });
  // The fence is left of the item's content column, so it is a top-level fence and a closer is enough.
  it.each(['100. a\n#x\n  ~~~', '10. a\n#x\n   ~~~', '1. a\n#x\n  ~~~', '-    a\n#x\n   ~~~', '   - a\n#x\n   ~~~', '-\ta\n#x\n   ~~~'])(
    'closes, never escapes, a fence the item does not contain: %j', body => {
      expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
      expect(losers(neutraliseBodyEnd(body))).toEqual([]);
    });
  it('escapes a fence an enclosing item contains, though the nearer item does not', () => {
    const body = '- z\n  - a\n#x\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe('- z\n  - a\n#x\n  &#126;&#126;&#126;');
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // A backtracking match over this line costs seconds; reading it once costs milliseconds.
  it('reads a long blank list line once', { timeout: 5_000 }, () => {
    const body = `- ${' '.repeat(200_000)}\n#x\n  y`;
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each(['- a\n# heading\n~~~', '# heading\n  ~~~'])('already-neutralised control stays live: %j', body => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(`${body}\n~~~`);
    expect(losers(out)).toEqual([]);
  });
  it.each([
    '```\n- a\n#not-heading\n  ```',
    '~~~\n- a\n#not-heading\n  ~~~',
    '- a\n  #not-heading\n  ~~~',
  ])('does not alter a safe or already-closed body: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each(['- a\n#not-heading\n  ~~~', '- a\n#not-heading\n  ```'])('is idempotent: %j', body => {
    const once = neutraliseBodyEnd(body);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });

});

// Charles's QA delta at 5d9a09e9: an item's fence the item ends while it is still open (marked ends it there, but the closing pass's walk
// does not), and a bare `-` under a paragraph line, which ends the paragraph in marked (a setext heading, or an item right under a line a
// heading's text cannot be). Main keeps each anchor; 5d9a09e9 lost it.
describe('#6024 (Charles\'s QA delta at 5d9a09e9): an item that ends its own open fence, and a bare `-` under a paragraph', () => {
  it.each([
    ['</textarea>\n_ _ _\n* * *\n  ```\n- a\n  ~~~\n- a\n~~~', '</textarea>\n_ _ _\n* * *\n  &#96;&#96;&#96;\n- a\n  &#126;&#126;&#126;\n- a\n&#126;&#126;&#126;'],
    ['</textarea>\n# h\n- a\n  -\n  ~~~\n* * *\n\n```', '</textarea>\n# h\n- a\n  -\n  &#126;&#126;&#126;\n* * *\n\n```\n```'],
    ['</textarea>\n- - -\n\t***\n- a\n  -\n  ~~~\n\n ```', '</textarea>\n- - -\n\t***\n- a\n  -\n  &#126;&#126;&#126;\n\n ```\n```'],
    ['</textarea>\n-\n\t***\n  ```\n  -\n*\n  ~~~\n~~~', '</textarea>\n-\n\t***\n  &#96;&#96;&#96;\n  -\n*\n  &#126;&#126;&#126;\n&#126;&#126;&#126;'],
    ['</textarea>\n- a\n* * *\n  ~~~\n\t***\n-\n  ```\n```', '</textarea>\n- a\n* * *\n  &#126;&#126;&#126;\n\t***\n-\n  &#96;&#96;&#96;\n&#96;&#96;&#96;'],
    ['</textarea>\n-\n    ***\n  ```\n  -\n*\n  ~~~\n~~~', '</textarea>\n-\n    ***\n  &#96;&#96;&#96;\n  -\n*\n  &#126;&#126;&#126;\n&#126;&#126;&#126;'],
    ['</textarea>\n-\n***\n  ```\n  -\n*\n  ~~~\n~~~', '</textarea>\n-\n***\n  &#96;&#96;&#96;\n  -\n*\n  &#126;&#126;&#126;\n&#126;&#126;&#126;'],
    ['</textarea>\n- a\n* * *\n  ~~~\n    ***\n-\n  ```\n```', '</textarea>\n- a\n* * *\n  &#126;&#126;&#126;\n    ***\n-\n  &#96;&#96;&#96;\n&#96;&#96;&#96;'],
  ])('keeps the next anchor of %j in every reader', (body, escaped) => {
    expect(losers(body).length).toBeGreaterThan(0);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(escaped);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// Bradley's BLIND delta at d13a3066: whether an item's line closes its fence is read as marked reads it. F1: marked turns a tab of an item's line
// into four spaces before it drops the item's columns, so `\tx~~~` closes nothing and `\t~~~` closes. F2: the item may close its fence on a line
// past the end of the HTML block. The two closed fences are left alone, as main leaves them; the open one is escaped (main loses its anchor).
describe('#6024 (Bradley\'s BLIND delta at d13a3066): an item\'s fence closer, tab-led or past the block', () => {
  it('escapes an in-item fence a tab-led non-closer leaves open (F1)', () => {
    const body = '</textarea>\n- a\n  ~~~\n\tx~~~\n- a\n~~~';
    expect(losers(body).length).toBeGreaterThan(0);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('</textarea>\n- a\n  &#126;&#126;&#126;\n\tx~~~\n- a\n&#126;&#126;&#126;');
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it.each([
    '</textarea>\n- a\n  ~~~\n  x\n\t~~~\n- b',
    '</textarea>\n- a\n  ~~~\n  x\n\n     ~~~\n',
  ])('leaves alone an in-item fence its item closes (F1 tab-led closer, F2 closer past the block): %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

// Charles's QA delta at d13a3066: bodies main and 5d9a09e9 keep that d13a3066 lost in marked. An item's fence with a blank line inside it and a
// closer the item reaches past the block (F2's shape); a tab-led thematic break in an item, which marked reads with the tab as four spaces, so the
// next line less indented ends the item; and a fence line that falls short of a nested item's column, which ends that item and is the code of
// the item it reaches. Then a marker with blanks alone after it: no item where a block starts, nor where its bullet differs from the open
// list's (marked ends that list), but paragraph text, which `-\t` interrupts the end tag's paragraph to start.
describe('#6024 (Charles\'s QA delta at d13a3066): fences main keeps', () => {
  it.each([
    ['</textarea>\n- a\n  ~~~\n\n  ~~~\n~~~', '</textarea>\n- a\n  ~~~\n\n  ~~~\n~~~\n\n-\n  ~~~'],
    ['</textarea>\n1. a\n\t***\nx\n*\n  ```', '</textarea>\n1. a\n\t***\nx\n*\n  &#96;&#96;&#96;'],
    ['</textarea>\n  - b\n\t***\n|a|\n-\n  ~~~', '</textarea>\n  - b\n\t***\n|a|\n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n- a\n  ~~~\n-\n  - b\n  ~~~\n~~~', '</textarea>\n- a\n  &#126;&#126;&#126;\n-\n  - b\n  &#126;&#126;&#126;\n&#126;&#126;&#126;'],
    ['</textarea>\n   ***\n-\n  ~~~\n\n  ~~~\n~~~', '</textarea>\n   ***\n-\n  ~~~\n\n  ~~~\n~~~\n\n-\n  ~~~'],
    ['</textarea>\n* a\n-\t\n-\n  ~~~', '</textarea>\n* a\n-\t\n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n1. a\n  -\t\n-\n  ~~~', '</textarea>\n1. a\n  -\t\n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n  -\t\n_ _ _\n-\n  ~~~', '</textarea>\n  -\t\n_ _ _\n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n* a\n- \n-\n  ~~~', '</textarea>\n* a\n- \n-\n  &#126;&#126;&#126;'],
  ])('keeps the next anchor of %j in every reader', (body, out) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// Charles's QA delta at d53358b6: bodies main and 5d9a09e9 keep that d13a3066 lost in marked. A bare marker over a delimiter-shaped `- ` is cut
// from its paragraph by GFM's table lookahead, so the `- ` is no setext underline; a line indented four or more after a thematic break is
// indented code and leaves no paragraph open; and an item whose marker line holds blanks alone has its content one column past the marker.
describe('#6024 (Charles\'s QA delta at d53358b6): fences main keeps', () => {
  it.each([
    ['</textarea>\n*\n- \n*\n  ```', '</textarea>\n*\n- \n*\n  &#96;&#96;&#96;'],
    ['</textarea>\n_ _ _\n\t~~~\n  - \n*\n  ```', '</textarea>\n_ _ _\n\t~~~\n  - \n*\n  &#96;&#96;&#96;'],
    ['</textarea>\n\tx\n   ***\n\tx\n- \n-\n  ~~~', '</textarea>\n\tx\n   ***\n\tx\n- \n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n- a\n  ~~~\n-\t\n  ```\n    ***\n  ~~~\n```',
      '</textarea>\n- a\n  &#126;&#126;&#126;\n-\t\n  &#96;&#96;&#96;\n    ***\n  &#126;&#126;&#126;\n&#96;&#96;&#96;'],
  ])('keeps the next anchor of %j in every reader', (body, out) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// Charles's QA delta at 3d84487a: bodies main and d53358b6 keep that 3d84487a lost in marked. A bare marker over a bare `-` is cut from its
// paragraph only where marked's `lheading` refuses the paragraph (the end tag's own, a marker-led one, one with an indented-code line); there
// the marker is an empty item that takes the next line. Elsewhere the `-` underlines a setext heading and a later fence is top-level.
describe('#6024 (Charles\'s QA delta at 3d84487a): a bare marker over a bare `-`', () => {
  it.each([
    ['</textarea>\n# h\n  ~~~\n*\n-\n  ```', '</textarea>\n# h\n  &#126;&#126;&#126;\n*\n-\n  &#96;&#96;&#96;'],
    ['</textarea>\n*\n  -\n- \n  ~~~', '</textarea>\n*\n  -\n- \n  &#126;&#126;&#126;'],
    ['</textarea>\n*\n  -\n- \n  ~~~\n```', '</textarea>\n*\n  -\n- \n  &#126;&#126;&#126;\n&#96;&#96;&#96;'],
    ['</textarea>\n   ***\n  ~~~\n*\n-\n  ```', '</textarea>\n   ***\n  &#126;&#126;&#126;\n*\n-\n  &#96;&#96;&#96;'],
    ['</textarea>\n   ***\n ```\n*\n-\n  ~~~', '</textarea>\n   ***\n &#96;&#96;&#96;\n*\n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n1. a\n    ***\nx\n*\n-\n  ```', '</textarea>\n1. a\n    ***\nx\n*\n-\n  &#96;&#96;&#96;'],
    ['</textarea>\n  - b\n    ***\n|a|\n*\n-\n  ~~~', '</textarea>\n  - b\n    ***\n|a|\n*\n-\n  &#126;&#126;&#126;'],
  ])('keeps the next anchor of %j in every reader', (body, out) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// Charles's QA delta and Bradley's BLIND delta at 89183500. A bare `-` under a paragraph line cuts the paragraph before that line (GFM's table
// lookahead); the line then starts a block of its own, and is a setext heading's text unless marked's `lheading` refuses it (`* ` / `x` / `-`
// is a heading). The paragraph from its first line is a heading's text only where no line of it is refused, a marker-led line, `#tag` and a
// pipe delimiter row included (Bradley's F1 and F3). The last two bodies stay as they are: every reader keeps their anchor raw.
describe('#6024 (QA and BLIND deltas at 89183500): which line a bare `-` underlines', () => {
  it.each([
    ['</textarea>\n* \n|a|\n-\n  -\n  ```',
      '</textarea>\n* \n|a|\n-\n  -\n  &#96;&#96;&#96;'],
    ['</textarea>\n1. \n ```\n-\n- \n  ~~~',
      '</textarea>\n1. \n &#96;&#96;&#96;\n-\n- \n  &#126;&#126;&#126;'],
    ['</textarea>\n* \n```\n-\n  -\n  ~~~',
      '</textarea>\n* \n&#96;&#96;&#96;\n-\n  -\n  &#126;&#126;&#126;'],
    ['</textarea>\n* \n  ```\n  -\n- \n  ~~~',
      '</textarea>\n* \n  &#96;&#96;&#96;\n  -\n- \n  &#126;&#126;&#126;'],
    ['</textarea>\n* \n* \n  - \n ```\n-\n- \n  ~~~',
      '</textarea>\n* \n* \n  - \n &#96;&#96;&#96;\n-\n- \n  &#126;&#126;&#126;'],
    ['</textarea>\n    ---\n    _ _ _\n* \n  ```\n-\n  - \n  ~~~',
      '</textarea>\n    ---\n    _ _ _\n* \n  &#96;&#96;&#96;\n-\n  - \n  &#126;&#126;&#126;'],
    ['</textarea>\n***\nx\n2. b\n*\n-\n  ~~~\n- a\n~~~',
      '</textarea>\n***\nx\n2. b\n*\n-\n  &#126;&#126;&#126;\n- a\n&#126;&#126;&#126;'],
    ['</textarea>\n***\n#tag\n*\n-\n  ~~~\n- a\n~~~',
      '</textarea>\n***\n#tag\n*\n-\n  &#126;&#126;&#126;\n- a\n&#126;&#126;&#126;'],
    ['</textarea>\n***\n|-|-|\n*\n-\n  ~~~\n- a\n~~~',
      '</textarea>\n***\n|-|-|\n*\n-\n  &#126;&#126;&#126;\n- a\n&#126;&#126;&#126;'],
    ['</textarea>\r\n***\r\nx\r\n2. b\r\n*\r\n-\r\n  ~~~\r\n- a\r\n~~~',
      '</textarea>\r\n***\r\nx\r\n2. b\r\n*\r\n-\r\n  &#126;&#126;&#126;\r\n- a\r\n&#126;&#126;&#126;'],
    ['</textarea>\n-\n- \n  ~~~\n- a\n~~~',
      '</textarea>\n-\n- \n  &#126;&#126;&#126;\n- a\n&#126;&#126;&#126;'],
  ])('keeps the next anchor of %j in every reader', (body, out) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it.each([
    ['</textarea>\n# h\nx\n*\n-\n  ```\n```'],
    ['</textarea>\n# h\nx\n*\n-\n- a'],
  ])('leaves %j as it is', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

// Bill's scope ruling on #6535 (chat #183835): a line shaped like a GFM delimiter row after a paragraph line may open a table, whose rows take
// the lines after it; tables are not modelled, so a later unclosed fence is escaped (exhaustive 4-line run at cf415d09).
describe('#6024 (scope ruling at cf415d09): a delimiter-row-shaped line escapes a later fence', () => {
  it.each([
    ['</textarea>\n|-|-|\n|-|-|\n-\n-\n  ~~~',
      '</textarea>\n|-|-|\n|-|-|\n-\n-\n  &#126;&#126;&#126;'],
    ['</textarea>\n|-|-|\n|-|-|\n*\n  - \n  ```',
      '</textarea>\n|-|-|\n|-|-|\n*\n  - \n  &#96;&#96;&#96;'],
    ['</textarea>\r\n|-|-|\r\n|-|-|\r\n-\r\n- \r\n  ~~~',
      '</textarea>\r\n|-|-|\r\n|-|-|\r\n-\r\n- \r\n  &#126;&#126;&#126;'],
  ])('keeps the next anchor of %j in every reader', (body, out) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// #6600: what #6535 and #6540 left, re-run on main fdf9c0e16c before the fix (issue comment 7990652329). Every body is after `</textarea>\n`
// unless the row says bare. The three-reader comparison above is the oracle.
describe('#6600: list shapes after an end tag, fixed', () => {
  it.each([
    ['item 5 (D10): four blanks after a marker take no lazy line in marked', '-    a\ntext\n-\n  ~~~'],
    ['comment 1: a blank line ends the HTML block that holds the marker', '- a\n\n  b\nc\n  ~~~'],
    ['comment 1, with one more paragraph line', '- a\n\n  b\nc\nd\n  ~~~'],
  ])('%s', (_name, rest) => {
    const body = `</textarea>\n${rest}`;
    expect(losers(body).length).toBeGreaterThan(0);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// #6600 item 10 is not fixed here: Xabat's ruling (https://github.com/amalitlab/amalit-server/issues/6600#issuecomment-8002329004) carries it
// to amalit-server#8211 with items 9 and 11. marked opens an empty item after a marker and two blanks or more; the walk reads such a line as
// main does, paragraph text, because each way of modelling it traded new marked losses where a setext heading's text or underline takes the
// line. These pins hold main's result until #8211 lands.
describe('#6600 item 10, not fixed here (#8211)', () => {
  it.each([
    ['after an item', '</textarea>\n* a\n-  \n  ~~~\n- a\n~~~'],
  ])('still lost in marked, as on main: %s', (_name, body) => {
    expect(losers(neutraliseBodyEnd(body, () => undefined))).toEqual(['marked']);
  });
  it('under a bare marker: kept in every reader, escaped as on main (an over-escape)', () => {
    const body = '</textarea>\n*\n-  \n    - c\n   ~~~';
    expect(losers(body)).toEqual([]);
    const out = neutraliseBodyEnd(body, () => undefined);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
  });
});

describe('#6600: shapes that lose the anchor as written and that the pass already neutralised on main', () => {
  it.each([
    ['item 3', '-\n  - b\n\n  ~~~'],
    ['item 4 (D8): a tab-indented code line in an item', '- a\n\t\tcode\ntext\n  ~~~'],
    ['item 4 (D8): a tab-indented heading line in an item', '1. a\n\t# h\ntext\n   ~~~'],
    ['item 4 (D8): a tab after two spaces in an item', '- a\n  \tb\ntext\n-\n  ~~~'],
    ['item 6: a lazy code line in an item\'s unclosed fence', '- a\n  ```\n  x\ny\n  <b>\n~~~'],
    ['item 6: the same, with two tilde lines', '- a\n  ```\n  x\ny\n  ~~~\n  ~~~\n~~~'],
    ['item 7: a closer outside the item', '- a\n  ```\n```'],
    ['item 7: a tilde line, then a closer, outside the item', '- a\n  ```\n~~~\n  ```'],
    ['item 8: the fence-start lazy-line branch', '-   a\n    ```\ntext\n-\n  ~~~'],
    ['comment 2: an empty item and a blank line after a paragraph', 'x\n\n-\n\n  ~~~'],
    ['comment 2: an empty sibling and a blank line', '- a\n-\n\n  ~~~'],
    ['comment 2: an empty item and a blank line', '-\n\n  ~~~'],
    ['=== before a bare marker (escaped: marked loses it as written)', '===\n-\n  ~~~'],
    ['=== after a bare marker (escaped: marked loses it as written)', '-\n===\n  ~~~'],
  ])('%s', (_name, rest) => {
    const body = `</textarea>\n${rest}`;
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

describe('#6600: bodies no reader loses stay byte for byte', () => {
  it.each([
    ['item 1: a bare marker under a bare marker', '</textarea>\n-\n-\n  ~~~'],
    ['item 2: a bare marker under an ordered item', '</textarea>\n2. a\n-\n  ~~~'],
    ['item 6: a lazy code line, the fence closed in the item', '</textarea>\n- a\n  ```\n  x\ny\n  ~~~'],
    ['the === keep case the FIT names', '</textarea>\n- a\n===\n-\n  ~~~'],
    ['item 5\'s three-blank twin', '</textarea>\n-   a\ntext\n-\n  ~~~'],
    ['bare: three blanks to the content column', '-   a\ntext\n-\n  ~~~'],
    ['bare: a tab to the content column', '-\ta\ntext\n-\n  ~~~'],
    ['bare: a tab-led lazy line', '- a\n\tb\ntext\n-\n  ~~~'],
    ['a tab-led line after a bare marker stays in its item', '</textarea>\n-\n-\n\t\tcode\n  ~~~'],
  ])('%s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

// #6600 (Bradley's F2 at 89183500, deferred here under Bill's ruling, chat #183811): a bare `-` under paragraph text is a setext underline in
// every reader, so the fence under the heading is at the top level, open, and closed at column 0. The end tag's line holding text, or no end
// tag at all, is the same shape.
describe('#6600 (comment 4): a fence under a setext heading', () => {
  it.each([
    '</textarea> x\n*\n-\n  ~~~', 'x </textarea>\n*\n-\n  ~~~', '</textarea> x\r\n*\r\n-\r\n  ~~~', 'x\n*\n-\n  ~~~', 'x\n-\n  ~~~', 'x\n-\n\n  ```',
  ])('keeps the next anchor of %j in every reader', (body) => {
    expect(losers(body)).toEqual(all);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it.each([
    // A thematic break ends the paragraph: the `-` under it is an empty item, which holds the fence.
    '***\n-\n  ~~~',
    '***\n-\n  b\n  ~~~',
    // A type 7 block under the heading holds the fence.
    'x\n-\n  <b>\n  ~~~',
    // A lone end tag starts a type 7 block, which holds the lines under it.
    '</textarea>\nx\n*\n-\n  ~~~',
  ])('leaves %j as it is', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });
});

// Jorge's BLIND at 4e1078ff (F2): where marked takes no lazy line into an item's open fence, the item ends with the fence open, which is
// escaped (the closing pass cannot end a fence with its item). Each body loses the anchor as written and is neutralised.
describe('#6600: a less-indented line marked does not take into an item\'s open fence', () => {
  it.each([
    // A blank line ends the end tag's HTML block, so the walk's range ends there; the item's lines are read on past it, and `y` is none.
    ['a blank line ends the range', '- a\n  ```\n  x\n\ny\n  ~~~'],
    ['the line before is indented four or more past the item', '- a\n  ```\n      x\ny\n  ~~~'],
    ['the line before is the fence', '- a\n  ```\ny\n  ~~~'],
    ['the line before starts a heading', '- a\n  ```\n  # x\ny\n  ~~~'],
    ['the line before is a thematic break', '- a\n  ```\n  ***\ny\n  ~~~'],
    ['the line starts a quote', '- a\n  ```\n  x\n> y\n  ~~~'],
    ['the line starts a heading', '- a\n  ```\n  x\n# y\n  ~~~'],
  ])('%s', (_name, rest) => {
    const body = `</textarea>\n${rest}`;
    expect(losers(body).length).toBeGreaterThan(0);
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
  });
});

// Jorge's BLIND at 4e1078ff (F5, F6, F7, F8): neighbours of the new rules. Bodies that lose as written are neutralised; bodies no reader
// loses stay byte for byte.
describe('#6600: neighbours of the new rules', () => {
  it.each([
    ['F5: five blanks after a marker', '</textarea>\n-     a\ntext\n-\n  ~~~'],
    ['F6: two tabs after a marker', '</textarea>\n-\t\ta\ntext\n-\n  ~~~'],
    ['F6: a blank, a tab and a blank after a marker (lost in marked on main)', '</textarea>\n- \t a\ntext\n-\n  ~~~'],
    ['F6: two tabs and nothing after a marker', '</textarea>\n-\t\t\ntext\n-\n  ~~~'],
    ['F7: a heading after the blank line', '</textarea>\n- a\n\n# h\n  ~~~'],
    ['F7: a quote after the blank line', '</textarea>\n- a\n\n> q\n  ~~~'],
    ['F7: a closed fence after the blank line', '</textarea>\n- a\n\n```\nc\n```\n  ~~~'],
  ])('neutralised: %s', (_name, body) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    ['F6: two blanks and a tab after a marker', '</textarea>\n-  \ta\ntext\n-\n  ~~~'],
    ['F7: an item after the blank line', '</textarea>\n- a\n\n- b\n  ~~~'],
    ['F8: a setext heading above the `-`', 'x\n===\n-\n  ~~~'],
    ['F8: a type 6 block above the `-`', '<div>\nx\n-\n  ~~~'],
    ['F8: an open fence above the `-`', '~~~\nx\n-\n  ~~~'],
  ])('byte for byte: %s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });
  it('F8: a link reference definition above the `-` is no paragraph, so no setext closer is added (main\'s output)', () => {
    const body = '[a]: /u\n-\n  ~~~';
    expect(neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });
});

// E001's LOCAL and Cedric's QA at 4e1078ff: bodies the pass kept on main and lost at that head (F1 to F3), and bodies where it traded one reader for
// another (F4). Each keeps the next anchor in every reader after the pass.
describe('#6600: E001\'s LOCAL and Cedric\'s QA at 4e1078ff', () => {
  it.each([
    ['F1: a one-line comment above the `-`', '<!-- c -->\n-\n  ~~~'],
    ['F1: a comment after a paragraph', 'Intro.\n\n<!-- note -->\n-\n  ```'],
    ['F1: a processing instruction', '<?x ?>\n-\n  ~~~'],
    ['F1: a declaration', '<!DOCTYPE x>\n-\n  ~~~'],
    ['F1: a CDATA section', '<![CDATA[x]]>\n-\n  ~~~'],
    ['F1: a closed pre', '<pre></pre>\n-\n  ~~~'],
    ['F1: a closed script', '<script></script>\n-\n  ~~~'],
    ['F2: a marker and two blanks under a thematic break', '</textarea>\n***\n-  \n->\n  ```'],
    ['F2: a marker, a blank and a tab after an item', '</textarea>\n- n\n* \t\n1.*\n  ~~~'],
    ['F2: a marker, a blank and a tab, then `+>`', '</textarea>\n* a\n- \t\n+>\n  ```'],
    ['F3: a tab-led line, then `*q`', '</textarea>\n- ___\n\t  c\n*q\n  ```'],
    ['F3: `2.#` then a tab-led quote', '</textarea>\n- n\n  #\n2.#\n\t>\n  ~~~'],
    ['F3: `2.***` then a tab-led `*`', '</textarea>\n+ ***\n2.***\n\t*\n  ~~~'],
    ['F4: a marker, a blank and a tab under text (marked reads an item)', 'a\n- \t\n  ~~~'],
    ['F4: a pipe row above the `-` (marked reads an item)', '|\n-  \n  ~~~'],
    ['F4: a heading above a marker in a type 7 block', '</textarea>\n#\n- n\n\n  q\n  ~~~'],
    // Cedric's QA at 4e1078ff: `x` / `--` is a setext heading already, so the `-` under it is an empty item, which holds the fence.
    ['QA: a `--` underline above the `-`', 'x\n--\n-\n  ~~~'],
    ['QA: a `--` line after an item that took nothing', '</textarea>\n*\n-  \n--\n  ~~~'],
  ])('%s', (_name, body) => {
    const out = neutraliseBodyEnd(body, () => undefined);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, () => undefined)).toBe(out);
  });
});

// E001's LOCAL delta at fc3f77cd: bodies the pass kept on main and lost in marked at that head (F1: a thematic break with a tab between its
// marks, and `-  ` as a setext underline under paragraph text), and bodies where the comment-1 rule traded marked for CommonMark and
// markdown-it through a type 6 block (F2). Each gives main's output: every reader main keeps it in keeps it after the pass.
describe('#6600: E001\'s LOCAL and Cedric\'s QA deltas at fc3f77cd', () => {
  it.each([
    ['F1: a break `*  \\t**`, then a tab-led `*`', '</textarea>\n *  \t**\n\t*\n   ```'],
    ['F1: a break `-  \\t--`, then a tab-led `c`', '</textarea>\n -  \t--\n\tc\n   ~~~'],
    ['F1: a break `*  \\t**`, then a tab-led backtick', '</textarea>\n *  \t**\n\t`\n   ~~~'],
    ['F1: a break `-  \\t--`, then a tab-led `u`', '</textarea>\n -  \t--\n\tu\n   ~~~'],
    ['F1: `-  ` as the underline of `=` / `1.\\t>`', '</textarea>\n- \t\n=\n1.\t>\n-  \n  ~~~'],
    // Cedric's QA delta at fc3f77cd: `--` or `x`, a bare `1.`, then `-` and two blanks or more: marked's setext heading.
    ['QA: `--` / `1.` / `-  ` after an empty item', '</textarea>\n-\n--\n1.\n-  \n  ~~~'],
    ['QA: `x` / `1.` / `-  ` after an empty item', '</textarea>\n-  \nx\n1.\n-  \n  ~~~'],
    ['QA: `--` / `1.` / `-  ` after an empty ordered item', '</textarea>\n1.\n--\n1.\n-  \n  ~~~'],
    ['QA: `--` / `1.` / `-    `', '</textarea>\n-\n--\n1.\n-    \n  ~~~'],
    // The author's four-line differential at the fix head: a `-` run under a bare marker, and `==` / `***` / `-  ` after an empty item.
    ['`-` / `--` / `***` / `-  `', '</textarea>\n-\n--\n***\n-  \n  ~~~'],
    ['`-  ` / `==` / `***` / `-  `', '</textarea>\n-  \n==\n***\n-  \n  ```'],
  ])('kept: %s', (_name, body) => {
    const out = neutraliseBodyEnd(body, () => undefined);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, () => undefined)).toBe(out);
  });
  it.each([
    ['F2: `</div>` under an item', '1. >\n</div>\n+     |\n\n  _\n  ~~~'],
    ['F2: a type 7 line after the blank line', '<div>\n* *\n\n - n\n<y>\n  ```\n\t'],
    ['F2: `</div>` after a closed fence', '```\n```\n2. b\n</div>\n- >\n\n  --\n  ```'],
    ['F2: a definition after the blank line', '<div\n- >\n\n [b]:\n  ~~~'],
    ['F2: indented code, then a definition', '<div>\n- n\n\n\t`\n[b]:\n  ~~~'],
    ['F2: a definition under a marker line', '<div>\n0. |\n\n 0)\t~~~\n[b]:\n ```'],
    ['F2: `</div>` between two items', '*\t>\n</div>\n*     >\n\n  x\n  ~~~'],
  ])('main\'s output: %s', (_name, body) => {
    // main loses these in CommonMark and markdown-it; marked keeps them there and after the pass.
    const out = neutraliseBodyEnd(body, () => undefined);
    expect(losers(out)).not.toContain('marked');
    expect(losers(out).length).toBeLessThan(3);
  });
});

// E001's LOCAL delta at b7db1861: bodies main kept in marked and that head lost there. F1: a thematic break with a tab between its marks ends
// no open item (marked's list loop takes spaces only), and `-\t--` / `- \t` is a break, then an empty item. F2: a closed fence at the top level
// before an unclosed one, and a closer under a bare `[b]:`, which marked would take for the definition's destination. Each is kept by all
// three readers after the pass (the last two are lost in CommonMark and markdown-it on main) and is stable.
describe('#6600: E001\'s LOCAL delta at b7db1861', () => {
  it.each([
    ['F1: `_\\t__` under `* >`', '</textarea>\n* >\n_\t__\n  ```\n```'],
    ['F1: `_\\t__` under `* |`', '</textarea>\n* |\n_\t__\n  ```\n```'],
    ['F1: `_\\t__` under `* .`, a tilde fence', '</textarea>\n* .\n_\t__\n  ~~~\n~~~'],
    ['F1: `_\\t__` under `* .`, a blank line before ` ~~~`', '</textarea>\n* .\n_\t__\n  ~~~\n\n ~~~'],
    ['F1: `-\\t--` then `- \\t`, an empty item', '</textarea>\n-\t--\n- \t\n  ```\n```'],
    ['F2: a closed top-level fence before an unclosed one', '</textarea>\n#\n*\n--\n  ~~~\n~~~\n ~~~'],
    ['F2: a closer under `[b]:` (tilde)', 'x\n- \t\n  ~~~\n[b]:'],
    ['F2: a closer under `[b]:` (backtick)', 'x\n- \t\n  ```\n[b]:'],
    // The author's differential at the first fix: a tab break that ends an item only where marked's list loop ends it (an empty item before
    // it, a bullet-like start), and one a setext underline below takes for heading text.
    ['a tab break after two empty items', '</textarea>\n-\n-\n *  \t**\n\tc\n   ~~~'],
    ['a bullet-like tab break under `1.\\t>`', '</textarea>\n-\n1.\t>\n *  \t**\n\tc\n   ~~~'],
    ['`--` / `_\\t__` / `-`: heading text', '</textarea>\n-\n--\n_\t__\n-\n  ~~~'],
    // The second run: ` -  \t--` is no heading text (a bullet and a space), so `- ` under it is no underline either.
    ['a bullet-like tab break, `- `, a tab-led line', '</textarea>\n -  \t--\n- \n\tc\n  ~~~'],
    ['a bullet-like tab break, `- `, indented code', '</textarea>\n -  \t--\n- \n\t\tcode\n  ~~~'],
    // The third run: `-\t--` under the end tag's own line is a break (no heading text: `lheading` starts at no HTML line); a closed fence is
    // not walked past after a bare `[b]:` (the line is its destination) or after `- \t` under a paragraph (#6600 item 10).
    ['`-\\t--` under the end tag, `- `, a tab-led line', '</textarea>\n-\t--\n- \n\tc\n  ~~~'],
    ['`***`, `[b]:`, then `~~~` as its destination', '</textarea>\n***\n[b]:\n~~~\n~~~\n  ~~~'],
    ['`-  `, `[b]:`, then `~~~` as its destination', '</textarea>\n-  \n[b]:\n~~~\n~~~\n   ~~~'],
    ['`\\t# h`, `- \\t`, an item fence, then a closed pair', '</textarea>\n\t# h\n- \t\n  ```\n```\n```'],
  ])('kept: %s', (_name, body) => {
    const out = neutraliseBodyEnd(body, () => undefined);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, () => undefined)).toBe(out);
  });
});

// Jorge's BLIND delta at f093476c: the new paths with CRLF line ends, a blank-only line of two blanks after a break (no marker: `item` is
// null there), a closer on the body's last line (the mirror reads it through `closeEnd === text.length`), and the underline lookahead's cost.
describe('#6600: Jorge\'s BLIND delta at f093476c', () => {
  it.each([
    ['CRLF: `_\\t__` under `* >`', '</textarea>\r\n* >\r\n_\t__\r\n  ```\r\n```'],
    ['CRLF: `-\\t--` then `- \\t`', '</textarea>\r\n-\t--\r\n- \t\r\n  ```\r\n```'],
    ['CRLF: a closed top-level fence before an unclosed one', '</textarea>\r\n#\r\n*\r\n--\r\n  ~~~\r\n~~~\r\n ~~~'],
    ['CRLF: a closer under `[b]:`', 'x\r\n- \t\r\n  ~~~\r\n[b]:'],
    ['CRLF: `***`, `[b]:`, then `~~~` as its destination', '</textarea>\r\n***\r\n[b]:\r\n~~~\r\n~~~\r\n  ~~~'],
    ['a blank-only line of two blanks after a break', '</textarea>\n***\n   \t\n  ~~~'],
    ['`- \\t` after a break: an empty item', '</textarea>\n***\n- \t\n  ~~~'],
    ['a closed top-level fence whose closer is the last line', '</textarea>\n#\n*\n--\n  ~~~\n~~~'],
    // E001's LOCAL delta at f093476c. F2: `[b]:` in the HTML block `<y>` opens is the block's text, so no blank line goes before the closer.
    // F3: under a paragraph `* \t` and `- \t` interrupt it as empty items (a bullet and a space; a tab, so no setext underline).
    ['F2: `[b]:` inside an HTML block', '- --\n    >\n<y>\n  ```\n[b]:'],
    ['F3: `* \\t` under `=` after a tab break', '</textarea>\n*\t**\n=\n* \t\n  ~~~\n~~~'],
    ['F3: `- \\t` under `--` after `- ~~~`', '</textarea>\n- ~~~\n--\n- \t\n  ~~~\n~~~'],
    // Mutant-kill pins: a marker and two blanks that opens no item stops the walk at a closed fence after it (`markerBlanksDoubt`), and the
    // underline lookahead asks only for an underline after the line (`lastUnderline` past it).
    ['`2.  ` under the end tag, then a closed fence pair', '</textarea>\n2.  \n-\n  ```\n***\n\t# h\n```\n```'],
    ['`-    a`, `* \\t`, then a closed pair and an item fence', '</textarea>\n-\t--\n-    a\n* \t\n  ```\n```\n  ```'],
    ['a tab break under `--` / `- a` with no underline after it', '</textarea>\n--\n- a\n-\t--\n2.  \n  ~~~\n  ~~~\n  ```'],
    // Cedric's QA delta at f093476c: `1.\t` is no item to marked, so `lheading` may take the block from it, and a marker with a tab after it is
    // that heading's text when an underline follows; and `-` with spaces after a break no paragraph text came before is an empty item.
    ['`1.\\t` / `1.\\t>` / `-`: a setext heading', '</textarea>\n1.\t\n1.\t>\n-\n\tc\n  ~~~'],
    ['`1.\\t` / `-\\t--` / `-`: a setext heading', '</textarea>\n1.\t\n-\t--\n-\n\tc\n  ~~~'],
    ['`1.\\t` / `-\\t--` / `-  `: a setext heading', '</textarea>\n1.\t\n-\t--\n-  \n\tc\n  ~~~'],
    ['`-\\t--` then `-    `: an empty item holding a fence', '</textarea>\n-\t--\n-    \n   ~~~\n\t# h\n***\n  ~~~\n  ```'],
    // From the author's differential with `1.\t` added: no heading's text runs across bare markers (empty items), into a line after an empty
    // item, or out of an item past its column.
    ['bare markers, then `=`', '</textarea>\n-\n-\n-\n=\n  ~~~'],
    ['empty items, then `-\\t--` / `--`', '</textarea>\n-\n-\n-\t--\n--\n  ~~~'],
    ['an item\'s paragraph, then `-\\t--` at column 0 / `--`', '</textarea>\n- \t\n  x\n-\t--\n--\n  ~~~'],
    // E001's LOCAL delta at a99c4fdc: an empty item under the end tag's own paragraph stays paragraph text, as on main (F1); a blank line goes
    // under a bare label only before a closer of two lines, and not where the label's block opens HTML (F2); no walk past a closed fence whose
    // closer stands left of an opener right under a bare marker or an HTML line (F3).
    ['F1: `*  ` / a fence / `</div>`', '</textarea>\n*  \n  ```\n</div>\n```'],
    ['F1: `- \\t` / a fence / `</div>`', '</textarea>\n- \t\n  ```\n</div>\n```'],
    ['F1: `*  ` / a fence / `</y>`', '</textarea>\n*  \n  ~~~\n</y>\n```\n ~~~'],
    ['F2: a bare `<` above `[b]:`', '<\n- \t\n  ~~~\n[b]:'],
    ['F2: `<y></y>` above `[b]:`', '<y></y>\nx\n- \t\n  ~~~\n[b]:'],
    ['F3: `>` / `*` / an item fence, then a fence pair', '</textarea>\n>\n*\n  ```\n```\n```'],
    ['F3: `1. <y>` / `</pre>` / an item fence, then a fence pair', '1. <y>\n</pre>\n   ```\n```\n```'],
    ['F3: `- --` / `[b]:` / a fence / `[b]:`', '- --\n[b]:\n  ```\n[b]:'],
    // E001's LOCAL delta at a99c4fdc (issuecomment-8018643571): no thematic break with tabs where the end tag's line opens an HTML block that
    // CommonMark runs down to a later blank line (CommonMark holds the line as HTML there).
    ['a tab break under the end tag, a blank line after: 1', "</textarea>\n- -\t-\n  ```\n\n ```"],
    ['a tab break under the end tag, a blank line after: 2', "</textarea>\n-\t--\n- \n  ```\n\n ```"],
    ['a tab break under the end tag, a blank line after: 3', "</textarea>\n- -\t--\n   ```\n\n<br> x\n-  \t--\n   ```\n<y></y>"],
    ['a tab break under the end tag, a blank line after: 4', "</textarea>\n-\t--\n- \n  ```\n-\t--\n\n- \t-\t--\n> <div>\n<y></y>\n   ```\nx"],
    // #6600 item 10 after a break that no paragraph text came before: `-  ` opens an empty item there (marked's list rule comes before
    // `lheading`, and no paragraph is open), so this body main loses in marked is now kept.
    ['item 10 after a break: `***` / `-  `', '</textarea>\n***\n-  \n  ~~~\n- a\n~~~'],
  ])('kept: %s', (_name, body) => {
    const out = neutraliseBodyEnd(body, () => undefined);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, () => undefined)).toBe(out);
  });
  it('the underline lookahead is found once per walk: `a` / `_\\t__` 20,000 times stays fast', () => {
    // A scan per tab-break line took about 11.5 s for 16,000 repeats at f093476c; once per walk, under 0.1 s.
    const body = `</textarea>\n${'a\n_\t__\n'.repeat(20_000)}-\n  ~~~`;
    const start = performance.now();
    neutraliseBodyEnd(body, () => undefined);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
  it('the last blank line is found once per text: `</textarea>` / `a` / `_\\t__` 16,000 times stays fast', () => {
    // One walk runs per end tag, and a backward scan per walk for the last blank line took 39 s on this 304 KB body at 1d8e7e77 (E001's LOCAL
    // delta, F1); once per text, about 0.2 s.
    const body = `${'</textarea>\na\n_\t__\n'.repeat(16_000)}  ~~~`;
    const start = performance.now();
    neutraliseBodyEnd(body, () => undefined);
    expect(performance.now() - start).toBeLessThan(2_000);
  }, 60_000);
});

// Xabat's ruling at #8210 (https://github.com/amalitlab/amalit-server/issues/6600#issuecomment-8020297689): option B. These 19 synthetic bodies
// from E001's LOCAL delta at a99c4fdc (issuecomment-8018643571) lose a reader that main keeps, each in one of four named rule classes, and are
// carried to #8211. Each is pinned with the readers it loses here, so a fix shows as a change, and a new loss outside these is a new finding.
// A row marked "fixed by #9530" (here and in E001's 31 below) no longer loses marked: the closer's rule reads marked's open `~~~`.
describe('#6600 known synthetic loss (Xabat ruling B; carried to #8211)', () => {
  it.each([
    ["closed-fence walk-past", "</textarea>\n~~~\n~~~\n````\n[b]:\n<y>\n```", ["marked"]],
    ["item-10 empty item", "</textarea>\n***\n[b]:\n*  \n  ```", ["marked"]],
    ["dash exclusion", "</textarea>\n--\n- \t--\n-  \n  ```\n```", ["marked"]],
    ["closed-fence walk-past", "</textarea>\n```\n```\n~~~\n\n1) \t\n   ```\n```", ["commonmark", "markdownIt", "marked"]],
    ["setext", "*\t-\n</div>\n~~~\n\nx\n-\n  ~~~", ["marked"]],
    ["dash exclusion", "</textarea>\n-\t--\n- \n-  \n  ```\n```", ["marked"]],
    ["item-10 empty item", "</textarea>\na\n-\n[b]:\n*  \n  ```", ["marked"]],
    ["item-10 empty item", "</textarea>\n- \t```\n[b]:\n> |\n-  **\n* * *\n [b]:\n*  \n   ```", ["marked"]],
    ["closed-fence walk-past", "</textarea>\n> <y>\nx\n0) </div>\n> \n*\n  ```\n-- \n<?x\n   ```\n```\n<y>", ["marked"]],
    ["dash exclusion", "</textarea>\n1. ~~~\n*\n--\n-  \t--\n-  \n  ```\n```\n[b]:", ["marked"]],
    ["item-10 empty item", "</textarea>\n*  \t**\n0) \n*  \n  ~~~\n</y>\n```\n ~~~\n--\n* =", []], // fixed by #9789
    ["item-10 empty item", "</textarea>\n1.\t\n- \t\n  ```\n</div>\n\ta\n-\t--\n```\n[a]: /u", []], // fixed by #9789
    ["item-10 empty item", "==\n</pre>\n+ \n\ta\n*  \n   ```", ["commonmark", "markdownIt"]],
    ["closed-fence walk-past", "</textarea>\n ~~~\n ~~~\n> <y>\n*  \t**\n>\n````\n[b]:\n<y>\n1.\t~~~\n```\n=", ["marked"]],
    ["setext", "</textarea>\n- _\t__\n*  \t-  \n</div>\n</pre>\n~~~\n<br> x\n\n<?x\n- \n  ~~~\n[a]: /u", ["marked"]],
    ["setext, fixed by #9530", "- _\t__\n*  \t-  \n</div>\n</pre>\n~~~\n<br> x\n\n<?x\n- \n  ~~~\n[a]: /u", []],
    ["setext, fixed by #9530", "</textarea> x\n- _\t__\n*  \t-  \n</div>\n</pre>\n~~~\n<br> x\n\n<?x\n- \n  ~~~\n[a]: /u", []],
    ["dash exclusion", "</textarea>\n-  -\t--\n- \n-  \n   ```\n0) <y>\n  |\n</textarea>\n#\n`\n```\nx", ["marked"]],
    ["item-10 empty item", "</textarea>\n-- \n> -\t--\n- \ta\n   - \n    -  \n  [b]:\n*  \n   ```", ["marked"]],
  ] as const)('%s: %j', (_class, body, lost) => {
    expect(losers(neutraliseBodyEnd(body, () => undefined))).toEqual(lost);
  });
});

describe('#6600: a tab break under the end tag, a blank line after, where main loses marked', () => {
  it('loses marked only, as on main (E001\'s LOCAL delta at a99c4fdc)', () => {
    expect(losers(neutraliseBodyEnd("</textarea>\n- \t-\n+ \n- -\t--\n  ```\n-  _\t__\n\n   ```\n_\t__\n~~~\n==", () => undefined))).toEqual(['marked']);
  });
});

// E001's 31 minimised bodies at a99c4fdc (issuecomment-8018643571, set 1), accounted for at Xabat's word (team chat #203108; the table is at
// issuecomment-8021908265): the 15 not pinned elsewhere, each with the readers it loses after the pass (none loses one that main keeps, but the two marked "exposed by #9596").
describe('#6600: the rest of E001\'s 31 minimised bodies at a99c4fdc', () => {
  it.each([
    ["kept", "</textarea>\n*  \n  ~~~\n</div>\n~~~", []],
    ["fixed", "<\n1.  \n-\n  ```\n[b]:", []],
    ["kept", "</textarea>\n* \t\n  ```\n\n[b]:\n```", []],
    // #9596: a `=` at the start of a body is text, so `</pre>` is no HTML block (it was, under the old reading, and the pass closed the fence as a side effect). The body now gets what its
    // text twin (`x` for `=`) gets on main: nothing appended, commonmark and markdown-it lose the anchor. The empty-item fence family (#9512) owns it.
    ["exposed by #9596", "=\n</pre>\n* \t\n  ~~~", ["commonmark", "markdownIt"]],
    ["kept", "- --\n[b]:\n  ~~~\n[b]:", []],
    ["kept", "* **\n[b]:\n  ```\n[b]:", []],
    ["exposed by #9596", "=\n</pre>\n*  \n  ```", ["commonmark", "markdownIt"]],
    ["fixed", "<\n|\n-  \n  ~~~\n[b]:", []],
    ["fixed", "<\n- \t\n  ```\n[b]:", []],
    ["kept", "-\t--\n    ~~~\n[b]:\n ```\n[b]:", []],
    ["kept", "</textarea>\n1.  \n   ```\n<div\n```\n>", []],
    ["kept", "</textarea>\n*  \n  ```\n<y>\n```\n\n```", []],
    ["fixed by #9530", "</textarea>\n- \t\n\t```\n  ```\n\n-\n ```", []],
    ["kept", "[b]:\n</pre>\n*  \n  ~~~", []],
    ["kept", "</textarea>\n*  \n  ```\n<div\n>\n```", []],
  ] as const)('%s: %j', (_status, body, lost) => {
    expect(losers(neutraliseBodyEnd(body, () => undefined))).toEqual(lost);
  });
});

// #9596: two of E001's bodies begin with a `=`, which is text there, so the pass gives them what it gives their text twin.
describe('#9596: E001 bodies that begin with a `=`', () => {
  // The output, and the readers that lose it, are those of the same body with a text line (`x`) for the `=`.
  it.each(["=\n</pre>\n* \t\n  ~~~", "=\n</pre>\n*  \n  ```"])('%j is read as its text twin is', (body) => {
    const twin = body.replace(/^=/, 'x');
    expect(neutraliseBodyEnd(body, () => undefined)).toBe(neutraliseBodyEnd(twin, () => undefined).replace(/^x/, '='));
    expect(losers(neutraliseBodyEnd(twin, () => undefined))).toEqual(['commonmark', 'markdownIt']);
  });
});
