/** #6202 and #6204: list state must not swallow a later body-end fence and the next anchor. */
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
  it.each([['- a\n~~~', '- a\n~~~\n~~~'], ['a\n ~~~', 'a\n ~~~\n~~~'], ['</textarea>\n- a\n ~~~', '</textarea>\n- a\n &#126;&#126;&#126;']])('already-neutralised control stays live: %j', (body, expected) => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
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


describe('held #6024 and #6029 shapes', () => {
  it.each(['</textarea>\n- a\n\n ~~~'])('keeps the anchor after %j', body => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

it('leaves the #6024 heading shape to the earlier escape pass', () => {
  const body = '</textarea>\n- a\n# h\n  ~~~';
  expect(neutraliseBodyEnd(body)).toBe(escapeUnterminatedHtml(body));
});
