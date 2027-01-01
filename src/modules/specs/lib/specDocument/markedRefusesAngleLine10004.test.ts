/**
 * #10004 (cor:spc:030:02 (b), follow-up of #9919): marked's `lheading` refuses a heading whose text holds ANY line that starts with `<` and ends in
 * `>` with no `>` between (its pattern `<[^\n>]+>$`), not only a line that is a tag (`</x>`, #9919). So in marked a `=` line under a paragraph
 * holding `<1 x>`, `<<!x>`, `<1 <!x>` or `<1 <?x?>` is paragraph text, not a setext underline; the walk read an underline there, the `</x>` after
 * it opened an HTML block that held the fence line, and the pass wrote no closer to a body whose fence marked holds open (and loses the next
 * anchor to). Each body below loses the anchor in marked as written and keeps it in the other two readers; the closer is the plain one, the
 * fence character three times alone on the next line, and then all three readers keep it. Bodies that keep the anchor as written stay byte for byte.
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
const L = (...lines: string[]): string => lines.join('\n');
const pass = (body: string): string => neutraliseBodyEnd(body, () => undefined);

const FIX: Array<[string, string, string]> = [
  ['the issue\'s body (<1 <!x>)', L('p', '<1 <!x>', '===', '</x>', '```x'), '\n```'],
  ['<1 x>', L('p', '<1 x>', '===', '</x>', '```x'), '\n```'],
  ['<<!x>', L('p', '<<!x>', '===', '</x>', '```x'), '\n```'],
  ['<1 <?x?>', L('p', '<1 <?x?>', '===', '</x>', '```x'), '\n```'],
  ['an autolink line (<https://x.y>)', L('p', '<https://x.y>', '===', '</x>', '```x'), '\n```'],
  ['an email autolink line (<a@b.c>)', L('p', '<a@b.c>', '===', '</x>', '```x'), '\n```'],
  ['the line on its own under a = underline', L('===', '<1 x>', '===', '</x>', '```x'), '\n```'],
  ['a tilde fence', L('p', '<1 x>', '===', '</x>', '~~~x'), '\n~~~'],
  ['a fence of four backticks (the closer is as long as the fence)', L('p', '<1 x>', '===', '</x>', '````x'), '\n````'],
  ['up to three columns of indent before the <', L('p', '   <1 x>', '===', '</x>', '```x'), '\n```'],
  ['the refused line after more paragraph text', L('p', 'q', '<1 x>', 'r', '===', '</x>', '```x'), '\n```'],
];

describe('#10004 a = line under a paragraph that holds a line starting with < and ending in > is no underline in marked', () => {
  describe('the bodies get the plain closer', () => {
    for (const [name, body, closer] of FIX) {
      describe(name, () => {
        it('loses the anchor in marked as written, and only there', () => {
          expect(keepsAnchor(body, readers.commonmark!)).toBe(true);
          expect(keepsAnchor(body, readers.markdownIt!)).toBe(true);
          expect(keepsAnchor(body, readers.marked!)).toBe(false);
        });
        it('the first run writes the fence character three times alone on the next line', () => {
          expect(pass(body)).toBe(`${body}${closer}`);
          expect(referencePass(body, () => undefined)).toBe(`${body}${closer}`);
        });
        for (const [reader, render] of Object.entries(readers)) {
          it(`${reader} keeps the anchor after it`, () => {
            expect(keepsAnchor(pass(body), render)).toBe(true);
          });
        }
        it('a second run changes nothing', () => {
          const once = pass(body);
          expect(pass(once)).toBe(once);
          expect(referencePass(once, () => undefined)).toBe(once);
        });
      });
    }
  });

  describe('where #9919 reads a real tag line differently from a paragraph line, the angle line is read the same way', () => {
    // Marked loses the anchor in these as written, on main too (a list item or quote after the line, or four columns of indent): none is this change's to
    // save. The pin is that `<1 x>` gets exactly what the tag line `<x a>` gets, which #9919's own rows pin, so the wider rule adds no second reading.
    const twins: Array<[string, string]> = [
      ['a list item after the refused line', L('p', '<1 x>', '- q', '  ===', '</x>', '```x')],
      ['a quote after the refused line', L('p', '<1 x>', '> q', '> ===', '</x>', '```x')],
      ['four columns of indent before the <', L('p', '    <1 x>', '===', '</x>', '```x')],
    ];
    for (const [name, body] of twins) {
      it(name, () => {
        const tag = body.replace('<1 x>', '<x a>');
        expect(pass(body)).toBe(pass(tag).replace('<x a>', '<1 x>'));
        expect(referencePass(body, () => undefined)).toBe(pass(body));
        expect(pass(pass(body))).toBe(pass(body));
      });
    }
  });

  describe('bodies that keep the anchor as written stay byte for byte', () => {
    const kept: Array<[string, string]> = [
      ['a line that starts with < but does not end in >', L('p', '<1 x', '===', '</x>', '```x')],
      ['a line that ends in > but does not start with <', L('p', '1 x>', '===', '</x>', '```x')],
      ['a line with a > inside it (marked\'s rule has no > between)', L('p', '<1 > x>', '===', '</x>', '```x')],
      ['the line with trailing blanks is no refused line', L('p', '<1 x> ', '===', '</x>', '```x')],
      ['the refused line in an earlier block, then a blank line', L('<1 x>', '', 'p', '===', '</x>', '```x')],
      ['plain text under its own underline', L('p', '===', '</x>', '```x')],
      ['a <div> line is an HTML block, not paragraph text', L('p', '<div>', '===', '</x>', '```x')],
    ];
    for (const [name, body] of kept) {
      describe(name, () => {
        it('the pass and the reference copy agree, and a second run changes nothing', () => {
          const once = pass(body);
          expect(referencePass(body, () => undefined)).toBe(once);
          expect(pass(once)).toBe(once);
        });
        it('every reader keeps the anchor as written, and the pass leaves the body byte for byte', () => {
          for (const [reader, render] of Object.entries(readers)) expect(keepsAnchor(body, render), reader).toBe(true);
          expect(pass(body)).toBe(body);
        });
      });
    }
  });

  describe('a raw-text start tag line is read by its own rules, not as paragraph text', () => {
    // The pass escapes some of these as it did before; the rows pin that every reader keeps the anchor after the pass and a second run changes nothing.
    for (const name of ['textarea', 'script', 'style', 'pre']) {
      it(`<${name}>`, () => {
        const body = L('p', `<${name}>`, '===', '</x>', '```x');
        const once = pass(body);
        expect(referencePass(body, () => undefined)).toBe(once);
        expect(pass(once)).toBe(once);
        for (const [reader, render] of Object.entries(readers)) expect(keepsAnchor(once, render), reader).toBe(true);
      });
    }
  });

  describe('the lines the pattern leaves to their own rules stay as the pass read them (pass and reference agree, stable, no anchor lost)', () => {
    for (const line of ['</textarea>', '</script>', '</style>', '</pre>', '<textarea>', '<script>', '<!x>', '<?x?>']) {
      it(line, () => {
        const body = L(line, '===', '</x>', '---', line, '> q', '    ~~~  ', '~~~');
        const once = pass(body);
        expect(referencePass(body, () => undefined)).toBe(once);
        expect(pass(once)).toBe(once);
        for (const [reader, render] of Object.entries(readers)) expect(keepsAnchor(once, render), reader).toBe(true);
      });
    }
  });

  // LOCAL P2 at 187af7a2: a raw-text END tag after the refused line's underline is paragraph-refused like any angle line (marked's `<[^\n>]+>$` matches it).
  // The first version left it out, so `<1 x> / === / </script> / ~~~` kept no closer, and marked lost the anchor that main's pass had saved by escaping the fence.
  describe('a raw-text end tag line after the underline', () => {
    for (const name of ['script', 'pre', 'style', 'textarea']) {
      for (const under of ['=', '===']) {
        it(`</${name}> after ${under}`, () => {
          for (const indent of ['', '  ']) {
            const body = L(`${indent}<1 x>`, under, `</${name}>`, '~~~');
            const once = pass(body);
            expect(referencePass(body, () => undefined)).toBe(once);
            expect(pass(once)).toBe(once);
            for (const [reader, render] of Object.entries(readers)) expect(keepsAnchor(once, render), reader).toBe(true);
          }
        });
      }
    }
  });
});
