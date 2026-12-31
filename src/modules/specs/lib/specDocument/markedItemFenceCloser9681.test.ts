/**
 * #9681 (cor:spc:030:02 (b), the one-fence case F of #9679): only marked holds a fence open at the end of the body, and CommonMark is inside an HTML
 * block (a `</div>` line under an item's paragraph) before an item's own fence. Marked ends that item, and its fence, at the column-0 fence line, so the
 * run there is the fence marked holds open; #9530's walk answered "not modelled" at the item's fence and appended nothing. The rule is #9530's: with `F`
 * the run marked holds open, append `F`; where the last line is itself an item's fence (CommonMark ends it with the item, and a column-0 `F` would open a
 * fence of its own there), append that item's run first, then `F` (Victor's FIT on #9679: a run for each fence the item leaves open). No reader runs at
 * write time; the three readers judge the output here.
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
  commonmark: s => html.render(parser.parse(s)),
  markdownIt: s => md.render(s),
  marked: s => marked.parse(s, { async: false }),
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

// [name, body, what the pass appends, the readers that lose the anchor as written]
const ROWS: Array<[string, string, string, string[]]> = [
  ['an item\'s tilde fence, then the backtick run marked holds open (the KNOWN LIMIT of #9534)', '- a\n</div>\n  ~~~\n````', '\n````', ['marked']],
  ['an ordered item', '1. a\n</div>\n   ~~~\n````', '\n````', ['marked']],
  ['the item\'s fence has an info string', '- b\n</div>\n  ~~~x\n```', '\n```', ['marked']],
  ['a longer run', '- a\n</div>\n  ~~~\n`````', '\n`````', ['marked']],
  ['the item\'s fence has content lines', '- a\n</div>\n  ~~~\n  code\n````', '\n````', ['marked']],
  ['a blank line before the run', '- a\n</div>\n  ~~~\n\n````', '\n````', ['commonmark', 'markdownIt', 'marked']],
  ['CRLF line ends', '- a\r\n</div>\r\n  ~~~\r\n````', '\r\n````', ['marked']],
  ['the body ends with a line feed', '- a\n</div>\n  ~~~\n````\n', '````', ['marked']],
  ['the last line is an item\'s fence under a fence marked holds open: its run, then `F` (the KNOWN LIMIT of #9534)', '1. a\n</div>\n ````\n- a\n\ncode\n- i\n  ```', '\n```\n````', ['marked']],
  ['the same with CRLF line ends', '1. a\r\n</div>\r\n ````\r\n- a\r\n\r\ncode\r\n- i\r\n  ```', '\r\n```\r\n````', ['marked']],
  ['the same, the body ends with a line feed', '1. a\n</div>\n ````\n- a\n\ncode\n- i\n  ```\n', '```\n````', ['marked']],
  ['the last line is an item\'s tilde fence: `F` alone closes marked\'s, and CommonMark ends the item', '1. a\n</div>\n ````\n- i\n  ~~~', '\n````', ['marked']],
  // #9762 (Blind F1 of #9716): a column-0 run of the item fence's own character that is SHORTER cannot close it, so it ends the item and opens the fence
  // marked holds open (the boundary of `breakerRun.length >= itemFenceRun.length` in markedTopFenceOpenAtEnd): `F` closes it.
  ['a shorter tilde run after the item\'s tilde fence', '- a\n</div>\n  ~~~~\n~~~', '\n~~~', ['marked']],
  ['a shorter backtick run after the item\'s backtick fence', '- a\n</div>\n  ````\n```', '\n```', ['marked']],
  ['two shorter: five, then four', '- a\n</div>\n  ~~~~~\n~~~~', '\n~~~~', ['marked']],
  // #9762 (Local F1 of #9716): the item fence's run LONGER than `F`, at an indent a fence closer cannot have (four to six columns): marked does not close `F` with
  // it, CommonMark ends the item, and the pass's walk does not hold that line as the item's fence, so the pair `Fx`, `F` closes `F`.
  ['the last line is an item\'s fence indented five, its run longer than F', '1. a\n</div>\n ```\n- a\n\ncode\n- i\n     ````', '\n```x\n```', ['marked']],
  ['the same with tildes', '1. a\n</div>\n ~~~\n- a\n\ncode\n- i\n     ~~~~', '\n~~~x\n~~~', ['marked']],
];

describe('#9681 only marked holds a fence open, behind a </div> line under an item', () => {
  it.each(ROWS)('%s', (_name, body, closer, lost) => {
    expect(losers(body)).toEqual(lost);
    const out = pass(body);
    expect(out).toBe(`${body}${closer}`);
    expect(losers(out)).toEqual([]);
    // The pass only appends, and a second pass writes nothing.
    expect(out.startsWith(body)).toBe(true);
    expect(pass(out)).toBe(out);
  });

  it('the reference pass writes the same output', () => {
    for (const [, body] of ROWS) expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(pass(body));
  });
});

describe('#9681 what the rule leaves as it was', () => {
  // The item's fence and the run share a character, so marked's reading (the run may close the item's fence, or end the item and open its own) is not modelled.
  it.each([
    ['the run is the item fence\'s own character, longer', '- a\n</div>\n  ~~~\n~~~~', ['marked']],
    ['the same with backticks', '- a\n</div>\n  ```\n````', ['marked']],
    // #9762 (Blind F1 of #9716): the boundary of that rule, a run of the item fence's own length and character: it may close the item's fence or end the item.
    ['the run is the item fence\'s own character, of its own length', '- a\n</div>\n  ~~~\n~~~', ['marked']],
    ['the same with backticks, of its own length', '- a\n</div>\n  ```\n```', ['marked']],
    // #9762 (Local F1 of #9716): the item fence's run longer than F, at an indent a closer can have: marked closes F with it, so nothing is open and nothing is appended.
    ['the last line is an item\'s fence whose run is longer than F, same character: marked closes F with it', '1. a\n</div>\n ```\n- a\n\ncode\n- i\n  ````', []],
    ['the same with tildes, longer than F at an indent a closer can have', '1. a\n</div>\n ~~~\n- a\n\ncode\n- i\n  ~~~~', []],
    // The item's run and F differ in character: the item's run first would open a fence F does not close.
    ['the last line is an item\'s fence of the other character than F', '1. a\n</div>\n ~~~\n- a\n\ncode\n- i\n  ```', ['marked']],
  ])('%s: unchanged, the readers still lose', (_name, body, lost) => {
    expect(pass(body)).toBe(body);
    expect(losers(body)).toEqual(lost);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });

  it.each<[string, string, string]>([
    ['an item\'s fence closed by its own closer, nothing else open', '- a\n</div>\n  ~~~\n  ~~~', ''],
    ['a type 7 tag line: CommonMark reads it on in the item, #9530\'s `F`', '- a\n</x>\n  ~~~\n````', '\n````'],
    ['no item: a top-level fence', '</div>\n~~~\n````', ''],
  ])('%s: the output #9664 gave', (_name, body, closer) => {
    expect(pass(body)).toBe(`${body}${closer}`);
    expect(pass(`${body}${closer}`)).toBe(`${body}${closer}`);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(`${body}${closer}`);
    expect(losers(`${body}${closer}`)).toEqual([]);
  });
});
