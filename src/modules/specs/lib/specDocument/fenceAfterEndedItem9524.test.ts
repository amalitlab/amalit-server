/**
 * #9524 (cor:spc:030:02 (b)): a fence indented two or three columns that stands at the top level because a list item ended above it (a quote
 * line, a type 6 HTML block, a heading or rule, or a line under the item's content column) was left open: the closing pass read it as a fence
 * of the item. Each body below loses the next anchor in commonmark.js, markdown-it and marked as written, and keeps it with the one matching
 * closing line. The refusals stay: a fence an item holds, a fence in an HTML block, and a body that is fine come out byte for byte.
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

describe('#9524 a fence indented 2-3 after a list item has ended', () => {
  const rows: Array<[string, string, string]> = [
    ['a quote ends the item', `- a\n> q\n  ${F}`, F],
    ['a type 6 block ends the item, a blank line ends the block', '- a\n<div>\n\n  ~~~', '~~~'],
    ['a heading ends the item, a second fence line is the fence\'s code', `- a\n# h\n  ${F}\n  ~~~`, F],
    ['an ordered item\'s fence line under its content column ends it (the item held a fence of its own)', `1. a\n</x>\n   ~~~\n  ${F}`, F],
    ['a rule ends the item', `- a\n---\n  ${F}`, F],
    ['a fence with an info string', `- a\n# h\n  ${F}js`, F],
    ['an ordered item, a quote, a tilde fence', '1. a\n> q\n   ~~~', '~~~'],
    ['a code line in the fence', '- a\n> q\n  ~~~\ncode', '~~~'],
    ['a marker line inside the fence', `- a\n> q\n  ${F}\n- b`, F],
  ];
  for (const [name, body, closer] of rows) {
    it(`${name}: every reader loses the anchor as written, none after the pass, which appends the matching run`, () => {
      expect(losers(body)).toEqual(ALL);
      const out = neutraliseBodyEnd(body, () => {});
      expect(out).toBe(`${body}\n${closer}`);
      expect(losers(out)).toEqual([]);
      expect(referencePass(body, () => {})).toBe(out);
      // #9514's ceilings: a second pass leaves the output as it is.
      expect(neutraliseBodyEnd(out, () => {})).toBe(out);
    });
  }

  it('the neighbours that were handled before keep their output', () => {
    expect(neutraliseBodyEnd(`- a\n# h\n  ${F}`, () => {})).toBe(`- a\n# h\n  ${F}\n${F}`);
    expect(neutraliseBodyEnd(`1. a\n</x>\n  ${F}`, () => {})).toBe(`1. a\n</x>\n  ${F}\n${F}`);
  });

  describe('bodies that keep the anchor come out byte for byte', () => {
    const kept = [
      `- a\n  ${F}`, // an item's own fence
      '- a\n> q', // no fence
      `- a\n> q\n  ${F}\ncode\n${F}`, // the fence is closed
      `- i\n  ${F}\n1. a\n</div>\n</textarea>`, // an item's fence, then an HTML block
      `- i\n  ${F}\n<div>\n  ~~~`, // a fence line in an HTML block
      `- i\n  ${F}\n</x>\n1. a\n  ~~~`, // a lone tag after a fence starts a type 7 block that holds the lines to its blank line
      '- a\n<div>\n  ~~~', // a type 6 block holds the fence line to its blank line
      '</x>\n1. a\n  ~~~', // a lone tag that follows no paragraph starts a type 7 block, which holds the marker and the fence line
      `- i\n  ${F}\n ${F}\n   ~~~\n  \`\`\`\`\`\n  ~~~\n# h\n \`\` \n  ~~~`, // several fences above the opener: left as they are
    ];
    for (const body of kept) {
      it(JSON.stringify(body), () => {
        expect(losers(body)).toEqual([]);
        expect(neutraliseBodyEnd(body, () => {})).toBe(body);
        expect(referencePass(body, () => {})).toBe(body);
      });
    }
  });

  it('stays linear on a long body of indented fence lines (the walk above a fence line reads a bounded number of lines)', () => {
    const body = `- a\n${'  ~~~\n  x\n'.repeat(16000)}  ~~~`;
    const t0 = Date.now();
    neutraliseBodyEnd(body, () => {});
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
