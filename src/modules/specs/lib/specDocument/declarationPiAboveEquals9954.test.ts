/**
 * #9954 (cor:spc:030:02 (b), Victor's FIT on the issue): marked's `lheading` refuses a heading whose text holds a line `<[^\n>]+>$`, and that
 * holds for a declaration (`<!DOCTYPE x>`) and a processing instruction (`<?x?>`) as it does for a tag (#9919). In marked `p` / declaration / `===`
 * is one paragraph, so the `</x>` after it cannot open an HTML block and the fence line opens a real fence that holds the next anchor; the walk read
 * the `=` line as an underline, and the closer it wrote (a backtick run and a fence line) left marked losing the anchor. The closer is the plain one.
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

const KINDS: Array<[string, string]> = [['a declaration', '<!DOCTYPE x>'], ['a processing instruction', '<?x?>']];
const FENCES: Array<[string, string, string]> = [['a backtick fence', '```x', '\n```'], ['a tilde fence', '~~~x', '\n~~~']];

describe('#9954 a declaration or a processing-instruction line above a = line', () => {
  for (const [kindName, kind] of KINDS) {
    for (const [fenceName, fence, closer] of FENCES) {
      const body = L('p', kind, '===', '</x>', fence);
      describe(`${kindName}, ${fenceName}`, () => {
        it('loses the anchor in all three readers as written', () => {
          for (const render of Object.values(readers)) expect(keepsAnchor(body, render)).toBe(false);
        });
        it('the first run writes the fence character three times alone on the next line (pass and reference copy)', () => {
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
  }

  describe('bodies that stay as they are (the closer main writes, or nothing)', () => {
    const SAME: Array<[string, string, string]> = [];
    for (const [kindName, kind] of KINDS) {
      SAME.push([`${kindName}: the same with a dash underline`, L('p', kind, '--', '</x>', '```x'), '\n```']);
      SAME.push([`${kindName}: without the second </x>`, L('p', kind, '===', '```x'), '\n```']);
      SAME.push([`${kindName}: without p (raw HTML of its own as the first line of a block)`, L(kind, '===', '</x>', '```x'), '\n```']);
      SAME.push([`${kindName}: without the fence line (nothing is added)`, L('p', kind, '===', '</x>'), '']);
    }
    SAME.push(['a CDATA section line is no such line', L('p', '<![CDATA[x]]>', '===', '</x>', '```x'), '\n```']);
    SAME.push(['a processing instruction that does not start the line (nothing is added)', L('p', 'a <?x?>', '===', '</x>', '```x'), '']);
    // Text after the `>` makes it no refused line (marked's rule ends at the `>`); the closer is the one main writes, and not this issue's.
    SAME.push(['a processing instruction with text after it', L('p', '<?x?> y', '===', '</x>', '```x'), '\n```~\n```']);
    SAME.push(['a declaration with text after it', L('p', '<!DOCTYPE x> y', '===', '</x>', '```x'), '\n```~\n```']);
    // The line that starts the text is raw HTML of its own, so the paragraph under it (`p` / `===`) is a heading in every reader: nothing is added.
    SAME.push(['a processing instruction that starts the body, a heading below it (nothing is added)', L('<?x?>', 'p', '===', '</x>', '```x'), '']);
    for (const [name, body, closer] of SAME) {
      it(name, () => {
        expect(pass(body)).toBe(`${body}${closer}`);
        expect(referencePass(body, () => undefined)).toBe(`${body}${closer}`);
        for (const render of Object.values(readers)) expect(keepsAnchor(pass(body), render)).toBe(true);
      });
    }
  });

  // QA (Colette) P2: main's escape stage reads a `=` line as an underline, and it saved this body (it escapes the item's fence); the refused-paragraph reading
  // in that stage took the escape away, and the closers find nothing for it. The escape keeps main's reading, so the output is main's (pinned as it is).
  it('an item fence that main escapes stays escaped (the escape stage keeps its reading of the = line)', () => {
    const body = L('code', '<?x?>', '===', '</textarea>', '1. i', '   ```', '  ~~~');
    const out = L('code', '<?x?>', '===', '</textarea>', '1. i', '   &#96;&#96;&#96;', '  &#126;&#126;&#126;');
    expect(pass(body)).toBe(out);
    expect(referencePass(body, () => undefined)).toBe(out);
    for (const render of Object.values(readers)) expect(keepsAnchor(out, render)).toBe(true);
  });

  // BLIND (Joshua) P2: where the line is no paragraph line, or the paragraph has more lines, the boundary of `prevKindBefore === 'other'`.
  // Each keeps the anchor in all three readers after the pass; the first group is the plain closer the new reading brings (main writes the
  // odd closer, or nothing), the second is the closer main writes (the line starts a block of its own, so nothing is different).
  describe('the paragraph above the line', () => {
    const D = '<!DOCTYPE x>';
    const P = '<?x?>';
    const NEW: Array<[string, string]> = [
      ['a paragraph of two lines above it', L('p', 'q', P, '===', '</x>', '```x')],
      ['a line between it and the underline', L('p', P, 'q', '===', '</x>', '```x')],
      ['indented by one space', L('p', ` ${D}`, '===', '</x>', '```x')],
      ['indented by three spaces', L('p', `   ${P}`, '===', '</x>', '```x')],
      ['a body with carriage returns', L('p', D, '===', '</x>', '```x').replace(/\n/g, '\r\n')],
    ];
    for (const [name, body] of NEW) {
      it(`${name}: the plain closer`, () => {
        expect(pass(body).slice(body.length)).toBe('\n```');
        expect(referencePass(body, () => undefined)).toBe(pass(body));
        for (const render of Object.values(readers)) expect(keepsAnchor(pass(body), render)).toBe(true);
      });
    }
    // QA's carry at f68e6fc2 (P3): a body that keeps its anchor as written stays byte for byte: the escape stage must not read a `===` under a tag line as an
    // underline (the first fix switched the whole `=` gate off there and escaped the two fence lines).
    it('a tag line, `===` and a raw-text end tag above an item fence: no escape, as main (the body keeps its anchor)', () => {
      const body = L('- b', '<x>', '===', '</textarea>', '  ~~~', '  ```');
      expect(pass(body)).toBe(body);
      expect(referencePass(body, () => undefined)).toBe(body);
      for (const render of Object.values(readers)) expect(keepsAnchor(pass(body), render)).toBe(true);
    });
    const OLD: Array<[string, string, string]> = [
      ['after a blank line', L('p', '', D, '===', '</x>', '```x'), '\n```'],
      ['after a heading', L('# h', D, '===', '</x>', '```x'), '\n```'],
      ['after a closed fence', L('```', 'c', '```', D, '===', '</x>', '```x'), '\n```'],
      ['after a quote', L('> q', D, '===', '</x>', '```x'), '\n```'],
      ['indented by four spaces (a code line in the paragraph)', L('p', `    ${P}`, '===', '</x>', '```x'), '\n```'],
      ['after an HTML block (nothing is added)', L('<div>', P, '===', '</x>', '```x'), ''],
    ];
    for (const [name, body, closer] of OLD) {
      it(`${name}: as main`, () => {
        expect(pass(body)).toBe(`${body}${closer}`);
        expect(referencePass(body, () => undefined)).toBe(`${body}${closer}`);
        for (const render of Object.values(readers)) expect(keepsAnchor(pass(body), render)).toBe(true);
      });
    }
  });
});
