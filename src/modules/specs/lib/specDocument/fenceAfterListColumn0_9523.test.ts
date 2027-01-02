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
    ['an opener longer than three characters: the closer is the whole run, four backticks', `- a\n> q\n${F4}\n  ${F}`],
    ['a long tilde opener under an ordered item', `1. a\n# h\n~~~~~~\n  ~~~`],
    // The scan up from the fence does not stop at a blank line (#9843): a blank line does not end the list, and stopping there loses the anchor.
    ['a blank line between the list and the fence', `> q\n- b\n# h\n\n ${F}\n~~~\n  ~~~`],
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

  // The list-marker guard of the column 0-1 branch (#9843): a fence at column 0 or 1 with NO list item above it is not this branch's, even when an
  // item stands below it. The branch leaves these bodies as written (they lose the anchor in every reader: without the guard it would close them, and on
  // the five seeds x 60,000 that fixes 273 more bodies with no new loss, which is #9844's to judge). #9975: the line-by-line models of marked's and
  // CommonMark's open fences read both (an item's fence is its own, the run before it opens a fence in both families), so the run that closes both is appended.
  describe('a column-0 fence with a list item only below it: closed by the models of #9975, not by the column 0-1 branch', () => {
    for (const [body, closer] of [[` \`\` x\n${F}\n- b\n  ~~~`, F], [`  \`\`  \n\`\`\`\`\`~\n- a\n  ${F}`, '`````']] as const) {
      it(JSON.stringify(body), () => {
        expect(losers(body)).toEqual(ALL);
        expect(neutraliseBodyEnd(body, () => {})).toBe(`${body}\n${closer}`);
        expect(referencePass(body, () => {})).toBe(`${body}\n${closer}`);
        expect(losers(`${body}\n${closer}`)).toEqual([]);
      });
    }
  });

  // The shapes that were left after #9523 (several fences above the opener, an HTML type 1/6 line between the list and the fence) were closed by the
  // sibling steps that landed after it (#9562, #9599, #9664), so no body is pinned as left here; the corpus rerun on the merge counts what is left.

  describe('bodies that keep the anchor come out byte for byte', () => {
    const kept = [
      `- a\n${F}\n  ~~~\n${F}`, // the fence is closed
      `- a\n<div>\n${F}\n  ~~~`, // a fence line in an HTML block
      // BLIND's differential fuzz at 549528f5: bodies main keeps (an item's continuation fence, then a quote line or the next item, then a fence line);
      // the {0,3} opener must not take them.
      '- b\n  ~~~\n\n> q\n\t~~~',
      '1. a\n   ~~~\n\n> q\n\t~~~',
      '- b\n  ````\n- b\n> q\n  ~~~\n~~~~\n',
      '- b\r\n  ~~~\r\n- b\r\n~~~\r\n1. a\r\n~~~~',
      // The type-7 clause of fenceStandsOutsideItem: a lone tag (`<x>`) right after a spaced thematic break (`- - -`) starts an HTML block (a rule is no paragraph
      // text, which a type-7 line cannot interrupt), so the fence line under it is the block's text. Without the clause the line reads as a lazy line of
      // the item above and the pass appends a closer to a body that keeps the anchor (#7716).
      '- a\n  ```\n- - -\n<x>\np\n  ~~~',
      '- a\n  ~~~\n- - -\n<x>\np\n  ```',
      // #9900: the break above the tag, in every spelling a list marker could be read for ("- - -", "* * *", the longer, wider, tab-separated and
      // indented forms): the clause is what keeps these bodies as they are. Removing both break predicates from it turns every row of this group red.
      '- a\n  ```\n* * *\n<x>\np\n  ~~~',
      '- a\n  ```\n- - - -\n<x>\np\n  ~~~',
      '- a\n  ```\n-  -  -\n<x>\np\n  ~~~',
      '- a\n  ```\n-\t-\t-\n<x>\np\n  ~~~',
      '- a\n  ~~~\n* * *\n<x>\np\n  ```',
      '1. a\n   ```\n- - -\n<x>\np\n  ~~~',
      '1. a\n   ```\n   - - -\n<x>\np\n  ~~~',
    ];
    for (const body of kept) {
      it(JSON.stringify(body), () => {
        expect(losers(body)).toEqual([]);
        expect(neutraliseBodyEnd(body, () => {})).toBe(body);
        expect(referencePass(body, () => {})).toBe(body);
      });
    }
    // #9900: the spellings the clause is never asked about (no space, or an underscore): `---` and `***` are no list marker and `___`, `_ _ _` are
    // neither marker nor plain text, so the guard before the break test is already false for them. These rows hold under every mutant of the clause;
    // they are the neighbours that must stay byte for byte, NOT a pin of the clause. The no-space and underscore rules of the break regex are pinned
    // where they decide: fenceAfterBreak7767.test.ts and bodyEndLookups153.test.ts turn red when SOLID_BREAK_LINE loses its underscore or its no-space form.
    const neighbours = [
      '- a\n  ```\n---\n<x>\np\n  ~~~',
      '- a\n  ```\n***\n<x>\np\n  ~~~',
      '- a\n  ```\n___\n<x>\np\n  ~~~',
      '- a\n  ```\n_ _ _\n<x>\np\n  ~~~',
    ];
    for (const body of neighbours) {
      it(`neighbour ${JSON.stringify(body)}`, () => {
        expect(losers(body)).toEqual([]);
        expect(neutraliseBodyEnd(body, () => {})).toBe(body);
        expect(referencePass(body, () => {})).toBe(body);
      });
    }
  });
});
