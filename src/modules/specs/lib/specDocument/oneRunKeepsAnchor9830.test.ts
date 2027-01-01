/**
 * amalit-server#9830 (cor:spc:030:02 (b)): one run of the pass keeps the next part's anchor. On these bodies the first run appended an
 * empty list item with a tilde run, which saved nothing (the closing pass's walk read a fence as open where the item's end had closed
 * it), and only a second run appended the backtick run that works. The document runs the pass once.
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
describe('#9830 one run keeps the anchor', () => {
  it.each([
    ['seed 424242', '1. i\n   ```\n1. a\n  ````~\n\n- b\n<!--\n1. a\n  ~~~\n```', '\n````'],
    ['seed 31337', '- b\n   ``x\n  ```\t\n> q\n    indented\n   `````~\n~~~js\n> q\n```', '\n`````'],
  ])('%s: only the closer that works is appended', (_name, body, closer) => {
    const out = neutraliseBodyEnd(body);
    for (const [name, render] of readers) expect(keepsAnchor(out, render), `${name}: ${JSON.stringify(out)}`).toBe(true);
    expect(out.endsWith(closer), JSON.stringify(out)).toBe(true);
    expect(out).not.toContain('\n-\n  ~');
    expect(neutraliseBodyEnd(out)).toBe(out);
    expect(referencePass(body)).toBe(out);
  });

  // Known limit, not fixed: one run keeps the anchor; a second adds a closer nobody needs (seed 31337, the second body of #9830).
  it('the third body of #9830: one run is enough', () => {
    const out = neutraliseBodyEnd('1. a\n</div>\n  ~~~\n\n</textarea>\n# h\n> q\n  ```');
    for (const [name, render] of readers) expect(keepsAnchor(out, render), name).toBe(true);
  });
});
