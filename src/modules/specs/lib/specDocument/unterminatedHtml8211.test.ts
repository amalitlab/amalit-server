/**
 * amalit-server#8211 (items 9 and 11 of #6600), shown not fixable: these pins hold main's result, so a later fix shows as a change here.
 * Governing rule: hrn:node:hadronmemory.com:specs:cor:spc:030:02 (b). A body that loses the next anchor in a reader is named with the reader.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { judgeBodyEnd } from './render.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: (s) => html.render(parser.parse(s)),
  markdownIt: (s) => md.render(s),
  marked: (s) => marked.parse(s, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
// These pins hold what the readers installed here do (marked, commonmark, markdown-it). A red result on a reader line therefore means a
// reader changed, for example a version bump that fixed marked: revisit the pin against the new reader (the note above each block says
// what it shows); do not revert the bump to make it green, and do not read the red as a regression in the pass.
const READER_CHANGED = 'a reader changed (a marked, commonmark or markdown-it version?): revisit this pin against the new reader, do not just revert it';
// When no closing line works, `neutraliseBodyEnd` returns the body as it was and calls this callback instead of logging its warning. The pins here
// look at the returned body only, so the call is ignored and the run stays quiet.
const ignoreNoCloser = () => undefined;
const losers = (body: string) => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);

// Item 9: marked reads `- ` (one blank, nothing after it) as paragraph text, so the fences pair differently from CommonMark's. The pass
// keeps the body (#6417's safeguard: a fence between a marker and the last fence). Escaping the last fence line rescues these bodies, but the
// walk's marked model over-reports: on 20,000 random bodies of this shape it changed 666, of which 416 kept their anchor on main (a live
// fence turned into text for nothing), so no rule shipped (Bill, chat #207590).
describe('#8211 item 9, shown not fixable: a bare marker and one blank under a spaced break, then fences', () => {
  it.each([
    '</textarea>\n   - - -\n- \n   ```\n1. a\n    - c\n  ```\n  ~~~',
    '</textarea>\n   - - -\n- \n   ```\n1. a\n    - c\n  ```\n ~~~',
  ])('is kept as written and lost in marked, as on main: %j', (body) => {
    expect(losers(body), READER_CHANGED).toEqual(['marked']);
    expect(neutraliseBodyEnd(body, ignoreNoCloser)).toBe(body);
  });
  it('the spec lint does not judge it unterminated: the pass keeps the body and warns of nothing, so half (a) of the ruling does not refuse it', () => {
    expect(judgeBodyEnd('</textarea>\n   - - -\n- \n   ```\n1. a\n    - c\n  ```\n  ~~~').unterminated).toBe(false);
  });
  it('the last fence line, escaped, would keep every reader (the rescue that was not shipped)', () => {
    const escaped = '</textarea>\n   - - -\n- \n   ```\n1. a\n    - c\n  ```\n  &#126;&#126;&#126;';
    expect(losers(escaped), READER_CHANGED).toEqual([]);
  });
});

// Item 11: marked 17.0.4's blockquote tokenizer re-lexes a list inside a quote over the quote's lazy lines and splices by lengths of the
// marker-stripped text, so the quote's raw overshoots by two or three characters and eats the anchor's `<`. The pass escapes both fences.
// On a 2,000-body quote family main keeps 99.4%; escaping only the first fence rescues this body and loses others, escaping only the last the reverse.
describe('#8211 item 11, shown not fixable: a fence under a block quote that holds a list', () => {
  const body = '</textarea>\n>  -\n=\n-\n> - a\n  ```\n> - a\n~~~';
  it('main escapes both fences and marked still loses the anchor', () => {
    expect(neutraliseBodyEnd(body, ignoreNoCloser)).toBe('</textarea>\n>  -\n=\n-\n> - a\n  &#96;&#96;&#96;\n> - a\n&#126;&#126;&#126;');
    expect(losers(neutraliseBodyEnd(body, ignoreNoCloser)), READER_CHANGED).toEqual(['marked']);
  });
  it('the spec lint judges it unterminated, because the pass has to change it', () => {
    expect(judgeBodyEnd(body).unterminated).toBe(true);
  });
});
