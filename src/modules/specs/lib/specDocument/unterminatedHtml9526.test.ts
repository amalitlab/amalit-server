/**
 * #9526 (cor:spc:030:02 (b)): a `---`, `***`, `___` or `===` line that ends in CRLF. The walk ends a line at LF only, so the line keeps its CR, and the
 * patterns that end in `[ \t]*$` (a thematic break, a setext underline, a break that ends a list item) did not match it: the line read as paragraph
 * text, a lone end tag under it could not start an HTML block, and the pass appended a closer for a fence the readers do not hold open, which
 * lost the next anchor. A CRLF body whose thematic break, setext underline or empty ATX heading line ends in CR now gets the change its LF twin
 * gets; that is what this file pins (the `innerNoCr` of the walk, #9591), and nothing wider. A line that ends in a lone CR is out of scope
 * (#5401's stated limit). An empty list item (`-`, `1.`) in a CRLF body is not covered: that is #9601's, and this file pins nothing about it.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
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

describe('#9526 a thematic break or setext underline that ends in CRLF', () => {
  // The `lost` column is what the readers do with the RAW body today; after a reader upgrade a failure there means the reader changed.
  // Main's output is in the comment of each row that main changed.
  it.each<[string, string, string[], string]>([
    // [name, body, lost on the raw body, exact output]
    // main: ```` appended, commonmark and markdown-it lose it; the LF twin's run is escaped.
    ['`---`, `</textarea>`, a fence run, a blank', '---\r\n</textarea>\r\n````\r\n\r\n', ['marked'], '---\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n'],
    // main: ```` appended, all three lose it (a new loss).
    ['`---`, `</x>`, a fence run, a blank', '---\r\n</x>\r\n````\r\n\r\n', [], '---\r\n</x>\r\n````\r\n\r\n'],
    // seed 31337 — main: `~~~~` appended, commonmark and markdown-it lose it; the LF twin gets the three-line closer.
    ['seed 31337', '\r\n---\r\n</textarea>\r\n````\r\n\r\n ````\r\n    indented\r\n   ~~~', ALL,
      '\r\n---\r\n</textarea>\r\n````\r\n\r\n ````\r\n    indented\r\n   ~~~\n````\n~~~~x\n~~~~'],
    // main: ```` appended, all three lose it.
    ['only the `---` line is CRLF', '---\r\n</x>\n````\n\n', [], '---\r\n</x>\n````\n\n'],
    ['`***`', '***\r\n</x>\r\n````\r\n\r\n', [], '***\r\n</x>\r\n````\r\n\r\n'],
    ['`___`', '___\r\n</x>\r\n````\r\n\r\n', [], '___\r\n</x>\r\n````\r\n\r\n'],
    ['a setext `===` underline', 'p\r\n===\r\n</x>\r\n````\r\n\r\n', [], 'p\r\n===\r\n</x>\r\n````\r\n\r\n'],
    // A break that ends a list item (the list-closing line): main appended ```` and all three lost it.
    ['`***` under a list item', '- a\r\n***\r\n</x>\r\n````\r\n\r\n', [], '- a\r\n***\r\n</x>\r\n````\r\n\r\n'],
    ['`---` under a list item', '- a\r\n---\r\n</x>\r\n````\r\n\r\n', [], '- a\r\n---\r\n</x>\r\n````\r\n\r\n'],
    // main: `~~~~~` appended (all keep it); the LF twin escapes the last run, as this body now does.
    ['`***` under a list item, then indented code and a comment', '- b\r\n***\r\n    `````\r\n</textarea>\r\n<!--\r\n~~~', ALL,
      '- b\r\n***\r\n    `````\r\n</textarea>\r\n&lt;!--\r\n&#126;&#126;&#126;'],
    // The same fault with no loss: main appended ````, which the body does not need.
    ['no blank line at the end', '---\r\n</x>\r\n````\r\n', [], '---\r\n</x>\r\n````\r\n'],
  ])('%s', (_name, body, lost, output) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(output);
    expect(losers(out)).toEqual([]);
    // The CRLF body gets the change its LF twin gets.
    expect(lf(out)).toBe(neutraliseBodyEnd(lf(body), quiet));
  });

  // #9661 (the gaps #9591's review named): a shape per branch the `innerNoCr` of #9591 changed. Each row's CRLF output is its LF twin's, and each
  // goes red when the `innerNoCr` it names is put back to `inner` (checked by hand at each, #9661): the list-closing test, the break/ATX test, or the
  // `===` test of the walk's `prev` label. The twin of a body that ends in a lone CR drops that CR (the CR at the text's end is the one the walk drops);
  // a CR inside a line stays in the twin (a bare CR is no line end, #5401).
  it.each<[string, string, string, string]>([
    // [name, body, reverted use that turns it red, exact output]
    ['a final lone CR after a `***`', '---\r\n</textarea>\r\n````\r\n\r\n***\r', 'break', '---\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n***\r'],
    ['a final lone CR after a `===`', 'p\r\n===\r\n</x>\r\n````\r\n\r\n===\r', 'underline', 'p\r\n===\r\n</x>\r\n````\r\n\r\n===\r'],
    ['a block quote `> ---`', '> ---\r\n</textarea>\r\n````\r\n\r\n', 'break', '> ---\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n'],
    ['a block quote `> ===`', '> p\r\n> ===\r\n</textarea>\r\n````\r\n\r\n', 'underline', '> p\r\n> ===\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n'],
    // A bare CR inside a CRLF body: `bareCr` picks LIST_CLOSING_LINE_MAIN, which now gets `innerNoCr` too.
    ['a bare CR in the body, `***` ends the item', '- b\r\n***\r\n    `````\r\n</textarea>\r\n<!--\r\nx\ry\r\n~~~', 'list', '- b\r\n***\r\n    `````\r\n</textarea>\r\n&lt;!--\r\nx\ry\r\n&#126;&#126;&#126;'],
    ['a bare CR in the body, `#` ends the item', '- a\r\n#\r\n    ```\r\n</textarea>\r\n<!--\r\nx\ry\r\n~~~', 'list', '- a\r\n#\r\n    ```\r\n</textarea>\r\n&lt;!--\r\nx\ry\r\n&#126;&#126;&#126;'],
    // `___` (the generator has none) ends the item.
    ['`___` ends the item, a fence run', '- a\r\n___\r\n</textarea>\r\n````\r\n\r\n', 'break', '- a\r\n___\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n'],
    ['`___` ends the item, indented code and a comment', '- a\r\n___\r\n    ```\r\n</textarea>\r\n<!--\r\n~~~', 'list', '- a\r\n___\r\n    ```\r\n</textarea>\r\n&lt;!--\r\n&#126;&#126;&#126;'],
    // `===` is no list-closing line (LIST_CLOSING_LINE has no `=`): it underlines the paragraph of the item, which is what its row pins.
    ['`===` under a paragraph of a list item', '- a\r\n\r\n  p\r\n===\r\n</textarea>\r\n````\r\n\r\n', 'underline', '- a\r\n\r\n  p\r\n===\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n'],
    // An empty ATX heading: the heading alternative of the same test now gets `innerNoCr`.
    ['an empty ATX heading `#`', '#\r\n</x>\r\n````\r\n\r\n', 'break', '#\r\n</x>\r\n````\r\n\r\n'],
    ['an empty ATX heading `#`, a fence run', '#\r\n</textarea>\r\n````\r\n\r\n', 'break', '#\r\n</textarea>\r\n&#96;&#96;&#96;&#96;\r\n\r\n'],
    ['an empty ATX heading `#` ends the item', '- a\r\n#\r\n    ```\r\n</textarea>\r\n<!--\r\n~~~', 'list', '- a\r\n#\r\n    ```\r\n</textarea>\r\n&lt;!--\r\n&#126;&#126;&#126;'],
  ])('%s', (_name, body, _use, output) => {
    const twin = (b: string) => lf(b).replace(/\r$/, '');
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(output);
    expect(losers(out)).toEqual([]);
    expect(twin(out)).toBe(neutraliseBodyEnd(twin(body), quiet));
  });

  // Right on main, unchanged: an end tag with no break above, a type 6 block, a break that ends in LF, a heading.
  it.each([
    '</x>\r\n````\r\n\r\n',
    '---\r\n</div>\r\n````\r\n\r\n',
    '---\n</x>\r\n````\r\n\r\n',
    '# h\r\n</x>\r\n````\r\n\r\n',
  ])('neighbour %j stays unchanged', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
  });

  // Acceptance 3: the LF twins keep main's exact output.
  it.each<[string, string]>([
    ['---\n</textarea>\n````\n\n', '---\n</textarea>\n&#96;&#96;&#96;&#96;\n\n'],
    ['---\n</x>\n````\n\n', '---\n</x>\n````\n\n'],
    ['\n---\n</textarea>\n````\n\n ````\n    indented\n   ~~~', '\n---\n</textarea>\n````\n\n ````\n    indented\n   ~~~\n````\n~~~~x\n~~~~'],
    ['***\n</x>\n````\n\n', '***\n</x>\n````\n\n'],
    ['p\n===\n</x>\n````\n\n', 'p\n===\n</x>\n````\n\n'],
    ['- a\n***\n</x>\n````\n\n', '- a\n***\n</x>\n````\n\n'],
    ['- b\n***\n    `````\n</textarea>\n<!--\n~~~', '- b\n***\n    `````\n</textarea>\n&lt;!--\n&#126;&#126;&#126;'],
    ['---\n</x>\n````\n', '---\n</x>\n````\n'],
  ])('the LF twin %j keeps its output', (body, output) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(output);
  });

  /**
   * Acceptance 2, on a smaller set: bodies from the generator of #9516's sort (Bridget's lines, with `***` and a setext underline added), LF only,
   * half of them ending in a blank line, each run once as written and once with CRLF. On main 29 of these 7,500 keep the anchor with LF and lose
   * it with CRLF, and 57 CRLF outputs differ from their LF twin's (Arden's run, 6d451b36ef). The full run (five seeds x 30,000): 435 and 930 on
   * main; 0 and 1 after the fix (the one left holds no break line, `- a`/`</textarea>`/`- b`/`# h`/`> q`/`   `````~`/`1. a`/`</textarea>`).
   * The generator has no empty list item (`-`, `1.`) line; a body that holds one is #9601's, and 0 and 1 hold only without it.
   * Its own timeout (below), not the slow list: it is slow for the corpus it pins, but under the list's 5 s rule locally.
   */
  it('a CRLF body gets the change its LF twin gets, over generated bodies', () => {
    const OPEN = ['```', '```js', '~~~', '~~~js', '````', ' ```', '  ```', '- i\n  ```', '1. i\n   ```'];
    const IND = ['', ' ', '  ', '   ', '    '];
    const TRAIL = ['', ' ', '  ', '\t', '~', '`', 'x', ' x'];
    const CLOSE = ['```', '~~~', '````', '``', '`````', '~~~~'];
    const OTHER = ['code', '</x>', '</textarea>', '<div>', '</div>', '<!--', '- a', '- b', '1. a', '', '# h', '---', '***', 'p\n===', 'p', '  ~~~', '  ```', '   ~~~', '> q', '    indented'];
    let seed = 0;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
    const gen = (): string => {
      const lines: string[] = [];
      const n = 2 + Math.floor(rnd() * 7);
      for (let k = 0; k < n; k += 1) {
        const r = rnd();
        if (r < 0.2) lines.push(pick(OPEN));
        else if (r < 0.4) lines.push(pick(IND) + pick(CLOSE) + pick(TRAIL));
        else lines.push(pick(OTHER));
      }
      if (rnd() < 0.5) lines.push(pick(['  ~~~', '  ```', '~~~', '```']));
      return lines.join('\n') + (rnd() < 0.5 ? '\n\n' : '');
    };
    const notTwin: string[] = [];
    const lostWithCrlf: string[] = [];
    for (const s of [1, 2, 3, 4, 5]) {
      seed = s;
      for (let i = 0; i < 1500; i += 1) {
        const body = gen();
        const crlf = body.replace(/\n/g, '\r\n');
        const outLf = neutraliseBodyEnd(body, quiet);
        const outCrlf = neutraliseBodyEnd(crlf, quiet);
        if (lf(outCrlf) !== outLf) notTwin.push(crlf);
        if (losers(outCrlf).length > 0 && losers(outLf).length === 0) lostWithCrlf.push(crlf);
      }
    }
    expect(lostWithCrlf).toEqual([]);
    expect(notTwin).toEqual([]);
    // 2.5 s locally, 6.2 s on a CI shard (over vitest's 5 s default at 7c777f7f): the 7,500 bodies are three Markdown readers each, so the
    // test states its own budget.
  }, 60_000);
});
