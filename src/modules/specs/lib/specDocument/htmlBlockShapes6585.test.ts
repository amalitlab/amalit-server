/** #6585 (cor:spc:030:02 (b)): three HTML-block shapes #6427 did not reach, where a later fence still swallowed the next anchor. */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { htmlBlockBeforeFence, neutraliseBodyEnd } from './unterminatedHtml.js';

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

// #6940: shapes next to the recognised one. Each row gives the body; the readers that lose the anchor on the raw body (`lost`); what
// htmlBlockBeforeFence answers for the last line, the fence (0: not the shape, so #6427's walk decides; 6 or 7: the shape, with the block's
// type; the rows pin the shape's own answer, so a widened indent or a dropped guard is red on the row, not only on a rewritten output); the
// readers that still lose it after neutraliseBodyEnd (`lostAfter`); and the exact output, null when the body is returned unchanged.
// A row with a non-empty `lostAfter` is a KNOWN LIMIT: the anchor is lost today, the row pins today's output, and the fix is its own issue
// (cor:spc:030:02 (b): the server escapes or closes only to keep the anchor, so a lost anchor is a finding, never a correct result).
// `</x>` and `<x>` open a type 7 block, `</div>` and `<p>` a type 6 one; `</textarea>` is type 7 too, and marked reads it as text.
describe('#6940 shapes next to the #6585 shape', () => {
  const textarea = ['commonmark', 'markdownIt'];
  it.each<[string, string, string[], 0 | 6 | 7, string[], string | null]>([
    // [name, body, lost on the raw body, shape answer, lost after, output]
    ['opener after a list item', '- item\n</x>\n- a\n\n  ~~~', [], 0, [], null],
    ['opener after a quote', '> q\n</x>\n- a\n\n  ~~~', [], 0, [], null],
    ['a second item after a blank', '</x>\n- a\n\n- b\n\n  ~~~', [], 0, [], null],
    ['a second item after a blank, type 7 opener', '</textarea>\n- a\n\n- b\n\n  ~~~', [], 0, [], null],
    ['several blank lines', '</x>\n- a\n\n\n\n  ~~~', all, 7, [], '</x>\n- a\n\n\n\n  ~~~\n~~~x\n~~~'],
    ['several blank lines, textarea', '</textarea>\n- a\n\n\n\n  ~~~', textarea, 7, [], '</textarea>\n- a\n\n\n\n  ~~~\n~~~x\n~~~'],
    ['a tab-indented last fence', '</x>\n- a\n\n\t~~~', [], 7, [], null],
    ['an info string on the last fence', '</x>\n- a\n\n  ~~~js', all, 7, [], '</x>\n- a\n\n  ~~~js\n~~~x\n~~~'],
    ['an info string on a backtick last fence, textarea', '</textarea>\n- a\n\n  ```js', textarea, 7, [], '</textarea>\n- a\n\n  ```js\n```x\n```'],
    ['CRLF line ends', '</x>\r\n- a\r\n\r\n  ~~~', all, 7, [], '</x>\r\n- a\r\n\r\n  ~~~\n~~~x\n~~~'],
    ['CRLF line ends after a closed fence, textarea', '```\r\ncode\r\n```\r\n</textarea>\r\n- a\r\n\r\n  ~~~', textarea, 7, [], '```\r\ncode\r\n```\r\n</textarea>\r\n- a\r\n\r\n  ~~~\n~~~x\n~~~'],
    ['a closed fence closed by a tab-indented closer', '```\ncode\n\t```\n</x>\n- a\n\n  ~~~', all, 0, [], '```\ncode\n\t```\n</x>\n- a\n\n  ~~~\n```'],
    ['no blank before the fence, after a closed fence, textarea', '```\ncode\n```\n</textarea>\n- a\n   ```', [], 0, [], null],
    ['no blank before the fence, after a closed fence', '```\ncode\n```\n</x>\n- a\n   ```', [], 0, [], null],
    ['a type 7 opener indented four spaces', '    </x>\n- a\n\n  ~~~', [], 0, [], null],
    ['a type 7 opener indented four spaces, a plain tag', '    <x>\n- a\n\n  ~~~', [], 0, [], null],
    ['a type 7 opener indented three spaces', '   </x>\n- a\n\n  ~~~', all, 7, [], '   </x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['a type 6 opener (<p>)', '<p>\n- a\n\n  ~~~', all, 6, [], '<p>\n- a\n\n  ~~~\n~~~'],
    ['an entity in a block line', '</x>\n- a &amp; b\n\n  ~~~', all, 7, [], '</x>\n- a &amp; b\n\n  ~~~\n~~~x\n~~~'],
    ['emphasis starts a block line', '</x>\n- *a*\n\n  ~~~', all, 0, [], '</x>\n- *a*\n\n  ~~~\n~~~x\n~~~'],
    ['a quote line in the block', '</x>\n> x\n\n  ~~~', all, 0, [], '</x>\n> x\n\n  ~~~\n~~~'],
    ['a closed fence with an info string before the block (#7376)', '```js\ncode\n```\n</x>\n- a\n\n  ~~~', all, 7, [], '```js\ncode\n```\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['the same before a textarea block (#7376)', '```js\ncode\n```\n</textarea>\n- a\n\n  ~~~', textarea, 7, [], '```js\ncode\n```\n</textarea>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an info-string fence closed by a three-space indented closer: not paired, so not the shape; KNOWN LIMIT (#7453)', '```js\ncode\n   ```\n</x>\n- a\n\n  ~~~', all, 0, all, null],
    ['an indented closer closes the info-string fence and a later bare run opens a second one: the shape is not taken, as the closer is not mispaired (#7376, blind F1)', '```js\ncode\n ```\ntext\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '```js\ncode\n ```\ntext\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['where main already closes the fence and keeps the anchor, main\'s closer stands: an empty line in the fence, an ordered marker (#7376, QA)', '```js\n\n```\n</textarea>\n1. b\n\n  ```', all, 7, [], '```js\n\n```\n</textarea>\n1. b\n\n  ```\n```'],
    ['the same with code in the fence (#7376, QA)', '```js\ncode\n```\n</textarea>\n1. b\n\n  ```', all, 7, [], '```js\ncode\n```\n</textarea>\n1. b\n\n  ```\n```'],
    ['a bare fence closed by a three-space indented closer: as on main, not paired; KNOWN LIMIT (#7453)', '```\ncode\n   ```\n</x>\n- a\n\n  ~~~', all, 0, all, null],
    ['an info-string fence closed by a longer run (four backticks) (#7376, blind F7)', '```js\ncode\n````\n</x>\n- a\n\n  ~~~', all, 7, [], '```js\ncode\n````\n</x>\n- a\n\n  ~~~\n~~~~x\n~~~~'],
    ['a shorter would-be closer does not close an info-string fence: not the shape (#7376, blind F7)', '```js\ncode\n``\n</x>\n- a\n\n  ~~~', all, 0, [], '```js\ncode\n``\n</x>\n- a\n\n  ~~~\n```'],
    ['the other fence character does not close an info-string fence: not the shape (#7376, blind F7)', '```js\ncode\n~~~\n</x>\n- a\n\n  ~~~', all, 0, [], '```js\ncode\n~~~\n</x>\n- a\n\n  ~~~\n```'],
    ['an info-string fence never closed before the block: not the shape (#7376, blind F7)', '```js\ncode\n</x>\n- a\n\n  ~~~', all, 0, [], '```js\ncode\n</x>\n- a\n\n  ~~~\n```'],
    ['CRLF line ends, an info-string fence (#7376, blind F7)', '```js\r\ncode\r\n```\r\n</x>\r\n- a\r\n\r\n  ~~~', all, 7, [], '```js\r\ncode\r\n```\r\n</x>\r\n- a\r\n\r\n  ~~~\n~~~x\n~~~'],
    ['CRLF line ends, a tab-indented opening fence (#7376, blind F7)', '\t```\r\ncode\r\n```\r\n</x>\r\n- a\r\n\r\n  ~~~', all, 0, [], '\t```\r\ncode\r\n```\r\n</x>\r\n- a\r\n\r\n  ~~~\n```'],
    ['indented prose before the closed fence (#7376, blind F7)', 'p\n    indented prose\n```\n</x>\n- a\n\n  ~~~', all, 0, [], 'p\n    indented prose\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['two spaces and a tab are indented code too (column 4) (#7376, blind F5)', '  \t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '  \t```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented line before the block is code, so the bare run after it opens the fence (#7376)', '\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '\t```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tilde fence with an info string before the block (#7376)', '~~~tilde\ncode\n~~~\n</x>\n- a\n\n  ~~~', all, 7, [], '~~~tilde\ncode\n~~~\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an info string of several words (#7376)', '```js title="x"\ncode\n```\n</x>\n- a\n\n  ~~~', all, 7, [], '```js title="x"\ncode\n```\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an info-string fence closed by a longer run (#7376)', '```js\ncode\n`````\n</x>\n- a\n\n  ~~~', all, 7, [], '```js\ncode\n`````\n</x>\n- a\n\n  ~~~\n~~~~~x\n~~~~~'],
    ['a type 6 opener after an info-string fence (#7376)', '```js\ncode\n```\n<p>\n- a\n\n  ~~~', all, 6, [], '```js\ncode\n```\n<p>\n- a\n\n  ~~~\n~~~'],
    ['an info-string fence and a block with no marker line: not the shape, #6427\'s closer stands as on main (#7376)', '```js\ncode\n```\n</x>\n\n  ~~~', all, 0, [], '```js\ncode\n```\n</x>\n\n  ~~~\n~~~'],
    ['an info-string fence and a plain text line, no marker: the same', '```js\ncode\n```\n</x>\ntext\n\n  ~~~', all, 0, [], '```js\ncode\n```\n</x>\ntext\n\n  ~~~\n~~~'],
    ['KNOWN LIMIT (#7453): a backtick in a backtick fence\'s info string makes a paragraph, which the shape does not judge', '```a`b\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, all, null],
    ['a four-space indented line before the closed fence is code, so the bare run opens the fence (#7376)', '    ```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '    ```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented fence with an info string (#7376)', '\t```js\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '\t```js\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented fence line after a paragraph line (#7376)', 'p\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], 'p\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented tilde fence: the anchor is kept on the raw body, output unchanged (#7376)', '\t~~~\ncode\n~~~\n</x>\n- a\n\n  ~~~', [], 0, [], null],
    ['KNOWN LIMIT (#7453): a tab-indented fence line after a list item belongs to the item, which the walk does not judge', '- i\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, all, null],
  ])('%s', (_name, body, lost, shape, lostAfter, output) => {
    expect(losers(body)).toEqual(lost);
    const lines = body.split('\n');
    expect(htmlBlockBeforeFence(lines, lines.length - 1)).toBe(shape);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(output ?? body);
    expect(losers(out)).toEqual(lostAfter);
  });
});
