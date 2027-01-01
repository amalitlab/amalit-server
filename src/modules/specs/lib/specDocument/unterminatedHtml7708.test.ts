/**
 * #7708 (cor:spc:030:02 (b)): the crossed closer. Where CommonMark and marked each hold a fence of the other character (a tab after a closer
 * closes for CommonMark, not for marked; a tilde after a backtick closer the reverse), the pass closes both with three lines: a bare run of one
 * character, the other character's run with `x` after it, a bare run of that character. htmlBlockShapes6585.test.ts pins the two bodies it
 * fixes. This file pins what keeps it from reaching further: the crossed lines are judged with an item's continuation-line fence placed in the
 * item (#7593's reading). Every body below came from the old-against-new run over generated bodies, where the plain reading took a crossed
 * closer; each is returned as main returns it (unchanged), with the same readers losing the anchor as on the raw body.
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

describe('#7708 the crossed closer reaches only where the item reading needs it', () => {
  // The first `lost` column is what the readers do with the RAW body today; after a reader upgrade a failure there means the reader changed.
  it.each<[string, string, string[]]>([
    // [name, body, lost on the raw body (and after the pass: the body comes back unchanged)]
    // The item reading finds the anchor live in the text itself, so no crossed closer is tried: these bodies keep the anchor, and the plain
    // reading's closer would be a change rule (b) does not allow.
    ['an item fence ended by a type 6 block line, then a closer with a tilde', '- i\n  ```\n</div>\n ````~\n~~~js', []],
    ['an ordered item fence, a type 6 block, a closer with a tab', '1. i\n   ```\n</div>\n<div>\n`````\t\n1. i\n   ```\n~~~', []],
    ['an item fence ended by a textarea line, then a closer with a tab', '- i\n  ```\n</textarea>\n~~~\n `````\t\n~~~', []],
    ['an ordered item fence under a tab closer, marked alone losing it', '~~~js\n ~~~~\t\n1. i\n   ```\np\n  ~~~\n~~~', ['marked']],
  ])('%s', (_name, body, lost) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(body);
    expect(losers(out)).toEqual(lost);
  });

  // Marked holds the last fence inside the item: the crossed lines' column-0 run would end the item and open a fence that takes the anchor. #9682: CommonMark and
  // markdown-it hold the first fence open and marked holds none at the top level (only G), so `Gx`, then `G` keeps the anchor in all three; these came back as written until then.
  it.each<[string, string, string]>([
    ['marked closes on the tilde closer and holds the last fence in the item', '```\n `````~\n- b\n   ~~~', '\n```x\n```'],
    ['the same with a longer opener and a two-space fence', '```` \n `````~\n- b\n  ~~~', '\n````x\n````'],
  ])('#9682: %s', (_name, body, append) => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}${append}`);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });
});
