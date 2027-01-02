/**
 * #9534 (cor:spc:030:02 (b)): a fence opened in a list item and ended with it by a column-0 run (#9514's shape), where the body also holds a
 * line `topFenceOpenPastItems` did not model: a heading, a quote, a thematic break, a type 7 tag line or a line of two backticks. The pass gave no
 * answer there, or appended a run that closes nothing. Each body keeps the anchor in all three readers after the pass, with the run it needs.
 * The guard rows are bodies the generated old-against-new run (five seeds, 60,000 bodies each) found where a first cut of the new reading lost an
 * anchor a reader kept: each comes back as main returns it.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd, topFenceOpenPastItems } from './unterminatedHtml.js';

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
const all = ['commonmark', 'markdownIt', 'marked'];

describe('#9534 an item fence ended by a column-0 run, with a line the walk did not model', () => {
  // [name, body, the run the pass appends]. Every body loses the anchor in all three readers as written.
  it.each<[string, string, string]>([
    ['a heading before the item', '# h\n- i\n  ```\n```', '```'],
    ['a quote before the item', '> q\n- i\n  ```\n```', '```'],
    ['a thematic break before the item', '---\n- i\n  ```\n```', '```'],
    ['a thematic break of spaced dashes before the item (#9683)', '- - -\n- i\n  ```\n```', '```'],
    ['a heading with a closing hash run before the item (#9683)', '# h #\n- i\n  ```\n```', '```'],
    ['a line of two backticks ends the item fence', '- i\n  ```\n``\n```', '```'],
    ['a type 7 tag line reads on in the item: the run that closes the last fence replaces `~~~~`', '- a\n</x>\n  ~~~\n````', '````'],
    ['a one-space run ends the item and its fence; the last fence is a tilde fence: `~~~` replaces ```` ```` ````', '- i\n  ```\n ```\n````\n  ```\n ```\n~~~js', '~~~'],
  ])('%s', (_name, body, run) => {
    expect(losers(body)).toEqual(all);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n${run}`);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });

  // Other spellings of the lines it models (BLIND at c8d037d6, F10 and F12).
  it.each<[string, string, string]>([
    ['a line of one backtick', '`\n- i\n  ```\n```', '```'],
    ['a thematic break of stars', '***\n- i\n  ```\n```', '```'],
    ['a thematic break of underscores', '___\n- i\n  ```\n```', '```'],
    ['an empty heading', '#\n- i\n  ```\n```', '```'],
    ['a setext underline under a text line', 'p\n---\n- i\n  ```\n```', '```'],
    ['a quote, a blank line, then the item', '> q\n\n- i\n  ```\n```', '```'],
    ['a tab-indented item fence', '- i\n\t```\n```', '```'],
    ['CRLF line ends', '# h\r\n- i\r\n  ```\r\n```', '```'],
    ['an indented-code paragraph line then a type 7 tag line under the item (#9529 returned it as it came: commonmark and markdown-it lose the anchor as written)', '- b\n      ````x\n</x>\n ````', '````'],
    ['a closing script tag starts no HTML block of type 1: it reads on in the item', '- a\n</script>\n  ```\n```', '```'],
    ['a closing textarea tag', '- a\n</textarea>\n  ~~~\n````', '````'],
    ['a closing pre tag', '- a\n</pre>\n  ~~~\n~~~~', '~~~~'],
    ['an upper-case closing tag', '- a\n</X>\n  ~~~\n````', '````'],
    ['a closing tag with a space before the bracket', '- a\n</x >\n  ~~~\n````', '````'],
    // #9683 (BLIND at df488815, F4): a break may end in blanks, as CommonMark and marked read it; main took `---` only without them.
    ['a thematic break of dashes with blanks after it', '---  \n- i\n  ```\n```', '```'],
    ['a thematic break of spaced dashes with a blank after it', '- - - \n- i\n  ```\n```', '```'],
    ['a thematic break of spaced stars', '* * *\n* i\n  ```\n```', '```'],
    ['a thematic break of spaced underscores', '_ _ _\n- i\n  ```\n```', '```'],
    ['a quote, then a spaced break, then the item', '> q\n- - -\n- i\n  ```\n```', '```'],
  ])('%s', (_name, body, run) => {
    // Exact: every row loses the anchor in all three readers as written, but the indented-code row, which marked keeps.
    expect(losers(body)).toEqual(body.startsWith('- b\n      ````x') ? ['commonmark', 'markdownIt'] : all);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n${run}`);
    expect(losers(out)).toEqual([]);
  });

  // KNOWN LIMITS: shapes the new reading does not model; each comes back as main returns it, with the readers that lose it listed.
  // #9975: the first four rows were KNOWN LIMITS until the line-by-line models of the fence marked holds open and the fence CommonMark holds open read them: each
  // now comes out with the closers for both families, and every reader keeps the anchor. The pins of the #9975 rows are in bothFencesOpen9975.test.ts.
  it.each<[string, string, string]>([
    ['a line of two backticks, with a fence marked closes at a run and a tilde (#9529, #9530): the walk names no run', '```\n `````~\n- i\n  ```\n``\n```', '```\n `````~\n- i\n  ```\n``\n```\n```'],
    ['a thematic break of spaced dashes', '- - -\n- i\n  ```\n```', '- - -\n- i\n  ```\n```\n```'],
    ['a heading with a closing hash run', '# h #\n- i\n  ```\n```', '# h #\n- i\n  ```\n```\n```'],
    ['a tag with text after it under the item paragraph', '- a\n<x>y\n  ~~~\n````', '- a\n<x>y\n  ~~~\n````\n````\n~~~x\n~~~'],
  ])('closed by the models of #9975: %s', (_name, body, out) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });
  it.each<[string, string, string, string[]]>([
    ['a heading that ENDS the item (marked reads a hash line there as its own, #6204): left alone', '- a\n##\n  ~~~\n````', '- a\n##\n  ~~~\n````\n~~~~', []],
  ])('KNOWN LIMIT: %s', (_name, body, out, lost) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual(lost);
  });

  // #9683 (BLIND at df488815, F2 and F5): the two lines are modelled outside every item only. Where one ends an item, stands inside an item's open fence, or is
  // spelled beyond the heading text class, the body comes back as main returns it (the readers that lose it as written still lose it).
  it.each<[string, string, string[]]>([
    ['a spaced break that ends an item, then the fence under it', '- a\n- - -\n  ```\n```', []],
    ['a closing-hash heading that ends an item, then the fence under it', '- a\n# h #\n  ```\n```', []],
    ['two marks `- -` are an item, not a break (pins the break regex at three marks) (all three readers lose it as written, as on main)', '- -\n- i\n  ```\n```', all],
  ])('#9683 left as main returns it: %s', (_name, body, lost) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(losers(body)).toEqual(lost);
  });

  // #9975: the rows above that all three readers lose as written and that #9683 left as main returns them: the line-by-line models answer for them, and the closers
  // they write keep the anchor in every reader (the body's own lines stay, the closers are appended).
  it.each<[string, string, string[]]>([
    ['a spaced break at column 0 ends the item and its fence (all three readers lose it as written, as on main)', '- i\n  ```\n- - -\n```', all],
    ['a closing-hash heading at column 0 ends the item and its fence (all three readers lose it as written, as on main)', '- i\n  ```\n# h #\n```', all],
    ['a spaced break nested in an item (all three readers lose it as written, as on main)', '- a\n  - - -\n  ```\n```', all],
    ['a closing-hash heading in a numbered item (all three readers lose it as written, as on main)', '1. a\n   # h #\n   ```\n```', all],
    ['a closing-hash heading after a fence opened in an item and a blank line (all three readers lose it as written, as on main)', '- i\n  ```\n\n# h #\n  ```', all],
    ['a heading text beyond the modelled characters (`!`) (all three readers lose it as written, as on main)', '# h! #\n- i\n  ```\n```', all],
    ['a heading text beyond the modelled characters (`/`) (all three readers lose it as written, as on main)', '# a/b #\n- i\n  ```\n```', all],
  ])('#9975 closed by the models: %s', (_name, body, lost) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out.startsWith(body)).toBe(true);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
  });

  // #9683 (BLIND at db28dc9c, P2 2): the lines where a tilde fence stands in the item under them, a quote-list exit, and a closer of the other kind: main already writes the
  // closer there (its own item walk), and the modelled lines change nothing. Each comes back exactly as main returns it, and the readers keep the anchor.
  it.each<[string, string, string]>([
    ['a closing-hash heading ends the item, the item fence is a tilde fence, the last run is backticks', '- a\n# h #\n  ~~~\n`````', '- a\n# h #\n  ~~~\n`````\n~~~~~'],
    ['its spaced-break twin', '- a\n- - -\n  ~~~\n`````', '- a\n- - -\n  ~~~\n`````\n~~~~~'],
    ['a closing-hash heading after a blank line, a tilde item fence, a backtick run', '- a\n\n# h #\n  ~~~\n`````', '- a\n\n# h #\n  ~~~\n`````\n~~~~~'],
    ['a spaced break ends the item, a backtick fence, a last line of marked-only closer shape', '- a\n- - -\n  ```\n````~', '- a\n- - -\n  ```\n````~\n````~\n````'],
    ['a spaced break indented inside the item fence is code there: the last run ends the fence, the closer follows', '- i\n  ```\n  - - -\n```', '- i\n  ```\n  - - -\n```\n```'],
    ['a closing-hash heading indented inside the item fence', '- i\n  ```\n  # h #\n```', '- i\n  ```\n  # h #\n```\n```'],
    ['a quote around the item, a spaced break exits the quote (the readers keep the anchor as written)', '> - a\n- - -\n  ```\n```', '> - a\n- - -\n  ```\n```'],
    ['a quote around the item, a closing-hash heading exits the quote (the readers keep the anchor as written)', '> - a\n# h #\n  ```\n```', '> - a\n# h #\n  ```\n```'],
  ])('#9683 main\'s output, kept: %s', (_name, body, out) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });

  it('names the open run past the lines it now models', () => {
    expect(topFenceOpenPastItems('# h\n- i\n  ```\n```', true)).toBe('```');
    expect(topFenceOpenPastItems('- i\n  ```\n``\n```', true)).toBe('```');
  });

  // What #9514 fixes keeps its exact output.
  it.each([
    ['- i\n  ```\n```', '- i\n  ```\n```\n```'],
    ['- i\n  ```\ntext\n```', '- i\n  ```\ntext\n```\n```'],
  ])('keeps #9514\'s output for %j', (body, out) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  // Guards, each a body from the generated old-against-new run: returned as main returns it, the same readers losing the anchor (but the first two rows, which #9681 closes).
  it.each<[string, string, string, string[]]>([
    ['a type 6 tag line (`</div>`) interrupts a paragraph, and the last line is an item\'s fence: its run, then the run marked holds open (#9681)', '1. a\n</div>\n ````\n- a\n\ncode\n- i\n  ```', '1. a\n</div>\n ````\n- a\n\ncode\n- i\n  ```\n```\n````', []],
    ['a closer that closes nothing (#9529, #9530, was a KNOWN LIMIT): #9975 writes the one run that closes both families, not main\'s closer', '- a\n  ~~~\n````\n  `````~\n  `````  \n```', '- a\n  ~~~\n````\n  `````~\n  `````  \n```\n`````', []],
    ['a type 6 tag line under an item paragraph, the item\'s fence, then the run marked holds open (#9681)', '- a\n</div>\n  ~~~\n````', '- a\n</div>\n  ~~~\n````\n````', []],
  ])('%s', (_name, body, out, lost) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual(lost);
  });
  // #9682 (only G): the fence CommonMark and markdown-it hold open is not the one marked holds open; the pass appends Gx, then G (Victor's rule on #9679).
  it.each<[string, string, string]>([
    ['after a heading, a run and a tilde (CommonMark reads it as code)', '# h\n````  \n `````~\n- i\n  ```\n  ~~~', '\n````x\n````'],
    ['after a quote', '> q\n ```\n~~~js\n   ````~\n````\n1. a\n````\n- a\n  ```', '\n````x\n````'],
    ['a tilde fence and a backtick, before a thematic break', '1. a\n~~~js\n</div>\n ~~~`\n   ~~~\n    indented\n---\n ~~~', '\n~~~x\n~~~'],
    ['an open tag with an attribute under the item paragraph', '- a\n<x a="b">\n  ~~~\n`````', '\n`````x\n`````'],
    ['a self-closing tag under the item paragraph', '- a\n<x/>\n  ~~~\n`````', '\n`````x\n`````'],
    ['the body ends on a column-0 fence line with an info string, which marked holds open: main\'s closer for it stays, the pair goes after it', '- i\n<x/>\n\n  ~~~\n ```\n```js', '\n~~~\n```x\n```'],
    ['the same with a line of two backticks last: main\'s closer stays', '1. a\n   ~~~\n````\n`````~\n    indented\n~~~js\n``', '\n~~~~~\n````x\n````'],
    ['a tag line and a fence marked reads as an item\'s, nothing else left open (the pair is on the body, there is no closer of main\'s to keep)', '- i\n<x>\n  ````\n ~~~', '\n~~~x\n~~~'],
    ['marked\'s own closer stays and the pair goes after it, not before it', '***\n- i\n<x/>\n<x a="b">\n  ````\n ~~~\n`````~', '\n`````~\n`````\n~~~x\n~~~'],
    ['an open tag with an attribute under the item paragraph, a four-backtick run (the KNOWN LIMIT body of #9534)', '- a\n<x a="b">\n  ~~~\n````', '\n````x\n````'],
    ['a self-closing tag under the item paragraph, a four-backtick run (the KNOWN LIMIT body of #9534)', '- a\n<x/>\n  ~~~\n````', '\n````x\n````'],
    ['a body that ends in a line end: the pair follows it, no empty line between', '# h\n````  \n `````~\n- i\n  ```\n  ~~~\n', '````x\n````'],
    ['an item fence, a less indented tilde, a longer run (itemFenceLiveBody9704 kept it as written with a warning until #9682)', '- b\n  ~~~\n ~~~\n~~~~~\n   ```', '\n```x\n```'],
    ['four backticks in the item, tildes after it (itemFenceLiveBody9704 kept it as written with a warning until #9682)', '- b\n  ````\n ~~~\n~~~\n  ~~~', '\n~~~x\n~~~'],
    ['a heading above, CRLF line ends: the pair ends its lines as the body does', '# h\r\n````  \r\n `````~\r\n- i\r\n  ```\r\n  ~~~', '\r\n````x\r\n````'],
  ])('only G holds a fence open (#9682): %s', (_name, body, append) => {
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}${append}`);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });

  // Marked holds a fence open as well (#9683, "both open"): the pair of #9682 is no answer, and the body comes back as main returns it (or, #9975, with the closers for both families where the models read it), the listed readers losing it (none for the rows that main\'s closer or the author\'s own pair already settles).
  it.each<[string, string, string, string[]]>([
    ['a top-level fence marked holds open at the end (the last line opens it): #9975 closes both (`G`, `Fx`, `F`)', '1. a\n ```\n<x/>\n`````~\n   ~~~', '1. a\n ```\n<x/>\n`````~\n   ~~~\n```\n~~~x\n~~~', []],
    ['the pair is no settled output where marked holds a top-level fence open: an author body that ends `Gx`, `G` still gets main\'s closer', '1. a\n ```\n<x/>\n`````~\n   ~~~\n```x\n```', '1. a\n ```\n<x/>\n`````~\n   ~~~\n```x\n```\n\n-\n  ~~~~~', []],
    ['an author body ending `Gx`, `G` with a bare CR inside the open fence: the settled check refuses it as the writer does (the output is the same either way here: equivalent mutant)', '# h\n````  \nx\ry\n `````~\n- i\n  ```\n  ~~~\n````x\n````', '# h\n````  \nx\ry\n `````~\n- i\n  ```\n  ~~~\n````x\n````', []],
    ['a bare CR is a line end to the readers and not to the walk: left to the other passes', '# h\r````  \r `````~\r- i\r  ```\r  ~~~', '# h\r````  \r `````~\r- i\r  ```\r  ~~~', ['commonmark', 'markdownIt']],
  ])('only G does not reach: %s (#9682)', (_name, body, out, lost) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual(lost);
  });
});
