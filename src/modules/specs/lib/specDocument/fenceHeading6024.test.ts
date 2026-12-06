/** #6024: a heading ends a prior list before the following fence is classified. */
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

describe('#6024 heading after list before fence', () => {
  it('neutralises the body so the next anchor survives in all readers', () => {
    const body = '</textarea>\n- a\n# h\n  ~~~';
    expect(losers(body)).toEqual(['marked']);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('keeps the safe list item fence byte-for-byte', () => {
    const body = '</textarea>\n- a\n  ~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each(['## heading', '#', ' # heading'])('a heading below the content column (%s) ends the item', heading => {
    const body = `</textarea>\n- a\n${heading}\n  ~~~`;
    expect(losers(body)).toEqual(['marked']);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('a heading at the item content column stays inside it, byte-for-byte', () => {
    const body = '</textarea>\n- a\n  # h\n  ~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

});
