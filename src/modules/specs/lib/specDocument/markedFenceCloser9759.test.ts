/**
 * #9759 (cor:spc:030:02 (b)): a body that ends in a lone CR (a CR with no LF after it) already ends its last line. The held-fence closer used to add the
 * body's own line ending after that CR, and on a CRLF body that is `\r` then `\r\n`: an empty line between the opener and the closer, after which
 * commonmark and markdown-it lost the anchor that only marked lost before. The closer now completes the CR with `\n` alone, so the lone CR and the
 * `\n` are one CRLF, and then writes the run. Only the held-fence closer (#9529) writes after a lone CR: #9530's walk leaves a bare CR to the other passes.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: (s) => html.render(parser.parse(s)),
  markdownIt: (s) => md.render(s),
  marked: (s) => marked.parse(s, { async: false }),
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
const pass = (body: string) => neutraliseBodyEnd(body, () => undefined);

describe('#9759 a lone trailing CR on a CRLF body', () => {
  // Mutant: the lead after a lone CR back to the body's own line ending (`bodyLineEnding(text)`): the first row is red (`\r\n` after the CR) and so is the
  // parity row.
  it.each([
    ['M1', '- b\r\n</div>\r\n~~~\r'],
    ['M1, a backtick run', '- b\r\n</div>\r\n```\r'],
    ['M1, a longer run', '- b\r\n</div>\r\n````\r'],
    ['M2', '- b\r\n    ````x\r\n</x>\r\n ````\r'],
  ])('%s: the CR is completed with LF and the run follows; all three readers keep the anchor', (_name, body) => {
    const run = /(`{3,}|~{3,})\r$/.exec(body)![1]!;
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}\n${run}`);
    expect(losers(pass(body))).toEqual([]);
    expect(pass(pass(body))).toBe(pass(body));
  });

  it('the body is kept whole, only appended to, and the closer starts with the LF that completes the CR', () => {
    const body = '- b\r\n</div>\r\n~~~\r';
    const out = pass(body);
    expect(out.startsWith(body)).toBe(true);
    expect(out.slice(body.length)).toBe('\n~~~');
    expect(out.slice(body.length - 1, body.length + 1)).toBe('\r\n');
  });
});

describe('#9759 what does not change', () => {
  // The LF body with a lone CR was already right (the body's line ending is `\n`): pinned, so the fix cannot move it.
  it('a lone trailing CR on an LF body: the closer is LF and the run, as before', () => {
    const body = '- b\n</div>\n~~~\r';
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(losers(pass(body))).toEqual([]);
  });

  it('a CRLF body that ends in CRLF, and one that ends in no line end, take the body\'s own line ending as before', () => {
    expect(pass('- b\r\n</div>\r\n~~~\r\n')).toBe('- b\r\n</div>\r\n~~~\r\n~~~');
    expect(pass('- b\r\n</div>\r\n~~~')).toBe('- b\r\n</div>\r\n~~~\r\n~~~');
  });

  it('a mixed body whose last line end is a lone CR: completed with LF alone', () => {
    const body = '- b\n</div>\r\n~~~\r';
    expect(pass(body)).toBe(`${body}\n~~~`);
  });

  it('the reference pass (a mirror: a drift guard, not an oracle) writes the same on these bodies', () => {
    for (const body of ['- b\r\n</div>\r\n~~~\r', '- b\n</div>\n~~~\r', '- b\r\n</div>\r\n~~~\r\n', '- b\r\n</div>\r\n~~~', '- b\n</div>\r\n~~~\r']) {
      expect(reference.neutraliseBodyEnd(body, () => undefined), JSON.stringify(body)).toBe(pass(body));
    }
  });
});

describe('#9759 over generated bodies, in both line endings, with and without a lone trailing CR', () => {
  // A small LCG, so the table is the same on every run. The held-fence shapes (an item, a closing tag, a fence opener) with the neighbours the rule must
  // leave alone. The property: the output is the body plus appended text, a second pass changes nothing, no reader that kept the anchor loses it, and a
  // body that ends in a lone CR on a CRLF body takes `\n` and not `\r\n` as the first appended character.
  const SKELETON = ['- b\n</div>', '1. a\n</div>', '- b\n- c\n</div>', '- b\n    ````x\n</x>', '- a\n  - b\n</div>', '> q\n</div>'];
  const LAST = ['~~~', '```', '````', '~~~x', '  ~~~', ' ````', '```js', 'p'];
  it('over 400 bodies of each shape', () => {
    let seed = 9759;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
    let loneCrCrlfWritten = 0;
    for (let i = 0; i < 400; i += 1) {
      const lf = `${pick(SKELETON)}\n${pick(LAST)}`;
      for (const body of [lf, lf.replace(/\n/g, '\r\n'), `${lf}\r`, `${lf.replace(/\n/g, '\r\n')}\r`]) {
        const out = pass(body);
        expect(out.startsWith(body), JSON.stringify(body)).toBe(true);
        expect(pass(out), JSON.stringify(body)).toBe(out);
        const before = losers(body);
        expect(losers(out).filter((name) => !before.includes(name)), JSON.stringify(body)).toEqual([]);
        if (out !== body && body.endsWith('\r') && body.includes('\r\n')) {
          loneCrCrlfWritten += 1;
          expect(out[body.length], JSON.stringify(body)).toBe('\n');
        }
      }
    }
    expect(loneCrCrlfWritten).toBeGreaterThan(0);
  });
});
