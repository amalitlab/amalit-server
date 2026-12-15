/** #6202: list state must not swallow a later body-end fence and the next anchor. */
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
    '- a\n  ~~~',
    '- a\nx\n  ~~~',
    '- a\n  # h\n  ~~~',
    '- a\n  ***\n  ~~~',
    '- a\n  > q\n  ~~~',
    '- a\n  - - -\n  ~~~',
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
    // A bare marker under an item's own paragraph is that paragraph's setext underline, inside the item.
    '- a\n  -\n  ~~~',
    // A fence inside an item, then a fence line that stays inside the item: that line is the item's code.
    '- a\n  ```\n  ~~~',
    '- a\n  ```\n  x\n  ~~~',
    // The end tag's own paragraph continues one that began before it, so there a thematic break ends it and the item below opens.
    'x\n_ _ _\n*\n  -\n  ```',
    'x\n***\n*\n  -\n  ```',
  ])('keeps %j byte-for-byte: the line stays inside an open item that holds the fence', tail => {
    const body = `</textarea>\n${tail}`;
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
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
