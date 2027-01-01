/**
 * #9942 (cor:spc:030:02 (b), Victor's FIT on the issue): `--` / `</x>` / `--` / `</x>` / fence keeps the anchor in CommonMark and markdown-it (the two
 * lines above the second `--` are a heading, and the second `</x>` starts an HTML block that holds the fence line) and in marked (which ends the
 * paragraph before a tag line that a dash line follows, the dashes being possibly a table's delimiter row, so the tag line starts an HTML block that
 * holds the fence line). The walk read neither, and the pass appended a closer no reader needed. Only a dash underline, never `===`: marked reads that
 * as paragraph text (#9919), and the closer #9947 gave those bodies stays. The new reading is asked in one place, whether the body is settled, and where
 * it finds something hidden the pass goes on with main's reading: a body that is not settled gets the closer it got before (each row below the first group).
 * Not where a raw-text tag stands in the body (the seed run found four bodies lost there).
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

const KEEP: Array<[string, string]> = [
  ['the minimal body', L('--', '</x>', '--', '</x>', '```x')],
  ['a paragraph line above', L('p', '</x>', '--', '</x>', '```x')],
  ['<y> as the first tag', L('p', '<y>', '--', '</x>', '```x')],
  ['a tilde fence', L('p', '</x>', '--', '</x>', '~~~x')],
  ['two tag lines above (only the second starts the block)', L('p', '</x>', '</x>', '--', '</x>', '```x')],
  ['three spaces before the dashes', L('p', '</x>', '   --', '</x>', '```x')],
  ['blanks after the dashes', L('p', '</x>', '-- ', '</x>', '```x')],
  ['five dashes', L('p', '</x>', '-----', '</x>', '```x')],
  ['a body with carriage returns', L('p', '</x>', '--', '</x>', '```x').replace(/\n/g, '\r\n')],
  ['an open tag with an attribute', L('p', '<x a>', '--', '</x>', '```x')],
];
const PLAIN: Array<[string, string, string]> = [
  ['no second tag after the dashes', L('--', '</x>', '--', '```x'), '\n```'],
  ['a paragraph above, no second tag', L('p', '</x>', '--', '```x'), '\n```'],
  ['a line of text after the dashes', L('p', '</x>', '--', 'q', '```x'), '\n```'],
  ['a blank line after the dashes', L('p', '</x>', '--', '', '```x'), '\n```'],
  ['a single dash (not done here: the walk reads no bare - as an underline, #9916)', L('p', '</x>', '-', '</x>', '```x'), '\n```'],
  ['the = twin (#9947)', L('p', '</x>', '===', '</x>', '```x'), '\n```'],
  ['the = twin with --, as #9947 has it', L('--', '</x>', '===', '</x>', '```x'), '\n```'],
  ['the = twin with a tilde fence', L('--', '</x>', '===', '</x>', '~~~x'), '\n~~~'],
  ['no tag line, two dash lines (the count still holds)', L('p', '--', 'q', '--', '```x'), '\n```'],
  ['no tag line above the first dash line, a tag after the second (the count still holds)', L('p', '--', 'q', '--', '</x>', '```x'), '\n```'],
  ['a tag line, text, then a second dash line', L('p', '--', '</x>', 'q', '--', '</x>', '```x'), '\n```'],
  ['a tag line that is not directly above the dashes', L('p', '</x>', 'q', '--', '</x>', '```x'), '\n```'],
  ['a raw-text end tag in the body (the new reading is not asked)', L('</textarea>', '---', '- b', '--', '</x>', '-- ', '```x'), '\n```~`'],
  ['a raw-text end tag, minimal', L('---', '</textarea>', '- a', '</x>', '-- ', ' ```'), '\n```~`'],
  ['a quote above the tag line', L('> q', '</x>', '--', '</x>', '```x'), '\n```'],
  ['an ordered item after the dashes (the body is not plain: the new reading is not asked)', L('code', '</x>', '-- ', '===', '1. i', '   ```', ' `````~', ' ```', '==='), '\n`````'],
  ['a quote above and a quote below (the body is not plain)', L('```', '    indented', '   ````~', '> q', '</x>', '   --', '    indented', '> q', '```'), '\n````~`'],
  // Victor's run at 1a32a28b: a body with a `|`, a tab or a line of only `=` is not asked (each lost an anchor the readers keep on main). The outputs are main's.
  ['a `|` line (a table row)', L('<x>y', '|-|', '<y>', '  --', '</x>', '=', '<x>y', '````'), '\n````'],
  ['a tab after the dashes', L(': d', '<y>', '--\t', '=', '<b>', '----', '   ~~~'), '\n~~~'],
  ['a line of only =', L('-', '  --', '<b>', '--', '<y>', '===', '~~~'), '\n~~~'],
  ['a table row and no = line', L('', '*e*', '|-|', '<y>', '  --', '</x>', '-- ', '<!-- c -->', '```'), '\n```'],
  ['a quote line in the body', L('p', '</x>', '--', '> q', '```x'), '\n```'],
];

describe('#9942 a dash underline under a paragraph that holds a tag-only line', () => {
  it('a <style> line the escape stage changed, a tab after the dashes: the output of main, all readers keep the anchor', () => {
    const body = L('<style>', '<y>', '--\t', '--', '<x a="1">', '---', '   ~~~');
    const out = L('&lt;style>', '<y>', '--\t', '--', '<x a="1">', '---', '   ~~~', '~~~');
    expect(pass(body)).toBe(out);
    expect(referencePass(body, () => undefined)).toBe(out);
    for (const render of Object.values(readers)) expect(keepsAnchor(out, render)).toBe(true);
  });

  describe('bodies that keep the anchor as written stay byte for byte', () => {
    for (const [name, body] of KEEP) {
      describe(name, () => {
        for (const [reader, render] of Object.entries(readers)) {
          it(`${reader} keeps the anchor as written`, () => {
            expect(keepsAnchor(body, render)).toBe(true);
          });
        }
        it('the pass and the reference copy write nothing', () => {
          expect(pass(body)).toBe(body);
          expect(referencePass(body, () => undefined)).toBe(body);
        });
      });
    }
  });

  describe('bodies a reader loses stay closed with the plain closer', () => {
    for (const [name, body, closer] of PLAIN) {
      describe(name, () => {
        it('the pass and the reference copy write the fence character three times alone', () => {
          expect(pass(body)).toBe(`${body}${closer}`);
          expect(referencePass(body, () => undefined)).toBe(`${body}${closer}`);
        });
        for (const [reader, render] of Object.entries(readers)) {
          it(`${reader} keeps the anchor after it`, () => {
            expect(keepsAnchor(pass(body), render)).toBe(true);
          });
        }
      });
    }
  });
});
