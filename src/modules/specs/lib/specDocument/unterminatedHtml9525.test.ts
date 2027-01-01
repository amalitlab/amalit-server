/**
 * #9525 (cor:spc:030:02 (b)): a tilde fence holding a `~~~` run followed by a backtick (an opener's info string, never a closer), then a
 * backtick run. The readers lose the next anchor on the raw body; #7708's crossed closer (#9522) already closes it, so this file pins the
 * issue's rows and its neighbour with their exact output. Re-measured with #9516's sort on main 28bfca5fb3: no body of this shape is left.
 */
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
const quiet = () => {};

describe('#9525 a `~~~` run with a backtick inside a tilde fence, then a backtick run', () => {
  // The `lost` column is what the readers do with the RAW body today; after a reader upgrade a failure there means the reader changed.
  it.each<[string, string, string[], string]>([
    // [name, body, lost on the raw body, exact output]
    ['three tildes and a backtick', '~~~\n~~~`\n```', ['commonmark', 'markdownIt', 'marked'], '~~~\n~~~`\n```\n```\n~~~x\n~~~'],
    ['four tildes and a backtick', '~~~\n~~~~`\n```', ['commonmark', 'markdownIt', 'marked'], '~~~\n~~~~`\n```\n````\n~~~~x\n~~~~'],
    ['the backtick line indented one column', '~~~\n ~~~`\n```', ['commonmark', 'markdownIt', 'marked'], '~~~\n ~~~`\n```\n```\n~~~x\n~~~'],
    ['three tildes and a backtick, CRLF', '~~~\r\n~~~`\r\n```', ['commonmark', 'markdownIt', 'marked'], '~~~\r\n~~~`\r\n```\n```\n~~~x\n~~~'],
    // The neighbour: no backtick run after the line, so only the tilde fence is open; it gets `~~~x` and `~~~` as before #9522.
    ['the neighbour, no backtick run after', '~~~\n~~~`', ['commonmark', 'markdownIt'], '~~~\n~~~`\n~~~x\n~~~'],
  ])('%s', (_name, body, lost, output) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(output);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });
});
