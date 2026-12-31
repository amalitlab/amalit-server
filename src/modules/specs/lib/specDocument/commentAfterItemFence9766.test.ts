/**
 * #9766 (cor:spc:030:02 (b)): a fence opened in an empty list item is ended, with the item, by a column-0 line; an HTML block that opens there and that
 * no blank line ends (a comment, a script, a style, a textarea, a processing instruction, a declaration, a CDATA section) swallows the next anchor in
 * commonmark.js, markdown-it and marked. The pass appends the one line that ends it, LF and CRLF, and a second pass changes nothing.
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


describe('#9766 an HTML block no blank line ends, opened after the fence of an empty item', () => {
  // The column-0 line ends the item and its fence; the block then opens at the top level and holds the next anchor. [name, body, the one closing line]
  const rows: Array<[string, string, string]> = [];
  for (const [marker, fence] of [['-', `  ${F}`], ['*', `  ${F}`], ['+', `  ${F}`], ['1.', `   ${F}`], ['2)', `   ${F}`], ['-', '  ~~~']] as const) {
    rows.push([`${marker} then ${fence.trim()}: a comment`, `${marker}\n${fence}\n<!--`, '-->']);
  }
  rows.push(['a comment with text after it', `-\n  ${F}\n<!-- x`, '-->']);
  rows.push(['a script', `-\n  ${F}\n<script>`, '</script>']);
  rows.push(['a style', `-\n  ${F}\n<style>`, '</style>']);
  rows.push(['a textarea', `1.\n   ${F}\n<textarea>`, '</textarea>']);
  rows.push(['a processing instruction', `*\n  ${F}\n<?`, '?>']);
  rows.push(['a declaration', `+\n  ${F}\n<!X`, '>']);
  rows.push(['a CDATA section', `2)\n   ${F}\n<![CDATA[`, ']]>']);
  rows.push(['text lines between the block start and the end of the body are inside it', `-\n  ${F}\n<!--\ntext\nmore`, '-->']);
  // A browser leaves a script, a style or a textarea only at its own closing tag, the readers end the block at any of four (#9829, blind seat).
  for (const open of ['script', 'style', 'textarea']) {
    for (const other of ['script', 'pre', 'style', 'textarea']) {
      if (other !== open) rows.push([`a ${open} block that a closing ${other} tag does not end for a browser`, `-\n  ${F}\n<${open}>\n</${other}>`, `</${open}>`]);
    }
  }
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

  describe('bodies that keep the anchor, or that this walk gives no answer to, come out byte for byte', () => {
    const kept = [
      `-\n  ${F}\n<!-- c -->`, // the comment ends on its own line
      `-\n  ${F}\n<!--\nx\n-->`, // the end line is there
      `-\n  ${F}\n<pre>`, // the anchor stays an element inside it in the three readers
      `-\n  ${F}\n<div>`, // a blank line ends it
      `-\n  ${F}\n</x>`,
      `-\n  ${F}\n<?\n<script>\np`, // a browser ends a processing instruction at the first greater-than: the anchor is an element after it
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
