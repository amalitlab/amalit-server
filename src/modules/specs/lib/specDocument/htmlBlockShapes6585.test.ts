/** #6585 (cor:spc:030:02 (b)): three HTML-block shapes #6427 did not reach, where a later fence still swallowed the next anchor. */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { htmlBlockBeforeFence, neutraliseBodyEnd, topFenceOpenPastItems, tryCloseFenceAtEnd } from './unterminatedHtml.js';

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
    ['an info-string fence closed by a three-space indented closer (#7583)', '```js\ncode\n   ```\n</x>\n- a\n\n  ~~~', all, 7, [], '```js\ncode\n   ```\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an indented closer closes the info-string fence and a later bare run opens a second one: the shape is not taken, as the closer is not mispaired (#7376, blind F1)', '```js\ncode\n ```\ntext\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '```js\ncode\n ```\ntext\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['where main already closes the fence and keeps the anchor, main\'s closer stands: an empty line in the fence, an ordered marker (#7376, QA)', '```js\n\n```\n</textarea>\n1. b\n\n  ```', all, 7, [], '```js\n\n```\n</textarea>\n1. b\n\n  ```\n```'],
    ['the same with code in the fence (#7376, QA)', '```js\ncode\n```\n</textarea>\n1. b\n\n  ```', all, 7, [], '```js\ncode\n```\n</textarea>\n1. b\n\n  ```\n```'],
    ['a bare fence closed by a three-space indented closer (#7583)', '```\ncode\n   ```\n</x>\n- a\n\n  ~~~', all, 7, [], '```\ncode\n   ```\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['a closer indented one space (#7583)', '```\ncode\n ```\n</x>\n- a\n\n  ~~~', all, 7, [], '```\ncode\n ```\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an indented closer longer than its opener (#7583)', '```\ncode\n   `````\n</x>\n- a\n\n  ~~~', all, 7, [], '```\ncode\n   `````\n</x>\n- a\n\n  ~~~\n~~~~~x\n~~~~~'],
    ['an indented closer with spaces after it (#7583)', '```\ncode\n  ```  \n</x>\n- a\n\n  ~~~', all, 7, [], '```\ncode\n  ```  \n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an indented closer of a tilde fence (#7583)', '~~~js\ncode\n  ~~~\n</x>\n- a\n\n  ~~~', all, 7, [], '~~~js\ncode\n  ~~~\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['an indented closer before a textarea block (#7583)', '```\ncode\n   ```\n</textarea>\n- a\n\n  ~~~', textarea, 7, [], '```\ncode\n   ```\n</textarea>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['two fences, each with an indented closer (#7583)', '```\ncode\n   ```\n# h\n```js\nx\n ```\n</x>\n- a\n\n  ~~~', all, 7, [], '```\ncode\n   ```\n# h\n```js\nx\n ```\n</x>\n- a\n\n  ~~~\n~~~x\n~~~'],
    ['CRLF line ends, an indented closer (#7583)', '```\r\ncode\r\n   ```\r\n</x>\r\n- a\r\n\r\n  ~~~', all, 7, [], '```\r\ncode\r\n   ```\r\n</x>\r\n- a\r\n\r\n  ~~~\n~~~x\n~~~'],
    ['a run indented four spaces is code, not a closer (#7583)', '```\ncode\n    ```\n</x>\n- a\n\n  ~~~', all, 0, [], '```\ncode\n    ```\n</x>\n- a\n\n  ~~~\n```'],
    ['an indented run shorter than the opener is no closer (#7583)', '```\ncode\n  ``\n</x>\n- a\n\n  ~~~', all, 0, [], '```\ncode\n  ``\n</x>\n- a\n\n  ~~~\n```'],
    ['an indented run of the other character is no closer (#7583)', '```\ncode\n  ~~~\n</x>\n- a\n\n  ~~~', all, 0, [], '```\ncode\n  ~~~\n</x>\n- a\n\n  ~~~\n```'],
    ['a body the pass closed before keeps its closer: an indented closer, then a block with no marker line (#7583)', '```\ncode\n   ```\n</x>\n\n  ~~~', all, 7, [], '```\ncode\n   ```\n</x>\n\n  ~~~\n~~~'],
    ['a tab after the closer closes for CommonMark, not for marked: a backtick run closes marked\'s fence, then a tilde fence brings the two together (#7708)', '```\ncode\n  ```\t\n</x>\n- a\n\n  ~~~', all, 7, [], '```\ncode\n  ```\t\n</x>\n- a\n\n  ~~~\n```\n~~~x\n~~~'],
    ['a tilde after a backtick closer closes for marked, not for CommonMark: the same three lines (#7708)', '```\ncode\n  ```~\n</x>\n- a\n\n  ~~~', all, 0, [], '```\ncode\n  ```~\n</x>\n- a\n\n  ~~~\n```\n~~~x\n~~~'],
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
    ['a backtick in a backtick fence\'s info string makes a paragraph, so the bare run after it opens the fence (#7453)', '```a`b\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '```a`b\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a four-space indented line before the closed fence is code, so the bare run opens the fence (#7376)', '    ```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '    ```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented fence with an info string (#7376)', '\t```js\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '\t```js\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented fence line after a paragraph line (#7376)', 'p\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], 'p\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a tab-indented tilde fence: the anchor is kept on the raw body, output unchanged (#7376)', '\t~~~\ncode\n~~~\n</x>\n- a\n\n  ~~~', [], 0, [], null],
    ['a tab-indented fence line after a list item belongs to the item and ends with it, so the bare run after it opens the fence (#7453)', '- i\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '- i\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['a body #7376 closes keeps that closer, as long as the longest run, not the opener\'s own (#7453)', '\t```\ncode\n```\n</x>\n- a\n\n  ~~~~', all, 0, [], '\t```\ncode\n```\n</x>\n- a\n\n  ~~~~\n````'],
    ['the same with the item\'s fence indented two spaces: the walk places it in the item (#7593)', '- i\n  ```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '- i\n  ```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['the same under an ordered item (#7453)', '1. i\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~', all, 0, [], '1. i\n\t```\ncode\n```\n</x>\n- a\n\n  ~~~\n```'],
    ['CRLF line ends, a tab-indented fence line after a list item (#7453)', '- i\r\n\t```\r\ncode\r\n```\r\n</x>\r\n- a\r\n\r\n  ~~~', all, 0, [], '- i\r\n\t```\r\ncode\r\n```\r\n</x>\r\n- a\r\n\r\n  ~~~\n```'],
  ])('%s', (_name, body, lost, shape, lostAfter, output) => {
    expect(losers(body)).toEqual(lost);
    const lines = body.split('\n');
    expect(htmlBlockBeforeFence(lines, lines.length - 1)).toBe(shape);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(output ?? body);
    expect(losers(out)).toEqual(lostAfter);
  });
  // #7593: a second pass leaves the closed output as it is.
  it('the output for a two-space item fence is stable on a second pass', () => {
    const out = neutraliseBodyEnd('- i\n  ```\ncode\n```\n</x>\n- a\n\n  ~~~');
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

// #7453: the strict walk's own answer. a run claims that a top-level fence it opened is open at the end, so the raw body must lose the anchor
// in CommonMark: a run for a body that keeps it would let the closing pass rewrite a body the rule leaves byte for byte.
describe('#7453 topFenceOpenPastItems', () => {
  it.each<[string, string, string | null]>([
    ['a bare run after a paragraph line that looks like a fence', '```a`b\ncode\n```\nx', '```'],
    ['the same, closed again', '```a`b\ncode\n```\nx\n```', null],
    ['a run of four backticks is a fence, not a run of three with a backtick after it', '````\n~~~\nx\n````', null],
    ['a backtick in a tilde fence\'s info string: that is a fence', '~~~a`b\ncode\n~~~\nx', null],
    ['an item\'s fence, ended by a line outside the item', '- i\n\t```\ncode\n```\nx', '```'],
    ['an item\'s fence, closed inside the item', '- i\n  ```\n  code\n  ```\nx', null],
    ['an item\'s fence, closed inside the item, then a top-level fence', '- i\n  ```\n  code\n  ```\n```\nx', '```'],
    ['an item\'s fence still open at the end', '- i\n  ```\n  code', null],
    ['a blank line does not end an item\'s fence', '- i\n  ```\n\n  code\n  ```\nx', null],
    ['a run four columns into the item is no closer', '- i\n  ```\n      ```\n  ```\nx', null],
    ['a run four columns into the item is no opener', '- i\n      ```\ncode\n```\nx', '```'],
    ['a lazy line keeps the item open, so its fence is the item\'s', '- i\nlazy\n\t```\ncode\n```\nx', '```'],
    ['text after a blank line ends the item, so a tab-indented run continues that text', '- i\n\ntext\n\t```\n```\nx\n```', null],
    ['a second item', '- i\n- j\n\t```\ncode\n```\nx', '```'],
    ['an ordered marker other than 1 continues a paragraph: no answer', 'p\n2. b\n   ```\ncode\n```', null],
    ['an ordered marker other than 1 after a blank line starts an item', 'p\n\n2. b\n   ```\ncode\n```', '```'],
    // #9721: the walk reads nested items (a stack of them); the column-0 run ends both and opens a top-level fence in all three readers. It was no answer before.
    ['a nested item: the column-0 run ends both items and opens a fence (#9721)', '- i\n  - j\n```\nx', '```'],
    ['a quote of plain text above the fence: the run it opens (#9534)', '> q\n```\nx', '```'],
    ['a quote with markup in it: no answer', '> <x>\n```\nx', null],
    ['markup before the fence: no answer', '<x>\n```\nx', null],
    ['the run is the opener\'s own', '- i\n\t```\ncode\n~~~~\nx', '~~~~'],
    // marked keeps the item open past `text`, so it does not read the last run as CommonMark does.
    ['a plain line ends the item for CommonMark only', '- c\n  ~~~\n  ~~~\ntext\n  ~~~', null],
    ['the same with a blank line before a run at the item\'s column', '- c\n\t```\nx\n\n   ~~~', null],
    ['a line after a blank ends the item for both', '- c\n  ~~~\n  ~~~\n\ntext\n  ~~~', '~~~'],
    ['a backtick in the info string of a run under an item: marked ends the item there', '- i\n```a`b\n\t~~~\nx\n~~~', null],
    ['a run indented four columns does not close a top-level fence', '```\n    ```\nx', '```'],
    ['an item that starts with indented code: no answer', '-      i\n```\nx', null],
    ['markup in a deeply indented line: no answer', '- i\n        <x>\n```\nx', null],
    ['markup after a backtick in the info string: no answer', '```a`<x>\n~~~\nx', null],
    ['no fence', '- i\n\ntext', null],
  ])('%s', (_name, text, run) => {
    expect(topFenceOpenPastItems(text)).toBe(run);
    if (run !== null) {
      expect(losers(text)).toContain('commonmark');
      expect(losers(`${text}\n${run}`)).toEqual([]);
    }
  });
});

// #9514 (cor:spc:030:02 (b)): a fence opened in a list item, then a run at a column left of the item's content. The run ends the item, and the
// item's fence with it, and opens a top-level fence that nothing closes. The pass read the item's fence at the top level and paired the two runs:
// it added nothing, or it closed the item's fence, which every reader had already ended. Each row: the body, the readers that lose the anchor on
// the raw body, the output (null: unchanged), and the readers that lose it after the pass. The pass only appends: it never cuts a character.
// "The readers" are commonmark.js, markdown-it and marked themselves, each page read back by linkedom (losers()), not the pass's own model of them.
describe('#9514 a fence opened in a list item, ended with the item', () => {
  it.each<[string, string, string[], string | null, string[]]>([
    // [name, body, lost on the raw body, output, lost after]
    ['the issue\'s first row: a column-0 run after the item\'s fence', '- i\n  ```\n```', all, '- i\n  ```\n```\n```', []],
    ['the issue\'s second row: an ordered item, a tilde run after its backtick fence', '1. i\n   ```\n~~~', all, '1. i\n   ```\n~~~\n~~~', []],
    ['a blank line between the marker and the fence (#9516 shape I)', '- a\n\n  ```\n```', all, '- a\n\n  ```\n```\n```', []],
    ['the same, where main appended the item fence\'s closer (#9516 shape I)', '- b\n\n  ~~~\n```', all, '- b\n\n  ~~~\n```\n```', []],
    ['a lazy line between the marker and the fence (#9516 shape I)', '- b\np\n   ~~~\n~~~', all, '- b\np\n   ~~~\n~~~\n~~~', []],
    ['a code line after the item\'s fence ends the item first', '- i\n  ```\ncode\n```', all, '- i\n  ```\ncode\n```\n```', []],
    ['a body ending in a line feed', '1. i\n   ```\n~~~\n', all, '1. i\n   ```\n~~~\n~~~', []],
    ['CRLF line ends', '- i\r\n  ```\r\n```', all, '- i\r\n  ```\r\n```\n```', []],
    // Not certain: a fence run right under an item's paragraph line is read on in the item by marked (#9523's shape), so main's closer stands.
    ['a column-0 fence right under an item, marked keeps the anchor raw: main\'s output stands', '- b\n~~~\n```\n- i\n  ```\n  ~~~`\n   ~~~\n ```\n~~~', ['commonmark', 'markdownIt'], '- b\n~~~\n```\n- i\n  ```\n  ~~~`\n   ~~~\n ```\n~~~\n```~\n```', []],
    ['the same under an info-string fence: main\'s output stands', '- a\n~~~js\n1. a\n    indented\n   ~~~\n  ```\n```~\n- b', ['commonmark', 'markdownIt'], '- a\n~~~js\n1. a\n    indented\n   ~~~\n  ```\n```~\n- b\n```~\n```', []],
    // #9534: a type 7 line reads on in the item's paragraph, so the run that closes the last fence replaces main's `~~~~`.
    ['a type 7 line between the marker and the fence (#9534)', '- a\n</x>\n  ~~~\n````', all, '- a\n</x>\n  ~~~\n````\n````', []],
  ])('%s', (_name, body, lost, output, lostAfter) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(output ?? body);
    expect(out.startsWith(body)).toBe(true);
    expect(losers(out)).toEqual(lostAfter);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  // With onlyCertain the walk names no run where marked may read a fence run under an item's paragraph line as the item's.
  it.each<[string, string, string | null, string | null]>([
    // [name, text, run, run with onlyCertain]
    ['a column-0 run after the item\'s fence', '- i\n  ```\n```', '```', '```'],
    ['a column-0 fence right under the item\'s paragraph line', '- b\n~~~\nx', '~~~', null],
    ['the same after a lazy line', '- b\np\n~~~\nx', '~~~', null],
    ['after a blank line the item has no paragraph: certain', '- b\n\n~~~\nx', '~~~', '~~~'],
  ])('topFenceOpenPastItems, onlyCertain: %s', (_name, text, run, certainRun) => {
    expect(topFenceOpenPastItems(text)).toBe(run);
    expect(topFenceOpenPastItems(text, true)).toBe(certainRun);
  });
});

// #9515 (cor:spc:030:02 (b)): an unterminated `<!--` on a list item's lazy line, then a fence. The first pass escapes the opener to `&lt;!--`,
// which every reader reads as text that continues the item's paragraph; the fence after it then ends the item and opens a top-level fence that
// nothing closes. topFenceOpenPastItems gave no answer for a line that starts with `&`, so the pass left that fence open. A line that starts with
// the `&lt;` the first pass writes for an escaped start is now a plain line to it. Each row: the body, the readers that lose the anchor on the
// raw body, the output (null: unchanged), and the readers that lose it after the pass. The pass only escapes and appends: it never cuts.
describe('#9515 an escaped start on an item\'s lazy line, then a fence', () => {
  it.each<[string, string, string[], string | null, string[]]>([
    // [name, body, lost on the raw body, output, lost after]
    ['the issue\'s row', '- a\n<!--\n~~~js\n  ```', all, '- a\n&lt;!--\n~~~js\n  ```\n~~~', []],
    ['a four-backtick fence', '- a\n<!--\n````\n  ```', all, '- a\n&lt;!--\n````\n  ```\n````', []],
    ['an ordered item', '1. i\n<!--\n````\n  ~~~', all, '1. i\n&lt;!--\n````\n  ~~~\n````', []],
    ['the opener above the item, the fence right under it', '<!--\n1. i\n~~~js\n  ```', all, '&lt;!--\n1. i\n~~~js\n  ```\n~~~', []],
    ['text after the opener', '- a\n<!-- a note\n~~~js\n  ```', all, '- a\n&lt;!-- a note\n~~~js\n  ```\n~~~', []],
    ['CRLF line ends', '- a\r\n<!--\r\n~~~js\r\n  ```', all, '- a\r\n&lt;!--\r\n~~~js\r\n  ```\n~~~', []],
    // The same for every start the first pass escapes on such a line.
    ['a processing instruction', '- a\n<?php\n~~~js\n  ```', all, '- a\n&lt;?php\n~~~js\n  ```\n~~~', []],
    ['a declaration', '- a\n<!DOCTYPE html\n~~~js\n  ```', all, '- a\n&lt;!DOCTYPE html\n~~~js\n  ```\n~~~', []],
    ['an end tag with no `>`', '- a\n</x\n~~~js\n  ```', all, '- a\n&lt;/x\n~~~js\n  ```\n~~~', []],
    ['a start tag with no `>`', '- a\n<x\n~~~js\n  ```', all, '- a\n&lt;x\n~~~js\n  ```\n~~~', []],
    // Where the body's own last run closes the fence the walk names, the pass leaves the body after the escape: main appended a closer pair
    // there, which no reader needed (the anchor is kept either way).
    ['a body whose last run closes the fence: nothing appended', '<!--\n1. i\n   ```\n ```\t\n  ```\n1. a\n ```\t\n```', all, '&lt;!--\n1. i\n   ```\n ```\t\n  ```\n1. a\n ```\t\n```', []],
    // The rest of the line is not plain (`*`), so the walk gave no answer (#7593's deliberate character list): this was a known limit. #9523's step reads the
    // body by its lines (a column-0 fence with a list item above it, an indented fence line after it) and closes the fence.
    ['emphasis after the opener (was the known limit until #9523)', '- a\n<!-- *b*\n~~~js\n  ```', all, '- a\n&lt;!-- *b*\n~~~js\n  ```\n~~~', []],
  ])('%s', (_name, body, lost, output, lostAfter) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(output ?? body);
    expect(out.startsWith(body.replace(/<(?=[!?/A-Za-z])/g, '&lt;'))).toBe(true);
    expect(losers(out)).toEqual(lostAfter);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  // The walk's own answer: a line that starts with an escaped start is a paragraph line; anything else after `&` still gives no answer.
  it.each<[string, string, string | null]>([
    ['an escaped comment opener on a lazy line', '- a\n&lt;!--\n~~~\nx', '~~~'],
    ['an escaped processing instruction', '- a\n&lt;?php\n~~~\nx', '~~~'],
    ['an escaped end tag', '- a\n&lt;/x\n~~~\nx', '~~~'],
    ['an escaped start as the item\'s own text', '- &lt;!--\n~~~\nx', '~~~'],
    ['an escaped opener above a fence, no item', '&lt;!--\n```\nx', '```'],
    ['another character reference: no answer', '- a\n&amp;\n~~~\nx', null],
    ['markup after the escaped start: no answer', '- a\n&lt;!--<x\n~~~\nx', null],
    ['emphasis after the escaped start: no answer', '- a\n&lt;!-- *b*\n~~~\nx', null],
  ])('topFenceOpenPastItems: %s', (_name, text, run) => {
    expect(topFenceOpenPastItems(text)).toBe(run);
    expect(losers(text)).toContain('commonmark');
    if (run !== null) expect(losers(`${text}\n${run}`)).toEqual([]);
  });
});

// #9512 (cor:spc:030:02 (b)): a body that keeps the anchor in all three readers as written, where the pass appended a closer for a fence that a
// list item's end had already closed. The closer then opened a fence and swallowed the anchor. Each row: the body, the readers that lose the
// anchor on the raw body, the output (null: unchanged), and the readers that lose it after the pass. Every row but the near neighbour's is red
// on the base (each got a closer); the guard rows each fail with one #9512 guard of the item reading removed.
describe('#9512 no closer for a fence an item\'s end already closed', () => {
  it.each<[string, string, string[], string | null, string[]]>([
    // [name, body, lost on the raw body, output, lost after]
    ['the issue\'s body: a heading ends the item and its fence', '1. i\n   ```\n# h\n  ~~~\n~~~', [], null, []],
    ['a column-0 paragraph line ends the item and its fence', '- i\n  ```\np\n  ~~~\n~~~', [], null, []],
    ['a column-0 run ends the item; a new item holds the last run', '1. i\n   ```\n```\n1. a\n  ```', [], null, []],
    ['the same with a one-space run', '- i\n  ```\n ```\n1. a\n  ```', [], null, []],
    ['the near neighbour: the item closed its own fence, the tilde fence is open and still closed', '1. i\n   ```\n   ```\n# h\n~~~', all, '1. i\n   ```\n   ```\n# h\n~~~\n~~~', []],
    // Guards of the item reading (each row fails with that guard removed, and the output then loses the anchor):
    ['guard, a fence left of the item ends it: the indented run after it is no item fence', '- b\n```\n```\n  ```', all, '- b\n```\n```\n  ```\n```', []],
    ['guard, CRLF: `---\\r` ends the item', '- a\r\n---\r\n  ~~~', all, '- a\r\n---\r\n  ~~~\n~~~', []],
    ['guard, an item fence four columns from the line\'s start, two into the item', '- a\n    ~~~~ x\np\n  ```\n   ~~~~ x\n<div>\n    ````` x\n  ```\t\n~~~', ['commonmark', 'markdownIt'], '- a\n    ~~~~ x\np\n  ```\n   ~~~~ x\n<div>\n    ````` x\n  ```\t\n~~~\n`````\n~~~~~x\n~~~~~', []],
    ['guard, marked: a lazy end tag keeps the item\'s fence open', '    ``````\n- i\n  ```\n    indented\n</x>\n---\n```\n```', [], null, []],
    // A line that cuts the item's fence ends the item for the drop rule too (#9534's endOnCut; QA at ae966fba, F1): main's closer stands.
    ['guard, a cut item fence: main\'s closer is kept', '- i\n  ```\n```js\n  ```\n  ~~~', all, '- i\n  ```\n```js\n  ```\n  ~~~\n~~~', []],
    ['guard, a cut item fence after an indented run', '- a\n    ````\n ```\n ```\n  ~~~', all, '- a\n    ````\n ```\n ```\n  ~~~\n~~~', []],
  ])('%s', (_name, body, lost, output, lostAfter) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(output ?? body);
    expect(losers(out)).toEqual(lostAfter);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  // #9522 BLIND F1 (carried here): the legacy pass is main's before #7376 and takes no crossed closer (#7708); the tilde-closer body proves it.
  it('the legacy pass takes no crossed closer', () => {
    const body = '```\ncode\n  ```~\n</x>\n- a\n\n  ~~~';
    expect(tryCloseFenceAtEnd(body, true)).toBeNull();
    expect(tryCloseFenceAtEnd(body, false)).toBe(`${body}\n\`\`\`\n~~~x\n~~~`);
  });
});
