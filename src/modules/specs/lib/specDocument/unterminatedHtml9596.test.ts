/**
 * #9596 (cor:spc:030:02 (b)): a `=` line is a setext underline only where a paragraph of the same containers is directly above it. Anywhere else (the
 * start of the body, after a blank line, a heading, a rule, a closed fence, under a lazy line, or right after an underline) it is paragraph text. The
 * walk took every `=` line for an underline, so a lone end tag under it (`</x>`) started an HTML block, the fence run under that read as text, and
 * the pass appended nothing for a fence the readers hold open: the next anchor was lost in all three readers.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

// The judge of htmlBlockShapes6585.test.ts, as the issue gives it.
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
const lf = (body: string) => body.replace(/\r\n/g, '\n');
const ALL = ['commonmark', 'markdownIt', 'marked'];

const pass = (body: string) => neutraliseBodyEnd(body, quiet);
const crlf = (body: string) => body.replace(/\n/g, '\r\n');
/** The same body with only its `</x>` line in CRLF. */
const tagOnlyCrlf = (body: string) => body.replace(/<\/x>/, '</x>\r');

// Each body is followed by `===`, `</x>` and an open fence. `above` is what stands above the `===`.
const FENCE = '````';
const NOT_UNDERLINED: Array<[string, string, string]> = [
  // [name, lines above the `===` line (the `===` line itself is added), the `===` line]
  ['a lazy line under an item', '- b\np', '==='],
  ['a lazy line under a quote', '> q\np', '==='],
  ['an item alone', '- b', '==='],
  ['a quote alone', '> q', '==='],
  ['the start of the body', '', '==='],
  ['a blank line', 'p\n', '==='],
  ['a heading', '# h', '==='],
  ['a thematic break', '---', '==='],
  ['a closed fence', '```\nx\n```', '==='],
  ['a first underline', 'p\n===', '==='],
  ['a longer line of `=`', '', '===='],
  ['a quote of its own under a paragraph', 'p', '> ==='],
  ['a quote inside a quote under a paragraph', '> p', '> > ==='],
  ['an item whose paragraph the line is not indented to', '- b\n  p', '==='],
  ['a nested item\'s lazy line', '- a\n  - b\n  p', '  ==='],
  ['a quote that opens inside an item', '- a', '  > ==='],
  ['an item in a quote, a line outside the quote', '> - a', '==='],
  ['an item in a quote, a line at the quote but not at the item', '> - a', '> ==='],
  ['a quote that opens inside an item, in a quote', '> - a', '>   > ==='],
  ['a link reference definition', '[b]: /x', '==='],
  ['indented code', '    code', '==='],
  ['two spaces of indent, at the start', '', '  ==='],
  ['an inner item\'s lazy line right under its marker line', '- a\n  - b', '  ==='],
];
const UNDERLINES: Array<[string, string]> = [
  ['a paragraph', 'p\n==='],
  ['a paragraph under a quote', '> q\n> ==='],
  ['a quote paragraph with a lazy line between', '> q\np\n> ==='],
  ['a paragraph in an item', '- b\n  ==='],
  ['a paragraph after a blank line in an item', '- b\n\n  p\n  ==='],
  ['a paragraph after indented code', '    code\np\n==='],
  ['a paragraph of two lines', 'p\nq\n==='],
  ['a paragraph in a quote in an item', '- a\n  > q\n  > ==='],
  ['a paragraph in an item in a quote', '> - a\n>   ==='],
  ['a paragraph in a quote that opens the item', '- > q\n  > ==='],
];
const withTail = (above: string, eq: string) => `${above === '' ? '' : `${above}\n`}${eq}\n</x>\n${FENCE}`;

