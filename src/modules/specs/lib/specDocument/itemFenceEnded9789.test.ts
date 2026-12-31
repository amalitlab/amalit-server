/**
 * amalit-server#9789 item 2 (cor:spc:030:02 (b)): a list item's fence counts as closed once its item has ended. After a `</textarea>`
 * line `escapeUnterminatedHtml` escaped such an opener although every reader kept the next part's anchor as written, and marked then lost
 * it: a later fence line, harmless before, opened a block over it.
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
  ])('%s: byte for byte as written', (_name, body) => {
    expectAllKeep(body);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(referencePass(body)).toBe(body);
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
