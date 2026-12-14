/** #6148: multiline raw-text start after a blank behind a bare bogus comment. */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml } from './unterminatedHtml.js';

const reader = new commonmark.Parser();
const writer = new commonmark.HtmlRenderer();
const markdownIt = new MarkdownIt({ html: true });
const RENDERERS: Record<string, (md: string) => string> = {
  'commonmark.js': (md) => writer.render(reader.parse(md)),
  'markdown-it': (md) => markdownIt.render(md),
  marked: (md) => marked.parse(md, { async: false }),
};
const lives = (body: string, renderer: string): boolean => {
  const html = RENDERERS[renderer](`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const el = document.getElementById('srv-a');
  return el !== null && el.tagName === 'A' && [...el.attributes].length === 1
    && el.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template') === null
    && (document.body.textContent ?? '').includes('Heading Z');
};
const losers = (body: string) => Object.keys(RENDERERS).filter((r) => !lives(body, r));
const ALL = Object.keys(RENDERERS);

describe('#6148', () => {
  it('keeps the following anchor in every reader', () => {
    const body = '<!\n\n<textarea\nfoo>\n<div>text</div>';
    expect(losers(body)).toEqual(ALL);
    const out = escapeUnterminatedHtml(body);
    expect(out).toContain('&lt;textarea');
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it.each([
    '<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>',
    '<!\r\n \n  <textarea\r\nfoo>\n<div>text\r\nmore</div>',
  ])('keeps the following anchor with CRLF line endings: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    const out = escapeUnterminatedHtml(body);
    expect(out).toContain('&lt;textarea');
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it.each([
    '<!\n \n<textarea\nfoo="x">\n<div>x</div>',
    '<!\n\n  <textarea\nfoo>\n<div></div>',
  ])('keeps the anchor with a blank-line and plain-div variation: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    expect(losers(escapeUnterminatedHtml(body))).toEqual([]);
  });

  it.each([
    '<!\n\n<textarea\nfoo>\n<div>text</div>\n</textarea>',
    '```\n<!\n\n<textarea\nfoo>\n<div>text</div>\n```',
    '<!\n\n    <textarea\nfoo>\n<div>text</div>',
  ])('leaves already-safe text byte-for-byte: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });
});
