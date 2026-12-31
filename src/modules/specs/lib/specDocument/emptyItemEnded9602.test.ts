/**
 * #9602 (cor:spc:030:02 (b)): an empty list item that has already ended (a paragraph or a column-0 fence follows its marker line), or that
 * never began (an empty marker line after a paragraph cannot interrupt it), is no item, so a fence indented two or three columns under it
 * stands at the top level. The pass took it for part of the item and left the body as it was, which loses the next anchor in commonmark.js,
 * markdown-it and marked. Each body below loses the anchor as written, with LF, with CRLF on every line and with CRLF on the last line only, and
 * keeps it with one matching closing line. An empty item that is still open and an item with text keep today's output, byte for byte.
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
const ALL = ['commonmark', 'markdownIt', 'marked'];
const F = '```';
const lf = (body: string) => body;
const crlf = (body: string) => body.replace(/\n/g, '\r\n');
const lastLineCrlf = (body: string) => `${body}\r\n`;
const ways: Array<[string, (body: string) => string]> = [['LF', lf], ['CRLF', crlf], ['only the last line in CRLF', lastLineCrlf]];
const CLOSER = /^(?:`{3,}|~{3,})$/;

describe('#9602 an empty list item that has ended or never began, then a fence indented 2-3', () => {
  const rows: Array<[string, string]> = [
    ['an empty `*` item ended by a paragraph', `*\np\n  ${F}`],
    ['an empty `-` item ended by a column-0 fence, a tilde fence under it', `-\n${F}\n  ~~~`],
    ['an empty `+` marker after a paragraph never began', `p\n+\n  ${F}`],
    ['an empty `1.` item ended by a paragraph, a fence indented three', `1.\np\n   ${F}`],
    ['an empty `2)` marker after a paragraph never began', `p\n2)\n   ~~~`],
    ['an indented empty item holds a tilde fence that stays open, and a run indented three columns ends the item (the one fence above the opener is the item\'s: `fenceHeldByItemBelowMarker`, #9601)', '  -\n    ~~~\n   ~~~'],
    ['the same under an indented item with text, a quote line between', `   - a\n     ${F}\n> q\n   ~~~`],
    ['an indented empty item held a fence that its end closed, then an item and a fence two columns in (the CRLF twin was closed only by the marker misread, #9601)', `  -\n    ${F}\ntext\n  - a\n  ${F}\n\n- a`],
  ];
  for (const [name, body] of rows) {
    for (const [way, shape] of ways) {
      it(`${name} (${way}): every reader loses the anchor as written, none after the pass, which appends one matching closing line`, () => {
        const input = shape(body);
        expect(losers(input)).toEqual(ALL);
        const out = neutraliseBodyEnd(input, () => {});
        expect(out.startsWith(input)).toBe(true);
        const added = out.slice(input.length).replace(/^\r?\n/, '');
        expect(added).toMatch(CLOSER);
        expect(losers(out)).toEqual([]);
        expect(referencePass(input, () => {})).toBe(out);
        expect(neutraliseBodyEnd(out, () => {})).toBe(out);
      });
    }
  }

  describe('an empty item that is still open, and items with text, keep their output', () => {
    const kept = [
      `*\n  ${F}`, // the fence is the open item's own content
      `-\n  x\n  ${F}`, // an item with text
      `+\n  ~~~`,
      `1.\n   ${F}`,
      `2)\n   ~~~`,
      `- a\n  ${F}`,
      '1. a\n2)\n+\n</x>\n  ~~~', // a lone tag under an ended empty item starts a type 7 block, which holds the fence line
      // #9755 (F5 of #9656): a line indented four or more is indented code, never the paragraph text an empty marker cannot interrupt, so the `+` begins an
      // item (empty and open) and the fence two columns in is its own content. markerBeginsNoItem's run is PLAIN_TEXT_LINE lines only, which start at a letter.
      `    c\n+\n  ${F}`,
      `    c\n+\n   ~~~`,
    ];
    for (const body of kept) {
      it(`${JSON.stringify(body)}: the output is the body, byte for byte`, () => {
        expect(losers(body)).toEqual([]);
        expect(neutraliseBodyEnd(body, () => {})).toBe(body);
        expect(referencePass(body, () => {})).toBe(body);
      });
    }
  });
});
