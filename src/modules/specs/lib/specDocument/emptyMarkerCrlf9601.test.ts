/**
 * #9601 (cor:spc:030:02 (b)): an empty list-marker line (`-`, `*`, `+`, `1.`, `2)`) that ends in CRLF was read as a non-empty one, so the pass
 * changed a CRLF body differently from its LF twin, and a closer it appended made a fence that loses the next anchor in all three readers.
 * Each body below keeps the anchor as written, with LF and with CRLF; the pass leaves both as they are (an empty item that is still open, or one
 * that an item with text of its own makes no different). The last block holds the CRLF = LF oracle: the CRLF output with CRLF folded to LF is the LF twin's.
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
const F = '```';
const crlf = (body: string) => body.replace(/\n/g, '\r\n');
const fold = (s: string) => s.replace(/\r\n/g, '\n');

describe('#9601 an empty list marker line that ends in CRLF', () => {
  const kept = [
    `*\n  ${F}`,
    `-\n  ${F}`,
    `+\n  ${F}`,
    `1.\n   ${F}`,
    `2)\n   ${F}`,
    '-\n  ~~~',
    `-\n  x\n  ${F}`,
    `-\n  x\n  ~~~`,
    `- a\n-\n  ${F}`,
  ];
  for (const body of kept) {
    it(`${JSON.stringify(body)}: keeps the anchor with LF and CRLF, and the pass leaves both as they are`, () => {
      expect(losers(body)).toEqual([]);
      expect(losers(crlf(body))).toEqual([]);
      expect(neutraliseBodyEnd(body, () => {})).toBe(body);
      expect(neutraliseBodyEnd(crlf(body), () => {})).toBe(crlf(body));
      expect(referencePass(crlf(body), () => {})).toBe(crlf(body));
    });
  }

  it('a body that ends in a blank line, and trailing spaces after the marker', () => {
    for (const body of [`*\n  ${F}\n`, `-  \n  ${F}`, `-\t\n  ${F}`]) {
      expect(neutraliseBodyEnd(crlf(body), () => {})).toBe(crlf(neutraliseBodyEnd(body, () => {})));
    }
  });

  describe('a CRLF body gets the change its LF twin gets', () => {
    const rows = [
      '*\np\n  ```', '-\n```\n  ~~~', 'p\n+\n  ```', '1.\np\n   ```', 'p\n2)\n   ~~~',
      '-\n\n  ```', '1.\n  ```', '- a\n> q\n  ```', '*\n</x>\n- a\n~~~', '  -\n  - a\n-  \nx\n   ~~~', '*\n  ```\n  x', '1.\n   ```\n```',
    ];
    for (const body of rows) {
      it(JSON.stringify(body), () => {
        const lf = neutraliseBodyEnd(body, () => {});
        const cr = neutraliseBodyEnd(crlf(body), () => {});
        expect(fold(cr)).toBe(lf);
        expect(losers(cr)).toEqual(losers(lf));
        expect(referencePass(crlf(body), () => {})).toBe(cr);
      });
    }
  });
});
