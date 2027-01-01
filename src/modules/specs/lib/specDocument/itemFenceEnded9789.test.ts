/**
 * amalit-server#9789 item 2 (cor:spc:030:02 (b)): a list item's fence counts as closed once its item has ended. After a `</textarea>`
 * line `escapeUnterminatedHtml` escaped such an opener although every reader kept the next part's anchor as written, and marked then lost
 * it: a later fence line, harmless before, opened a block over it. The step leaves the opener alone where the line ending the item starts HTML
 * that runs to the end of the text; elsewhere an ended item's fence is still escaped, which other bodies need (see the last cases).
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd as referencePass } from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: [string, (source: string) => string][] = [
  ['commonmark', (source) => html.render(parser.parse(source))],
  ['markdownIt', (source) => md.render(source)],
  ['marked', (source) => marked.parse(source, { async: false })],
];
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
function expectAllKeep(body: string): void {
  for (const [name, render] of readers) expect(keepsAnchor(body, render), `${name}: ${JSON.stringify(body)}`).toBe(true);
}

describe('#9789 an item fence that ended with its item is not escaped', () => {
  it.each([
    ['seed 9101', '</textarea>\n- i\n  ```\n</div>\n~~~`\n  ```'],
    ['seed 31337, two fence lines in the item', '</textarea>\n1. i\n   ```\n   ~~~~~\n</div>\n</textarea>\n  ```\n~~~'],
    ['seed 88, a text line before the tag', '</textarea>\n- i\n  ```\n `` \n</div>\n````\n  ~~~'],
  ])('%s: byte for byte as written', (_name, body) => {
    expectAllKeep(body);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(neutraliseBodyEnd(neutraliseBodyEnd(body))).toBe(body);
    expect(referencePass(body)).toBe(body);
  });

  // Where the rest is not HTML to the end, the escape is what keeps the anchor in marked.
  it.each([
    ['a type 1 end tag ends the item', '</textarea>\n- i\n  ```\n</textarea>\n~~~'],
    ['a blank line closes the HTML', '</textarea>\n1. i\n   ```\n</x>\n\n~~~'],
  ])('%s: the anchor is still kept', (_name, body) => {
    const out = neutraliseBodyEnd(body);
    expectAllKeep(out);
    expect(referencePass(body)).toBe(out);
  });

  it('a text line ends the item and no HTML follows: the opener is still escaped (marked keeps the anchor only so)', () => {
    const body = '</textarea>\n- i\n  ```\ncode\n\n  ```';
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('</textarea>\n- i\n  &#96;&#96;&#96;\ncode\n\n  ```');
    expect(keepsAnchor(out, readers[2]![1])).toBe(true);
    expect(referencePass(body)).toBe(out);
  });

  // Victor's review of #9828: bodies another generator found, where leaving the opener lost an anchor `main` keeps.
  it.each([
    ['an indented tag after text', '</textarea>\n1. i\n   ```\n  code\n  </div>\n```'],
    ['an upper-case tag after text', '</textarea>\n- i\n  ```\ncode\n<DIV>\n```'],
    ['a nested item and a comment opener after it', '<!\n\n</textarea>\n- a\n  - b\n    ```\n  ~~~~~\n<td>\n<!--'],
    ['behind a bare `<!`, a tag with a tab, then a raw-text tag', '<!\n\n</textarea>\n- a\n  - b\n  ``` js\n<div\ta>\n<title>'],
    ['behind a bare `<!`, a textarea after the item', '<!\n\n</textarea>\n- a\n  - b\n  ~~~~~\n<dd/>\n<textarea>\n# h'],
    ['a tab inside the tag that ends the item', '</script>\n- a\n- b\n  ~~~\n  - c\np: x\ntext\n<span\ta>\n```'],
    ['a tag name in mixed case after text', '</textarea>\n- i\n  ```\ncode\n</dIV>\n```'],
    ['CRLF, an iframe line ends the item', '> q\r\n\r\n</textarea>\r\n- i\r\n   ~~~x\r\n  code\r\n<iframe>\r\n\t~~~\r\n<b>x</b>\r\n> q\r\n~~~\r\n# h\r\n<x>'],
  ])('%s: the anchor is kept in every reader', (_name, body) => {
    const out = neutraliseBodyEnd(body);
    expectAllKeep(out);
    expect(referencePass(body)).toBe(out);
  });

  // A precaution, not a shown need: with a `<!` after the item the opener is escaped as before. Both forms keep the anchor on the bodies
  // generated so far; this pins which one is written.
  it('a `<!` after the HTML keeps the opener escaped', () => {
    const body = '</textarea>\n~~~x\n- b\n  ```\n<table>\n<!--\n- a';
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('</textarea>\n&#126;&#126;&#126;x\n- b\n  &#96;&#96;&#96;\n<table>\n&lt;!--\n- a');
    expectAllKeep(out);
    expect(referencePass(body)).toBe(out);
  });

  // The same step rescues a body whose later fence does stay open: the walk must go on past the ended item and find it.
  it('a later opener that stays open is still dealt with', () => {
    const body = '</textarea>\n- i\n  ```\n```';
    expect(keepsAnchor(body, readers[2]![1])).toBe(false);
    const out = neutraliseBodyEnd(body);
    expectAllKeep(out);
    expect(neutraliseBodyEnd(out)).toBe(out);
    expect(referencePass(body)).toBe(out);
  });
});
