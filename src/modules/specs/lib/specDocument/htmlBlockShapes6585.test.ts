/** #6585 (cor:spc:030:02 (b)): three HTML-block shapes #6427 did not reach, where a later fence still swallowed the next anchor. */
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

describe('#6585 three HTML-block shapes', () => {
  it.each([
    [' </textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    ['  </textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    ['   </textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    [' </div>\n- a\n\n  ~~~', all],
    ['</div>\n- a\nordinary HTML content\n- b\n\n  ~~~', all],
    ['# Heading\n</x>\n- a\n\n  ~~~', all],
    ['---\n</x>\n- a\n\n  ~~~', all],
    ['```\ncode\n```\n</x>\n- a\n\n  ~~~', all],
  ])('keeps the anchor after %j', (body, lost) => {
    expect(losers(body)).toEqual(lost);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    '    </textarea>\n- a\n\n  ~~~',
    'p\n</x>\n- a\n\n  ~~~',
  ])('stays byte for byte: %j', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #6024's pin (fenceListState6202.test.ts): the output main already gives, unchanged by the relaxed guard.
  it('the #6024 heading variant keeps its current output', () => {
    expect(neutraliseBodyEnd('</textarea>\n- a\n# h\n  ~~~')).toBe('</textarea>\n- a\n# h\n  &#126;&#126;&#126;');
  });
});
