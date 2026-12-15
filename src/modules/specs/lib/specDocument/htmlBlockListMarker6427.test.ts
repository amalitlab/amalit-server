/** #6427: a list marker inside an HTML block is a line of that block, not a list item, so a later fence at the top level is closed at the body end. */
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

describe('#6427 list marker inside an HTML block', () => {
  it.each([
    ['</div>\n- a\n\n  ~~~', ['commonmark', 'markdownIt', 'marked']],
    ['</textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    ['</textarea>\n- a\n\n  ```', ['commonmark', 'markdownIt']],
  ])('keeps the anchor after %j', (body, lost) => {
    expect(losers(body)).toEqual(lost);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each(['<!-- x -->\n\n- a\n\n  ~~~', '<!-- x -->\n\n- a\n  ~~~'])('a real list after an HTML block stays byte for byte: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6427 delta: what opens an HTML block', () => {
  // A tag-looking line in a closed fence or comment opens nothing: the later list is a real one (local seat, #6540).
  it.each([
    '```\n<div>\n```\n- a\n\n  ~~~',
    '<!--\n<div>\n-->\n- a\n\n  ~~~',
    '<!-- x -->\n</div>\n\n- a\n\n  ~~~',
    '```\n\n</x>\n```\n- a\n\n  ~~~',
    '<div>x</div>\n\n- a\n\n  ~~~',
    '</x y="a">\n- a\n\n  ~~~',
    'p\n</x>\n- a\n\n  ~~~',
  ])('a real list after a closed fence or comment stays byte for byte: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([
    ['</div>\n- a\n- b\n\n  ~~~', ['commonmark', 'markdownIt', 'marked']],
    ['</textarea>\n- a\n- b\n\n  ~~~', ['commonmark', 'markdownIt']],
    ['</div>\n1. a\n- b\n\n  ~~~', ['commonmark', 'markdownIt', 'marked']],
    ['<div>\n- a\n\n  ~~~', ['commonmark', 'markdownIt', 'marked']],
    ['</x>\n- a\n\n  ~~~', ['commonmark', 'markdownIt', 'marked']],
  ])('several marker lines in one block: %j', (body, lost) => {
    expect(losers(body)).toEqual(lost);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    ['</div>\n\n- a\n\n  ~~~', '</div>\n\n- a\n\n  ~~~'],
    ['</div>\n- a\n\n- b\n\n  ~~~', '</div>\n- a\n\n- b\n\n  ~~~'],
    ['<pre>\n- a\n\n  ~~~', '&lt;pre>\n- a\n\n  ~~~'],
  ])('a marker line outside the block is a list item: %j', (body, expected) => {
    expect(neutraliseBodyEnd(body)).toBe(expected);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // Blind and local seats (#6540): the backward scan was quadratic in a long run of marker lines. Quadratic is seconds here; linear is a fraction of one.
  it('a long run of marker lines behind a type 7 tag is linear', () => {
    const body = `</x>\n${'- a\n'.repeat(40000)}\n  ~~~`;
    const start = Date.now();
    neutraliseBodyEnd(body);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
