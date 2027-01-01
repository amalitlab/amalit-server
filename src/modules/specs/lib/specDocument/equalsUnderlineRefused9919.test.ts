/**
 * #9919 (cor:spc:030:02 (b), Victor's FIT on the issue): marked's `lheading` refuses a heading whose text holds a line that is only a tag
 * (`</x>`), so in marked a `=` line under such a paragraph is paragraph text, not a setext underline. The walk read it as an underline in every
 * reader, so the `</x>` after it opened an HTML block that held the fence line, and the pass wrote no closer to a body whose fence marked holds
 * open (and loses the next anchor to). Each body below loses the anchor in marked as written; the closer is the plain one, the fence
 * character three times alone on the next line, and then all three readers keep it. Bodies that keep the anchor as written stay byte for byte.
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
  ['the minimal body', L('--', '</x>', '===', '</x>', '```x'), '\n```'],
  ['the minimal body with a tilde fence', L('--', '</x>', '===', '</x>', '~~~x'), '\n~~~'],
  ['Bindi\'s body', L('p', '    c', '--', '</x>', 'xp', 'c', '===', '</x>', '```x'), '\n```'],
  ['Bindi\'s body with a backtick line after the first </x>', L('p', '    c', '--', '</x>', '`xp', 'c', '===', '</x>', '```x'), '\n```'],
  ['Bindi\'s body with two backticks after the first </x>', L('p', '    c', '--', '</x>', '``xp', 'c', '===', '</x>', '```x'), '\n```'],
  ['the body under a = underline of its own', L('===', '</x>', '===', '</x>', '```x'), '\n```'],
  ['a fence of four backticks (the closer is as long as the fence)', L('--', '</x>', '===', '</x>', '````x'), '\n````'],
  ['a fence of five tildes', L('--', '</x>', '===', '</x>', '~~~~~x'), '\n~~~~~'],
];

describe('#9919 a = line under a paragraph that holds a tag-only line is no underline in marked', () => {
  describe('the six bodies get the plain closer', () => {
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

  describe('the refused-paragraph reading does not carry into a list item or a quote', () => {
    // A list item or a quote line starts another paragraph: the tag line above it is no part of it. These bodies lose the anchor in marked as
    // written, as they do on main, and the pass leaves them as main does (a known limit); a flag that carried would write a closer.
    const open: Array<[string, string]> = [
      ['a list item after the tag paragraph', L('p', '</x>', '- q', '  ===', '</x>', '```x')],
      ['a quote after the tag paragraph', L('p', '</x>', '> q', '> ===', '</x>', '```x')],
    ];
    for (const [name, body] of open) {
      it(name, () => {
        expect(keepsAnchor(body, readers.marked!)).toBe(false);
        expect(pass(body)).toBe(body);
        expect(referencePass(body, () => undefined)).toBe(body);
      });
    }
  });

  describe('bodies that keep the anchor as written stay byte for byte', () => {
    const kept: Array<[string, string]> = [
      ['the <div> body', L('--', '<div>', '===', '</x>', '```x')],
      ['a paragraph, a tag line and a second paragraph under their own underline', L('p', '--', '</x>', 'p', '===', '</x>', '```x')],
      ['a = underline directly under plain text', L('p', '===', '</x>', '```x')],
      ['a tag inside a text line', L('a </b> c', '===', '</x>', '```x')],
      ...['textarea', 'script', 'style', 'pre'].map((name): [string, string] => [`a raw-text end tag line (</${name}>, read by its own rules) above the underline`, L(`</${name}>`, '===', '</x>', '---', `</${name}>`, '> q', '    ~~~  ', '~~~')]),
      ['a tag-only line in an earlier block, then a blank line', L('</x>', '', 'p', '===', '</x>', '```x')],
      ['a tag line with a trailing space is no refused line in marked', L('--', '</x> ', '===', '</x>', '```x')],
      ['a tag line with a trailing tab', L('--', '</x>\t', '===', '</x>', '```x')],
      ['a tag-only line in an earlier block, a heading after the blank line', L('p', '</x>', '', '# h', 'q', '===', '</x>', '```x')],
    ];
    for (const [name, body] of kept) {
      describe(name, () => {
        for (const [reader, render] of Object.entries(readers)) {
          it(`${reader} keeps the anchor as written`, () => {
            expect(keepsAnchor(body, render)).toBe(true);
          });
        }
        it('the pass and the reference copy leave it as it is', () => {
          expect(pass(body)).toBe(body);
          expect(referencePass(body, () => undefined)).toBe(body);
        });
      });
    }
  });
});
