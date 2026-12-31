/**
 * #9805 (cor:spc:030:02 (b)): a body whose outer item's fence stands above a nested list item's line keeps the anchor in all three readers, and the
 * end-of-body pass must leave it as it is. The item reading kept one content column (the last marker line's), so a nested `  - q` moved it to
 * column 4 and the fence at indent 2 (the outer item's own content column) was no longer read as the item's: the guard of #9704 did not hold and
 * the pass appended a closer (`\n~~~`) to a body that was fine.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: s => html.render(parser.parse(s)),
  markdownIt: s => md.render(s),
  marked: s => marked.parse(s, { async: false }),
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
const pass = (body: string) => neutraliseBodyEnd(body, () => undefined);

const CLOSED = '# h\n```\nc\n```';
const rows: Array<[string, string]> = [
  ['a nested - item', `- a\n  - q\n  ~~~\n${CLOSED}`],
  ['a nested ordered item', `- a\n  1. q\n  ~~~\n${CLOSED}`],
  ['a nested item one column deeper (a space more)', `1. a\n   - q\n   ~~~\n${CLOSED}`],
  ['a nested item with a backtick fence', `- a\n  - q\n  \`\`\`\n${CLOSED.replace(/`/g, '~')}`],
  ['two levels of nesting', `- a\n  - q\n    - r\n  ~~~\n${CLOSED}`],
];

describe('#9805 a nested list item above the outer item\'s fence leaves the body as it is', () => {
  it.each(rows)('%s: the body keeps the anchor in all three readers', (_n, body) => {
    expect(losers(body)).toEqual([]);
  });

  it.each(rows)('%s: the pass and the mirror leave it unchanged', (_n, body) => {
    expect(pass(body)).toBe(body);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });

  it.each([
    ['a quote in place of the nested item', `- a\n  > q\n  ~~~\n${CLOSED}`],
    ['text in place of the nested item', `- a\n  x\n  ~~~\n${CLOSED}`],
  ])('control, %s: unchanged', (_n, body) => {
    expect(pass(body)).toBe(body);
  });

  it('a second pass changes nothing', () => {
    for (const [, body] of rows) expect(pass(pass(body))).toBe(pass(body));
  });
});
