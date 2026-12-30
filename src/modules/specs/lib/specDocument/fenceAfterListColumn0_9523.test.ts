/**
 * #9523 (cor:spc:030:02 (b)): a fence at column 0 or 1 that follows a list item (a block above the list, a lazy line, or a block that ended the item)
 * ends the list and opens a top-level fence; a later fence line indented two or more columns is its content, so the fence stays open. Each body
 * loses the next anchor in commonmark.js, markdown-it and marked as written, and keeps it with the one matching closing line. The neighbours
 * two neighbours stay as they were, and a body that is fine comes out byte for byte.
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
const F4 = '````';


describe('#9523 a column-0 fence after a list item with an indented fence line', () => {
  const rows: Array<[string, string]> = [
    ['a quote above the list', `> q\n- a\n${F}\n  ~~~`],
    ['a heading above the list, a one-space fence', `# h\n- a\n ${F}\n  ~~~`],
    ['a type 6 block ends the item', `- a\n</x>\n${F}\n  ~~~`],
    ['a heading ends the item', `- b\n# h\n${F}\n  ~~~`],
    ['a quote ends the item, a fence with an info string', `- a\n> q\n${F}js\n  ~~~\ncode`],
    ['an ordered item, a tilde closer', `1. a\n# h\n ~~~\n  ${F}`],
    ['a nested item above the fence', `- a\n  - b\n${F}\n  ~~~`],
  ];
  for (const [name, body] of rows) {
    it(`${name}: every reader loses the anchor as written, none after the pass, which appends the open fence's run; a second pass leaves it`, () => {
      expect(losers(body)).toEqual(ALL);
      const out = neutraliseBodyEnd(body, () => {});
      const run = /^ {0,3}(`{3,}|~{3,})/m.exec(body.split('\n').filter((l, k) => k > 0 && /^ {0,1}(`|~)/.test(l))[0]!)![1]!;
      expect(out).toBe(`${body}\n${run}`);
      expect(losers(out)).toEqual([]);
      expect(referencePass(body, () => {})).toBe(out);
      expect(neutraliseBodyEnd(out, () => {})).toBe(out);
    });
  }

  it('the neighbours keep their output', () => {
    expect(neutraliseBodyEnd(`- a\n${F}\n  ~~~`, () => {})).toBe(`- a\n${F}\n  ~~~\n${F}`);
    expect(neutraliseBodyEnd(`p\n- a\n${F}\n  ~~~`, () => {})).toBe(`p\n- a\n${F}\n  ~~~\n${F}`);
  });

  // LOCAL F2: the list-marker guard of the column 0-1 branch is not observable on a list-free body (main's step closes the same fence with the same
  // run), so no pin tells it from "any column 0-1 fence"; it keeps the branch to its family (a list item above) and nothing more.

  // LOCAL F3: the shapes left of the family (several fences above the opener, an HTML type 1/6 line between the list and the fence) come out unchanged.
  it.each([`- a\n</x>\n</textarea>\n ${F}\n  ~~~`, `# h\n  ${F} \n1. a\n ${F4.slice(1)}\` \n ${F}`])('the left shape %j stays as main leaves it', (body) => {
    expect(neutraliseBodyEnd(body, () => {})).toBe(body);
  });

  // LOCAL F1 (accepted residue): two bodies of 300,000 (seeds 7777 and 31337) are a fixed point on main and not here: their first-pass output ends with
  // the `-` / `  ~~~~` closer that main writes, and a second pass then adds one more run. Both lose the anchor in every reader before and after the
  // first pass; the output of the pass is never parsed again (unterminatedHtml9514.test.ts), so no stored body is touched by it.
  it('residue: a second pass over main\'s `-` / `  ~~~~` closer adds a run', () => {
    const first = neutraliseBodyEnd(`> q\n- i\n  ${F}\n${F4}\n   ~~~ x\n  ~~~\n</textarea>\n~~~`, () => {});
    expect(first.endsWith('\n\n-\n  ~~~~')).toBe(true);
    expect(neutraliseBodyEnd(first, () => {})).toBe(`${first}\n${F4}`);
  });

  describe('bodies that keep the anchor come out byte for byte', () => {
    const kept = [
      `- a\n${F}\n  ~~~\n${F}`, // the fence is closed
      `- a\n<div>\n${F}\n  ~~~`, // a fence line in an HTML block
    ];
    for (const body of kept) {
      it(JSON.stringify(body), () => {
        expect(losers(body)).toEqual([]);
        expect(neutraliseBodyEnd(body, () => {})).toBe(body);
        expect(referencePass(body, () => {})).toBe(body);
      });
    }
  });
});
