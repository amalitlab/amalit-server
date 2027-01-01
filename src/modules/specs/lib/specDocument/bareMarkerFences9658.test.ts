/**
 * #9658 (cor:spc:030:02 (b)): a bare list marker (a line holding a marker and nothing after it), then fences, then a fence the walk took for part of
 * the empty item, lost the next anchor in commonmark.js, markdown-it and marked, and the pass left the body as it was (or appended the run of the wrong
 * fence). The empty item ends at the first line indented less than its content column (and its fence with it), or never began (an empty item cannot
 * interrupt a paragraph); a fence after that stands at the top level. Each body below loses the anchor as written, with LF and with CRLF, and keeps it
 * with the one closing line it is given here, exactly; a second pass changes nothing, and the reference pass writes the same.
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
const crlf = (body: string) => body.replace(/\n/g, '\r\n');

describe('#9658 a bare list marker, then fences', () => {
  // [name, body, the one closing line]
  const rows: Array<[string, string, string]> = [
    ['#9658 row 1: a paragraph indented two, then an empty marker (never began), then a fence', '  x\n+\n  ~~~', '~~~'],
    ['#9658 row 2: an empty item ended by a paragraph, a column-0 fence, a run indented three as its code', `2)\nx\n${F}\n   ~~~`, F],
    ['#9658 row 3: an empty item, a column-0 fence, a second marker, a run as its code', `1.\n${F}\n1.\n   ~~~`, F],
    ['#9658 row 4: an HTML line and fence runs of the other kind are code of the open tilde fence', `+\n~~~\n<div>\n${F}\n  ${F}`, '~~~'],
    ['#9658 row 5: a closing tag line is code too', `*\n${F}\n</x>\n   ~~~\nx`, F],
    ['an empty item holds a fence, a column-0 run of the other kind ends the item and opens its own', `-\n  ${F}\n~~~`, '~~~'],
    ['the same with a number marker and a fence indented three', `2)\n   ${F}\n~~~`, '~~~'],
    ['an indented code line is the paragraph\'s lazy line, then an empty marker never began', `x\n    ${F}\n+\n  ${F}`, F],
    ['a quote line between ends the empty item and its fence, then a fence indented three stands at the top level', `*\n  ${F}\n> q\n   ~~~`, '~~~'],
    ['a heading line between does the same', `+\n  ${F}\n# h\n   ~~~`, '~~~'],
    ['a fence run of the same kind at column 0 ends the item and its fence, and opens one of its own', `-\n  ${F}\n${F}`, F],
  ];
  for (const [name, body, closer] of rows) {
    for (const [way, shape] of [['LF', (b: string) => b], ['CRLF', crlf]] as const) {
      it(`${name} (${way}): every reader loses the anchor as written, none after the pass, which appends exactly the closing line`, () => {
        const input = shape(body);
        expect(losers(input)).toEqual(ALL);
        const out = neutraliseBodyEnd(input, () => {});
        expect(out).toBe(`${input}\n${closer}`);
        expect(losers(out)).toEqual([]);
        expect(neutraliseBodyEnd(out, () => {})).toBe(out);
        expect(referencePass(input, () => {})).toBe(out);
      });
    }
  }

  describe('what the walk leaves as it is', () => {
    it('a lone marker under the paragraph of a quote: the walk gives no answer, the body is left as it is', () => {
      const body = `> q\n-\n  ${F}`;
      expect(neutraliseBodyEnd(body, () => {})).toBe(body);
      expect(referencePass(body, () => {})).toBe(body);
    });
    // A setext underline (a lone dash under a paragraph) is not a marker: the walk answers nothing. #9975: the line-by-line models of the two families read it
    // (the fence marked holds open and the one CommonMark holds open are both the last line's run), so the run is closed once.
    it('a lone dash under a paragraph is a setext underline: the run both families hold open is closed (#9975)', () => {
      const body = `    ${F}\nx\n-\n  ${F}`;
      expect(neutraliseBodyEnd(body, () => {})).toBe(`${body}\n${F}`);
      expect(referencePass(body, () => {})).toBe(`${body}\n${F}`);
    });
  });

  describe('bodies that keep the anchor come out byte for byte', () => {
    const kept = [
      `*\n  ${F}`, // an open empty item holds its fence; the anchor ends the item
      `-\n  ${F}\n  x\n  ${F}`, // the item's fence is closed
      `*\n  ~~~\n~~~\n~~~`, // the item's fence ended with the item, and a fence of its own is closed
      `p\n+\n${F}\nx\n${F}`, // an empty marker that never began, a closed fence
    ];
    for (const body of kept) {
      it(JSON.stringify(body), () => {
        expect(losers(body)).toEqual([]);
        expect(neutraliseBodyEnd(body, () => {})).toBe(body);
        expect(neutraliseBodyEnd(crlf(body), () => {})).toBe(crlf(body));
        expect(referencePass(body, () => {})).toBe(body);
      });
    }
  });
});
