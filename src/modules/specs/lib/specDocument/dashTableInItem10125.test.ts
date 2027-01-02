/**
 * #10125 (cor:spc:030:02 (b)), a follow-up of #9994: markdown-it's table rule runs before its list rule, so a line such as `- a |` followed by a pipe-free dash line is the
 * header and delimiter row of a one-column table, not a list item. The rows then take the tag line, and a fence line after it opens a fence (at the top level, whatever its
 * indent) that holds the anchor. commonmark.js and marked read a list item there whose fence ends with the item, so both keep the anchor. The walk read the marker as an item
 * and said "not hidden" (#10121 read the delimiter row only for a header line in no container). Rows: the issue's body in its marker forms, and the bodies that stay as they were.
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

// The closer is indented as the fence line is: commonmark.js and marked read an item whose fence a closer at column 0 would leave open (it ends the item).
// Bodies markdown-it reads as a one-column table (its table rule runs before the list rule, so `- a |` is a header row and no list item) and loses the anchor in.
const LOST: Array<[string, string, string]> = [
  ['the issue\'s body', L('- a |', '  --', '  </x>', '  ```x'), '\n  ```'],
  ['an ordered marker', L('1. a |', '   --', '   </x>', '   ```x'), '\n   ```'],
  ['an ordered marker and three dashes', L('1. a |', '   ---', '   </x>', '   ```x'), '\n   ```'],
  ['a star marker', L('* a |', '  --', '  </x>', '  ```x'), '\n  ```'],
  ['a plus marker', L('+ a |', '  --', '  </x>', '  ```x'), '\n  ```'],
  ['CRLF line ends', crlf(L('- a |', '  --', '  </x>', '  ```x')), '\n  ```'],
  ['a tilde fence', L('- a |', '  --', '  </x>', '  ~~~x'), '\n  ~~~'],
  ['trailing spaces after the dashes', L('- a |', '  --  ', '  </x>', '  ```x'), '\n  ```'],
  ['no tag line', L('- a |', '  --', '  ```x'), '\n  ```'],
  ['the dashes indented three spaces', L('- a |', '   --', '   </x>', '   ```x'), '\n   ```'],
];
// Bodies that stay as main writes them, and every reader keeps the anchor after the pass (or as written).
const SAME: Array<[string, string, string, boolean]> = [
  ['the same shape at the top level (#10121)', L('a |', '--', '</x>', '```x'), '\n```', true],
  ['a header of two cells (`- | a |` is `-` and `a`)', L('- | a |', '  --', '  </x>', '  ```x'), '', false],
  ['a paragraph line before the header line in the item', L('- p', '  a |', '  --', '  </x>', '  ```x'), '', false],
  ['a second item before the header item', L('- z', '- a |', '  --', '  </x>', '  ```x'), '', false],
  ['a nested marker', L('- - a |', '    --', '    </x>', '    ```x'), '', false],
  ['the dashes indented four spaces (code, no delimiter row)', L('- a |', '    --', '    </x>', '    ```x'), '', false],
  ['a quote', L('> a |', '> --', '> </x>', '> ```x'), '', false],
  ['no dash line (a list item with a paragraph)', L('- a |', '  x', '  </x>', '  ```x'), '', false],
  ['a header without a pipe (a list item with a setext heading)', L('- a', '  --', '  </x>', '  ```x'), '', false],
  ['the fence at column 0 (ends the item; as main)', L('- a |', '  --', '  </x>', '```x'), '\n```', true],
  // The header's cell count mirrors markdown-it's split at unescaped pipes; a pipe inside a backtick span is left as a pipe (markdown-it's own code-span handling is not mirrored).
  ['a header with a pipe inside a backtick span (one cell to markdown-it; every reader keeps the anchor as written)', L('- `a|b`', '  --', '  </x>', '  ```x'), '', false],
  // A list item after the table holds the fence: its fence ends with the item, so the anchor after it is kept and a closer would open a fence.
  ['a later list item holds the fence', L('1. a |', '---', '- i', '  ```', '  |--|'), '', false],
  ['a lone dash under the header (no delimiter row)', L('- a |', '  -', '  </x>', '  ```x'), '', false],
];
// Shapes of the same cause that this change does not fix (each its own issue if the sweep shows a loss): today's output, markdown-it loses the anchor.
const UNFIXED: Array<[string, string]> = [
  // BLIND's P2: a line at a smaller indent than the item's content ends the item for commonmark.js and marked; an indented closer would be a top-level fence's there, so none is written.
  ['the dash line at column 0 and the fence indented', L('- a |', '--', '<x>', '  ```x', 'x')],
  ['the dash line at column 0, the tag line indented', L('- a |', '--', '  <x>', '  ```x')],
  ['a pipe delimiter row under the header item', L('- a |', '  |--|', '  </x>', '  ```x')],
  ['a one-column dash table at the top level and a lone `=` line after a blank line (marked reads the `=` differently; its own issue)', L('| a |', '--', '</x>', '```x', '', 'z', '=')],
  ['four fence lines (the readers pair them differently; the walk\'s answer for marked is not one to close on)', L('- a |', '--', '  ```', '  x', ':-:', '   ~~~', '```  ', ' ```')],
  ['two cells and `--|--` under the header item', L('- a | b |', '  --|--', '  </x>', '  ```x')],
];

describe('#10125 a one-column dash table whose header line starts with a list marker', () => {
  for (const [name, body, closer] of LOST) {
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
  describe('shapes of the same cause that are not fixed here (unfixed: today\'s output)', () => {
    for (const [name, body] of UNFIXED) {
      it(`${name}: nothing written, markdown-it still loses the anchor`, () => {
        expect(pass(body)).toBe(body);
        expect(ref(body)).toBe(body);
        expect(keepsAnchor(body, readers.markdownIt!)).toBe(false);
      });
    }
  });
});
