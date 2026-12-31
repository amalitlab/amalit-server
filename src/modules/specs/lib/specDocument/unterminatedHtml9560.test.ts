/**
 * #9560 (cor:spc:030:02 (b)): an unterminated `<!--` on the line after a fence opened in a list item. The column-0 line ends the item and the item's fence
 * with it (CommonMark 5.2), so every reader opens an HTML comment there that nothing ends. The walk kept the fence open to the end of the text and read the
 * line as code, so it escaped nothing. Judged in commonmark.js, markdown-it and marked, each body followed by the anchor and a heading.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml, neutraliseBodyEnd } from './unterminatedHtml.js';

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
const quiet = () => {};

describe('#9560 a `<!--` after a fence that a list item\'s end closed', () => {
  // The issue's four rows: every body loses the anchor in all three readers as written, and the pass wrote it back unchanged (or escaped only the first opener).
  it.each<[string, string, string]>([
    ['a dash item, backtick fence', '- i\n  ```\n<!--', '- i\n  ```\n&lt;!--'],
    ['an ordered item', '1. i\n   ```\n<!--', '1. i\n   ```\n&lt;!--'],
    ['a tilde fence, a fence indented past the content column', '- b\n   ~~~\n<!--', '- b\n   ~~~\n&lt;!--'],
    ['an earlier `<!--` is escaped, the later one was not', '<!--\n- i\n  ```\n<!--', '&lt;!--\n- i\n  ```\n&lt;!--'],
  ])('%s', (_name, body, out) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  // A fence that CommonMark itself still holds open keeps escaping nothing inside it.
  it.each<[string, string]>([
    ['a top-level fence', '```\n<!--'],
    ['a tilde fence', '~~~\n<!--'],
    ['an item fence, the line indented into the item', '- i\n  ```\n  <!--'],
    ['an item fence the next item line does not end', '- i\n  ```\n  x\n  <!--'],
  ])('leaves a `<!--` inside a fence still open: %s', (_name, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });

  it('writes the same output as before for a body with no item fence', () => {
    expect(escapeUnterminatedHtml('a\n<!--')).toBe('a\n&lt;!--');
    expect(escapeUnterminatedHtml('- i\n<!--')).toBe('- i\n&lt;!--');
  });
});