describe('#9596 a `=` line where nothing can be underlined is text: the fence under it is closed', () => {
  describe.each<[string, (body: string) => string]>([['LF', (b) => b], ['CRLF', crlf], ['only the `</x>` line in CRLF', tagOnlyCrlf]])('%s', (_name, shape) => {
    it.each(NOT_UNDERLINED)('%s', (_n, above, eq) => {
      const body = shape(withTail(above, eq));
      // All three readers lose the anchor on the body as written (the fence stays open), and all three keep it on the output.
      expect(losers(body), JSON.stringify(body)).toEqual(ALL);
      expect(pass(body)).toBe(`${body}\n${FENCE}`);
      expect(losers(pass(body)), JSON.stringify(body)).toEqual([]);
    });
    it.each(UNDERLINES)('a real underline stays unchanged: %s', (_n, lines) => {
      const body = shape(`${lines}\n</x>\n${FENCE}`);
      expect(pass(body)).toBe(body);
    });
  });
  it('the controls: the lazy `---` under an item and a paragraph with a real underline keep the anchor and stay unchanged', () => {
    for (const body of ['- b\np\n---\n</x>\n````', 'p\n===\n</x>\n````']) {
      expect(losers(body), JSON.stringify(body)).toEqual([]);
      expect(pass(body)).toBe(body);
    }
  });
});

describe('#9596 an empty item marker above a `=` line (LF only)', () => {
  // The CRLF form `-\r\n===` is not read as an empty item by the walk's marker test (it keeps its CR, findings:crlf-break-line-walk-keeps-cr-9526); out of scope here.
  it('is no paragraph, so the `=` line is text and the fence is closed', () => {
    const body = '-\n===\n</x>\n````';
    expect(losers(body)).toEqual(ALL);
    expect(pass(body)).toBe(`${body}\n${FENCE}`);
    expect(losers(pass(body))).toEqual([]);
  });
});

describe('#9596 an empty item with trailing spaces, then a paragraph and its underline (its CRLF form was a known limit until #9601, #9626)', () => {
  // LF: `*  ` is an empty item, `q` and `=` are its paragraph and underline, `</x>` opens an HTML block, so the fence under it is text and the `<!--` after it needs its escape.
  // CRLF: until #9601 the walk's empty-marker test kept the line's CR, so `*  \r` was no empty item to it and the pass wrote nothing for the CRLF body (all three readers then lost the anchor).
  // Before #9596 the `=` was read as an underline for both forms, which made the CRLF body escape the `<!--` by accident. #9601 fixed the marker test, and the CRLF body now gets what its LF twin gets.
  const body = '*  \nq\n=\n</x>\n  ~~~\n<!--';
  it('LF: the comment start is escaped and every reader keeps the anchor', () => {
    expect(pass(body)).toBe('*  \nq\n=\n</x>\n  ~~~\n&lt;!--');
    expect(losers(pass(body))).toEqual([]);
  });
  // #9601 fixed the marker test (the line is read without its CR), so the CRLF body gets what its LF twin gets.
  it('CRLF: the comment start is escaped as in LF and every reader keeps the anchor (#9601, #9626)', () => {
    expect(pass(crlf(body))).toBe(crlf('*  \nq\n=\n</x>\n  ~~~\n') + '&lt;!--');
    expect(losers(pass(crlf(body)))).toEqual([]);
  });
});

describe('#9596 the reference pass writes the same output', () => {
  // bodyEndLookups153 compares the two passes on its own corpus, which never reaches the item-quote branch (QA: 0 of 150,000); these are the bodies of this file.
  it('over every row above, in LF and CRLF', () => {
    const bodies = [...NOT_UNDERLINED.map(([, above, eq]) => withTail(above, eq)), ...UNDERLINES.map(([, lines]) => `${lines}\n</x>\n${FENCE}`), '*  \nq\n=\n</x>\n  ~~~\n<!--'];
    for (const body of bodies) for (const shape of [body, crlf(body)]) expect(reference.neutraliseBodyEnd(shape, quiet), JSON.stringify(shape)).toBe(pass(shape));
  });
});

describe('#9596 a body gets the change its CRLF twin gets', () => {
  it('over every row above, with CRLF folded to LF', () => {
    for (const [, above, eq] of NOT_UNDERLINED) {
      const body = withTail(above, eq);
      expect(pass(crlf(body)).replace(/\r\n/g, '\n'), JSON.stringify(body)).toBe(pass(body));
    }
  });
});
