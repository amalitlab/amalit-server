/**
 * #9758 (cor:spc:030:02 (b)): the held-fence closer (#9529) and #9530's walk read a list item's marker line as an item, and rewrote a body that all three
 * readers keep as written when the marker line held a heading (`- # h`) or four or more spaces after the marker, and the closing tag stood directly under it.
 * The readers end the item at the tag there. They now read no item: the body comes back as it came. With a line between the marker line and the tag, marked
 * still holds the fence and the closer is still written (a blanket refusal turned such bodies into ones that lose the anchor: #9568's measure, on #9758).
 * The rule is `marksNoParagraph` plus "the closing tag is the next line".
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

describe('#9758 the closing tag directly under a heading or code item: no item, the body comes back as it came', () => {
  // Mutant: `marksNoParagraph` always false (in both readers): every row is red, the run is appended.
  it.each([
    ['a heading', '- # h\n</div>\n~~~'],
    ['a heading, a backtick run', '- # h\n</div>\n```'],
    ['a heading, a longer run', '- # h\n</div>\n````'],
    ['a level 6 heading', '- ###### h\n</div>\n~~~'],
    ['a heading with nothing after the hashes', '- #\n</div>\n~~~'],
    ['a star item', '* # h\n</div>\n~~~'],
    ['a plus item', '+ ## h\n</div>\n~~~'],
    ['a numbered item', '1. # h\n</div>\n~~~'],
    ['a numbered item, two digits, a parenthesis', '10) # h\n</div>\n~~~'],
    ['another type 6 tag', '- # h\n</p>\n~~~'],
    ['four spaces after the marker', '-    b\n</div>\n~~~'],
    ['five spaces after the marker', '-     b\n</div>\n~~~'],
    ['four spaces after a numbered marker', '1.    b\n</div>\n~~~'],
    ['a fence indented one column', '- # h\n</div>\n ~~~'],
    ['a fence indented two columns', '- # h\n</div>\n  ~~~'],
  ])('%s: all three readers keep the anchor, and nothing is appended', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(pass(body)).toBe(body);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });
});

describe('#9758 what is still read as an item', () => {
  // Mutant: the walk's "the next line is the closing tag" condition dropped (a refusal for any heading or code item): the row with a line that reads as text
  // between is red, marked keeps losing it. The same condition in the HELD closer's loop (`k === n - 3`) has an EQUIVALENT mutant at the level of the pipeline:
  // #9530's walk writes the same line for these bodies, so no row here can tell it apart (checked: dropping it leaves all 50 rows green).
  it.each([
    ['a paragraph line between', '- # h\n  p\n</div>\n~~~'],
    ['a list item between', '- # h\n- a\n</div>\n~~~'],
    ['two paragraph lines between', '- # h\n  p\n  p\n</div>\n~~~'],
    ['four spaces and a heading, a line between that reads as text', '-    # h\n*  \t-  \n</div>\n~~~'],
    // #9758 LOCAL P2: a tag indented to the item's content column is a line of the item, the fence below stays held (the rule applies only left of that column).
    ['a tag indented to the content column (heading item)', '- # h\n  </div>\n~~~'],
    ['a tag indented to the content column (numbered item)', '1. # h\n   </div>\n~~~'],
    // QA F1 at 1c589d7f: after a paragraph line a marker that cannot interrupt it (2., 10)) is paragraph text, no item: marked holds the fence, the closer writes it.
    ['a number other than 1 under a paragraph line', 'text\n2. # h\n  </p>\n~~~'],
    ['a parenthesis number under a paragraph line', 'text\n10) # h\n  </p>\n~~~'],
    // BLIND F1 at 67d3847e: only a literal 1 interrupts a paragraph in marked (01. does not).
    ['a zero-padded 1 under a paragraph line', 'text\n01. # h\n  </div>\n~~~'],
    ['a zero-padded 1, a parenthesis, four spaces', 'text\n001)    b\n  </div>\n~~~'],
    ['four spaces after a number other than 1', 'text\n2.    b\n  </p>\n~~~'],
    ['a tag indented past the content column', '- # h\n   </div>\n~~~'],
  ])('%s: marked holds the fence, and the closer is the bare run', (_name, body) => {
    const before = losers(body);
    expect(before).toContain('marked');
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(losers(pass(body))).toEqual([]);
  });

  it('a plain item (one to three spaces, ordinary content) with the tag directly under it is still read', () => {
    for (const body of ['- b\n</div>\n~~~', '-   b\n</div>\n~~~', '- > q\n</div>\n~~~', '- <i>\n</div>\n~~~', '2. b\n</div>\n~~~']) {
      expect(losers(body)).toEqual(['marked']);
      expect(pass(body)).toBe(`${body}\n~~~`);
    }
  });

  it('a thematic break as the content is read as an item as before (marked loses the anchor on some of these: #9568\'s measure)', () => {
    const body = '- _\t__\n*  \t-  \n</div>\n</pre>\n~~~';
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(losers(pass(body))).toEqual([]);
  });

  it('an item with a heading further up, a plain item directly above the tag: the plain one decides', () => {
    const body = '- # h\n- b\n</div>\n~~~';
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}\n~~~`);
  });
});

describe('#9758 over generated bodies: no body the closer fixes today loses its anchor, and a body that keeps it as written is not rewritten', () => {
  // A small LCG, so the table is the same on every run: the axes of the measure behind the rule (marker, gap, content, a line between, tag, fence indent, run).
  const MARKER = ['-', '*', '1.', '10)'];
  const GAP = [' ', '   ', '    ', '     '];
  const CONTENT = ['# h', '#', '###### h', '####### h', 'b', '> q'];
  const MID = ['', 'p\n', '  p\n'];
  const TAG = ['</div>', '</p>'];
  const FENCE = ['', ' ', '  '];
  const RUN = ['~~~', '```'];
  it('over 500 bodies', () => {
    let seed = 9758;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
    let direct = 0;
    let fixed = 0;
    for (let i = 0; i < 500; i += 1) {
      const marker = pick(MARKER); const gap = pick(GAP); const content = pick(CONTENT); const mid = pick(MID);
      const body = `${marker}${gap}${content}\n${mid}${pick(TAG)}\n${pick(FENCE)}${pick(RUN)}`;
      const out = pass(body);
      const before = losers(body);
      expect(out.startsWith(body), JSON.stringify(body)).toBe(true);
      expect(pass(out), JSON.stringify(body)).toBe(out);
      expect(losers(out).filter((name) => !before.includes(name)), JSON.stringify(body)).toEqual([]);
      if (before.length === 0 && mid === '' && (gap.length > 3 || /^#{1,6}( |$)/.test(content))) {
        direct += 1;
        expect(out, JSON.stringify(body)).toBe(body);
      }
      if (before.length > 0 && out !== body && losers(out).length === 0) fixed += 1;
    }
    expect(direct).toBeGreaterThan(0);
    expect(fixed).toBeGreaterThan(0);
  });
});
