/**
 * #9994 (cor:spc:030:02 (b)): a one-column table whose delimiter row is dashes without a pipe (`| a |` / `--`) loses the anchor in markdown-it and
 * `neutraliseBodyEnd` wrote nothing. markdown-it reads the two lines as a table (its table rule takes a delimiter row that has no pipe when the header
 * row has one and the column counts agree; a lone `-` is no delimiter row there), so the next line is a row and the fence line after it opens a fence
 * that holds the anchor; commonmark.js reads the same two lines as a setext heading and the tag line after it opens an HTML block that holds the fence
 * line, and marked reads no table without a pipe in the delimiter row. The walk's `commonmark` model read the dashes as an underline and the tag line as
 * the start of an HTML block, so the walk answered "not hidden"; with `|--|` it was not an underline, and the walk was right.
 * Rows: the issue's body with and without a line above, CRLF, the dash variants, the header shapes; and the bodies that stay as they were.
 * Both the pass and the reference copy; a second run changes nothing.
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
const L = (...lines: string[]): string => lines.join('\n');
const crlf = (s: string): string => s.replace(/\n/g, '\r\n');
const pass = (body: string): string => neutraliseBodyEnd(body, () => undefined);
const ref = (body: string): string => referencePass(body, () => undefined);

// Bodies markdown-it reads as a one-column table and loses the anchor in; the plain closer saves all three readers.
const LOST: Array<[string, string, string]> = [
  ['the issue\'s body', L('| a |', '--', '</x>', '```x'), '\n```'],
  ['a paragraph line above', L('p', '| a |', '--', '</x>', '```x'), '\n```'],
  ['CRLF line ends', crlf(L('| a |', '--', '</x>', '```x')), '\n```'],
  ['CRLF line ends and a paragraph line above', crlf(L('p', '| a |', '--', '</x>', '```x')), '\n```'],
  ['trailing spaces after the dashes', L('| a |', '--  ', '</x>', '```x'), '\n```'],
  ['three spaces before the dashes', L('| a |', '   --', '</x>', '```x'), '\n```'],
  ['five dashes', L('| a |', '-----', '</x>', '```x'), '\n```'],
  ['a tilde fence', L('| a |', '--', '</x>', '~~~x'), '\n~~~'],
  ['a header with one pipe at its end', L('a |', '--', '</x>', '```x'), '\n```'],
  ['a header with one pipe at its start', L('| a', '--', '</x>', '```x'), '\n```'],
  ['a header whose pipe is escaped (one cell)', L('a \\| b', '--', '</x>', '```x'), '\n```'],
  ['a header indented by two spaces', L('  | a |', '--', '</x>', '```x'), '\n```'],
  ['a heading above', L('# h', '| a |', '--', '</x>', '```x'), '\n```'],
  ['a closed fence above', L('```', 'c', '```', '| a |', '--', '</x>', '```x'), '\n```'],
];
// Bodies that stay as main writes them: the closer they had, or none.
const SAME: Array<[string, string, string, boolean]> = [
  ['a tab after the dashes', L('| a |', '--\t', '</x>', '```x'), '\n```', true],
  ['the dashes indented by four spaces (code, no delimiter row)', L('| a |', '    --', '</x>', '```x'), '\n```', true],
  ['a two-column table with `--|--`', L('| a | b |', '--|--', '</x>', '```x'), '\n```', true],
  ['a two-column table with `| -- | -- |`', L('| a | b |', '| -- | -- |', '</x>', '```x'), '\n```', true],
  ['a two-column header and a one-column `--` (no table: setext)', L('| a | b |', '--', '</x>', '```x'), '', true],
  ['a one-column header and a two-column delimiter', L('| a |', '--|--', '</x>', '```x'), '\n```', true],
  ['`|--|`', L('| a |', '|--|', '</x>', '```x'), '\n```', true],
  ['`| - |`', L('| a |', '| - |', '</x>', '```x'), '\n```', true],
  ['a table without a delimiter row', L('| a |', '</x>', '```x'), '\n```', true],
  ['a header without a pipe (setext)', L('a', '--', '</x>', '```x'), '', true],
  ['a header indented by four spaces (code)', L('    | a |', '--', '</x>', '```x'), '\n```', true],
  ['a header after a tab (code)', L('\t| a |', '--', '</x>', '```x'), '\n```', true],
  ['a blank line between the header and the dashes', L('| a |', '', '--', '</x>', '```x'), '\n```', true],
  ['the table in a block quote (as main)', L('> | a |', '> --', '> </x>', '> ```x'), '', true],
  ['the table in a list item (as main)', L('- | a |', '  --', '  </x>', '  ```x'), '', true],
  ['an HTML block start of types 1 to 6 after the dashes', L('| a |', '--', '<div>', '```x'), '', true],
  // Bodies markdown-it's table ends at a line indented four columns (code), so the tag line after it opens an HTML block around the fence: as written they keep the anchor.
  ['a table ended by an indented line, then a tag line', L('| a |', '---', '    indented', '</x>', '```x'), '', false],
  ['the same in CRLF, after a closed fence (the seed run found this one)', L('  ~~~', '<y>', '~~~', '| a |', '---', '    ``', '</x>', '  ```').replace(/\n/g, '\r\n'), '', false],
  ['a header with one cell of a pipe and a letter, two indented fence lines', L('a |', '---', '    ~~~\t', '</x>', '---', '    ``x', '```'), '', false],
  ['a table ended by an indented line, a pipe delimiter row after the tag line', L('| a |', '---', '    indented', '</x>', '   ```` ', '|--|', '```'), '', false],
  // A second dash line is a row of the open table, not a delimiter row; a lone hr after a blank line is an hr.
  // A list item after the table ends it; a fence on the item's continuation line ends with the item, so the anchor after it is kept and a closer would open a fence.
  ['a list item and a fence on its continuation line after the table', L('| - |', '---', '</x>', '- a', ':-:', '</x>', '  ~~~'), '', false],
  ['a second delimiter-looking row after a one-column table row', L('| a |', '--', '| b |', '---', '</x>', '```x'), '', false],
  ['a dash line after a plain table row', L('| a |', '--', 'r |', '---', '</x>', '```x'), '', false],
  ['a second dash line in the table', L('| a |', '--', '--', '</x>', '```x'), '\n```', true],
  ['two tables', L('| a |', '--', '| b |', '', '| c |', '--', '</x>', '```x'), '\n```', true],
  ['a table, a paragraph, a blank line and a thematic break', L('| a |', '--', 'x', '', '---', '</x>', '```x'), '', false],
  ['spaced dashes are no delimiter row', L('| a |', '- - -', '</x>', '```x'), '', false],
  ['a header that lazily continues a list item (no table there)', L('- a', '| - |', '---', '<y>', '  ~~~~`'), '', false],
  // CommonMark's own reading (commonmark.js holds the fence: the tag line after a paragraph line opens nothing), with the table reading on in markdown-it only.
  ['a paragraph and a table row, then indented code', L('', '| - |', '---', 'p', '| a |', '    indented', '<y>', '```'), '\n```', true],
];

// The readers hold the fences of this body differently (markdown-it reads the table and closes the last fence on the one before). The table reading hides nothing in it
// that the other reading does not, so it is answered as on main: the closer main wrote, which two of the three readers keep.
const DISAGREE = L('~~~', '  ~~~~  ', '| a |', '---', '</x>', ' ~~~x', '   ````~', '', '~~~');

describe('#9994 a one-column table with a dash delimiter row', () => {
  it('a body the table reading does not hide is answered as before (pass and reference copy)', () => {
    expect(pass(DISAGREE)).toBe(`${DISAGREE}\n~~~~`);
    expect(ref(DISAGREE)).toBe(`${DISAGREE}\n~~~~`);
  });  for (const [name, body, closer] of LOST) {
    describe(name, () => {
      it('loses the anchor in markdown-it as written', () => {
        expect(keepsAnchor(body, readers.markdownIt!)).toBe(false);
      });
      it('the first run writes the fence character three times alone on the next line (pass and reference copy)', () => {
        expect(pass(body)).toBe(`${body}${closer}`);
        expect(ref(body)).toBe(`${body}${closer}`);
      });
      for (const [reader, render] of Object.entries(readers)) {
        it(`${reader} keeps the anchor after it`, () => {
          expect(keepsAnchor(pass(body), render)).toBe(true);
        });
      }
      it('a second run changes nothing', () => {
        const once = pass(body);
        expect(pass(once)).toBe(once);
        expect(ref(once)).toBe(once);
      });
    });
  }
  describe('bodies that stay as they were', () => {
    for (const [name, body, closer, saved] of SAME) {
      it(`${name}: as main${saved ? ', and every reader keeps the anchor' : ''}`, () => {
        expect(pass(body)).toBe(`${body}${closer}`);
        expect(ref(body)).toBe(`${body}${closer}`);
        if (saved) for (const render of Object.values(readers)) expect(keepsAnchor(pass(body), render)).toBe(true);
        else for (const render of Object.values(readers)) expect(keepsAnchor(body, render)).toBe(true);
      });
    }
  });
});
