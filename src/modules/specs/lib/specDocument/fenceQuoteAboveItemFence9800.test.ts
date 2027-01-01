/**
 * #9800 (cor:spc:030:02 (b), family 1): an item's fence under an indented quote line (a quote that stands inside the item, at its content column), then a
 * line that ends the item, then a run of fence characters that nothing closes. `fenceHeldByItemBelowMarker` read the quote line as an item-ending
 * line whatever its indent and answered "not held", so the pass wrote nothing and all three readers lost the next anchor, where its plain twin
 * (`  x` in place of `  > q`) got the closer.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { neutraliseBodyEnd as referencePass } from '../../test/bodyEndReference.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: (source) => html.render(parser.parse(source)),
  markdownIt: (source) => md.render(source),
  marked: (source) => marked.parse(source, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null && (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string): string[] => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);
const pass = (body: string): string => neutraliseBodyEnd(body, () => {});
const F = '```';

const rows: Array<[string, string, string]> = [
  ['the issue body', `- a\n  > q\n  ~~~\n# h\n  ${F}`, F],
  ['a longer last run', `- a\n  > q\n  ~~~\n# h\n  ${F}\``, `${F}\``],
  ['an ordered item', `1. a\n   > q\n   ~~~\n# h\n  ${F}`, F],
  ['a backtick fence and a tilde last run', `- a\n  > q\n  ${F}\n# h\n  ~~~`, '~~~'],
  ['a heading line indented into the item above the fence', `- a\n  # q\n  ~~~\n# h\n  ${F}`, F],
];

describe('#9800 an indented quote line above the held fence', () => {
  it.each(rows)('%s: the pass appends the closer, the mirror agrees, and no reader loses the anchor', (_n, body, closer) => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(pass(body)).toBe(`${body}\n${closer}`);
    expect(referencePass(body, () => {})).toBe(pass(body));
    expect(losers(pass(body))).toEqual([]);
    expect(pass(pass(body))).toBe(pass(body));
  });

  // The quote line at column 0 to 1 is not in the item: it ends it, the fence is no item's, and these bodies keep what they get today.
  it.each([
    ['a quote at column 0 ends the item', `- a\n> q\n  ~~~\n# h\n  ${F}`],
    ['a closed fence after the quote keeps the anchor', `- a\n  > q\n  ~~~\n# h\n${F}\nx\n${F}`],
  ])('control, %s: unchanged by the fix', (_n, body) => {
    expect(referencePass(body, () => {})).toBe(pass(body));
  });
});
