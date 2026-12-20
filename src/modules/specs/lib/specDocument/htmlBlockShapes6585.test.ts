/** #6585 (cor:spc:030:02 (b)): three HTML-block shapes #6427 did not reach, where a later fence still swallowed the next anchor. */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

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
const all = ['commonmark', 'markdownIt', 'marked'];

describe('#6585 three HTML-block shapes', () => {
  // The expected `lost` lists are what the three readers (commonmark.js, markdown-it, marked) do with the RAW body today. After a reader
  // upgrade a failure on that first assertion means the reader changed: update the table to the new behaviour, it is not a bug here.
  it.each([
    [' </textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    ['  </textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    ['   </textarea>\n- a\n\n  ~~~', ['commonmark', 'markdownIt']],
    [' </div>\n- a\n\n  ~~~', all],
    ['</div>\n- a\nordinary HTML content\n- b\n\n  ~~~', all],
    ['# Heading\n</x>\n- a\n\n  ~~~', all],
    ['---\n</x>\n- a\n\n  ~~~', all],
    ['```\ncode\n```\n</x>\n- a\n\n  ~~~', all],
  ])('keeps the anchor after %j', (body, lost) => {
    expect(losers(body)).toEqual(lost);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    '    </textarea>\n- a\n\n  ~~~',
    'p\n</x>\n- a\n\n  ~~~',
  ])('stays byte for byte: %j', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #6024's pin (fenceListState6202.test.ts): the output main already gives, unchanged by the relaxed guard.
  it('the #6024 heading variant keeps its current output', () => {
    expect(neutraliseBodyEnd('</textarea>\n- a\n# h\n  ~~~')).toBe('</textarea>\n- a\n# h\n  &#126;&#126;&#126;');
  });
});

// #6940: shapes next to the recognised one. Each row records what the three readers do with the raw body (`lost`), what they do after
// neutraliseBodyEnd (`lostAfter`), and whether the body is rewritten. A row with a non-empty `lostAfter` is a KNOWN LIMIT: the anchor is lost
// today, the row pins today's output, and the fix is its own issue (cor:spc:030:02 (b) says the server escapes or closes only to keep the
// anchor, so a lost anchor is a finding, never a correct result).
describe('#6940 shapes next to the #6585 shape', () => {
  const textarea = ['commonmark', 'markdownIt'];
  it.each<[string, string, string[], string[], boolean]>([
    // [name, body, lost raw, lost after, rewritten]
    ['opener after a list item', '- item\n</x>\n- a\n\n  ~~~', [], [], false],
    ['opener after a quote', '> q\n</x>\n- a\n\n  ~~~', [], [], false],
    ['second item after a blank', '</x>\n- a\n\n- b\n\n  ~~~', [], [], false],
    ['second item after a blank, type 7', '</textarea>\n- a\n\n- b\n\n  ~~~', [], [], false],
    ['several blank lines', '</x>\n- a\n\n\n\n  ~~~', all, [], true],
    ['several blank lines, type 7', '</textarea>\n- a\n\n\n\n  ~~~', textarea, [], true],
    ['tab-indented last fence', '</x>\n- a\n\n\t~~~', [], [], false],
    ['info string on the last fence', '</x>\n- a\n\n  ~~~js', all, [], true],
    ['info string on a backtick last fence, type 7', '</textarea>\n- a\n\n  ```js', textarea, [], true],
    ['CRLF line ends', '</x>\r\n- a\r\n\r\n  ~~~', all, [], true],
    ['CRLF line ends after a closed fence, type 7', '```\r\ncode\r\n```\r\n</textarea>\r\n- a\r\n\r\n  ~~~', textarea, [], true],
    ['closed fence closed by a tab-indented closer', '```\ncode\n\t```\n</x>\n- a\n\n  ~~~', all, [], true],
    // The `k >= i` guard: no blank line before the fence puts the fence inside the block. Without the guard a closed fence before a
    // type 7 opener gets a closer appended; #6024's heading pin fails earlier, on the `#` line, and never reached it.
    ['no blank before the fence, after a closed fence', '```\ncode\n```\n</textarea>\n- a\n   ```', [], [], false],
    ['no blank before the fence, after a closed fence, type 6', '```\ncode\n```\n</x>\n- a\n   ```', [], [], false],
    // The type 7 indent: four spaces is an indented code block, three is still a block opener.
    ['type 7 opener indented four spaces', '    </x>\n- a\n\n  ~~~', [], [], false],
    ['type 7 opener indented four spaces, a plain tag', '    <x>\n- a\n\n  ~~~', [], [], false],
    ['type 7 opener indented three spaces', '   </x>\n- a\n\n  ~~~', all, [], true],
    // Intentionally unhandled by the shape (the doc comment on htmlBlockBeforeFence): main's earlier handling decides.
    ['a <p> opener', '<p>\n- a\n\n  ~~~', all, [], true],
    ['emphasis in a block line', '</x>\n- *a*\n\n  ~~~', all, [], true],
    ['a quote line in the block', '</x>\n> x\n\n  ~~~', all, [], true],
    ['an entity in a block line', '</x>\n- a &amp; b\n\n  ~~~', all, [], true],
    // KNOWN LIMITS: the anchor is still lost after neutraliseBodyEnd. Pinned as today's output, not as correct behaviour.
    ['KNOWN LIMIT: closed fence with an info string before the block', '```js\ncode\n```\n</x>\n- a\n\n  ~~~', all, all, false],
    ['KNOWN LIMIT: closed fence with an info string before a type 7 block', '```js\ncode\n```\n</textarea>\n- a\n\n  ~~~', textarea, textarea, false],
    ['KNOWN LIMIT: tab-indented opening fence before the block', '\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, all, false],
  ])('%s', (_name, body, lost, lostAfter, rewritten) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual(lostAfter);
    expect(out !== body).toBe(rewritten);
  });
});
