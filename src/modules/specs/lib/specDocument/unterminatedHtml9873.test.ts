/**
 * #9873 (follow-up of #9810, cor:spc:030:02 (b)): a needless closing fence after a paragraph underlined by `--` (or a bare `-`), then a tag line and a fence.
 * CommonMark and markdown-it read the `--` as a setext underline, so the tag line starts an HTML block that holds the fence, and marked reads it so too
 * where the paragraph holds no line indented four or more. The walk read the `--` as paragraph text, took the tag for one more line of it and held the fence
 * open to the end of the text, so the pass appended a closer that every reader had no use for. The walk now reads `--` and a bare `-` as the underline it is
 * where a paragraph of the top level lies directly above it, in a plain text: no block quote line, bullet line, link definition, bare carriage return or earlier tag, and one `-` line at most (a row below for each). A bare `-` is left to the old reading (stated limit below).
 *
 * Judged in commonmark.js, markdown-it and marked, each body followed by the anchor and a heading; the reference pass writes the same.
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

describe('#9873 a `--` or `-` underline over a plain paragraph: no closer, as no reader needs one', () => {
  it.each<[string, string]>([
    ['`--` over two lines, a closing tag, a fence', 'p\nc\n--\n</x>\n```x'],
    ['`--` over one line', 'p\n--\n</x>\n```x'],
    ['`--` with trailing blanks', 'p\nc\n--  \n</x>\n```x'],
    ['an opening type 7 tag', 'p\nc\n--\n<y>\n```x'],
    ['a tilde fence', 'p\nc\n--\n</x>\n~~~x'],
    ['the indented line after the underline is code, not the paragraph\'s', 'p\n--\n    c\n</x>\n```x'],
  ])('unchanged: %s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });

  // The half the walk leaves alone: a paragraph that holds a line indented four or more. Marked refuses the setext heading over it (#9701), reads the `--` and the
  // tag as lines of the paragraph, and the fence opens: the closer is needed there, and it is still written. The same body under a bare `-` (every reader keeps the anchor) is the stated limit below.
  it.each<[string, string]>([
    ['`--` under a paragraph with an indented line', 'p\n    c\n--\n</x>\n```x'],
    ['an opening tag too', 'p\n    c\n--\n<y>\n```x'],
    ['a tab-indented line', 'p\n\tc\n--\n</x>\n```x'],
    ['a space and a tab', 'p\n \tc\n--\n</x>\n```x'],
    ['two spaces and a tab, an opening tag', 'p\n  \tc\n--\n<y>\n```x'],
  ])('still closed, as marked needs it: %s', (_name, body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n\`\`\``);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });
  // KNOWN LIMIT (#9916): the issue's own repro as the thread garbled it is the indented-paragraph half too; its closer is not needed by any reader and is still written.
  it('KNOWN LIMIT: the #9810 F4 body as garbled in the thread', () => {
    const body = 'p\n    c\n--\n</x>`xp\nc\n===\n</x>\n```x';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\``);
    expect(referencePass(body, quiet)).toBe(`${body}\n\`\`\``);
  });
  it.each<[string]>([['p\n    c\n-\n</x>\n```x'], ['p\nc\n-\n</x>\n```x']])('KNOWN LIMIT (#9916): a bare `-` underline is still read as text, so a closer is written though no reader needs it: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\``);
    expect(referencePass(body, quiet)).toBe(`${body}\n\`\`\``);
  });

  // The conditions that kept the corpus runs at no new loss: each body below lost the anchor to a reader once the underline was read without them.
  it.each<[string, string]>([
    ['a bare `-` then an indented tag (seed 4 of the 300,000 run)', 'x\n-\n  <b>\n  ~~~\n\n<!<style>\r<!\r<!--\\</style>\nx\\n<?></<scri\n~~~~\npt> keeps the anchor in every reader'],
    ['a bullet line after the fence', 'c\n--\n</x>\n```x\n\n- a\n  ~~~\n````\n  `````~\n  `````  \n```'],
    ['a bullet line after, a tag before', 'para\n   </script > code\n--\n</x>\n<y>\n```~> q\n\n- i\n  ```\n```'],
    ['a tab after the dashes: marked takes no underline with a tab (seed 5 of the 300,000 run)', 'p\nc\n--  \t\n</x>\n```x'],
    ['a bare `-` line above the underline', 'p\n-\n--\n</x>\n```x'],
    ['the same, an opening tag', 'c\n-\n--\n<y>\n```x'],
    ['an underline of each kind above', '===\n-\n--\n</x>\n```x'],
    ['a bare carriage return line before the indented line', '-=\"\n\r    c\n--\n<y>\n```x'],
    ['a fence and a link definition above the paragraph', '[a]:\n```\n<b> `<pre x=` here\n```\nz<div/x<textarea></style></div>```<b><!<script>\np\nc\n--\n</x>\n```x'],
    ['a raw text tag above the paragraph', '<!\n \n#<!x<style>p\n--\n    c\n</x>\n```x<!-- c -->\n```\n<b x=\n```\nz'],
    ['a link definition above', '[a]: /u\np\nc\n--\n</x>\n```x'],
    ['an empty item above the underline', '-\nc\n--\n</x>\n```x'],
    ['a block quote line after the underline', 'Title\n--\n> -\n<b>\n`<i x=\n```\nz'],
    ['a block quote line before the paragraph', '> ***\n    > <style>\np\nc\n--\n</x>\n```x'],
    ['a list marker line above (an empty item, then a lazy line)', '-\n    c\n--\n</x>\n```x'],
    ['a list marker line above, an opening tag', '-\n    c\n--\n<y>\n```x'],
    ['a `-` with a trailing blank is an empty item to marked', '</&lt;xmp>\n- \n    <!x<x@y.z><script><a'],
  ])('keeps the anchor in every reader: %s', (_name, body) => {
    const out = neutraliseBodyEnd(body, quiet);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  it('a second pass changes nothing on the rows above', () => {
    for (const body of ['p\nc\n--\n</x>\n```x', 'p\n    c\n--\n</x>\n```x', 'p\n    c\n-\n</x>\n```x']) {
      const once = neutraliseBodyEnd(body, quiet);
      expect(neutraliseBodyEnd(once, quiet)).toBe(once);
    }
  });
});
