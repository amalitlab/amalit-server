/**
 * #9526 (cor:spc:030:02 (b)): a `</textarea>` line, then a fence, a blank line and a second fence. CommonMark and markdown-it read the line as an HTML block up to
 * the blank line (the fence line inside it is text, and the fence after the blank line opens at the top level); marked reads it as text, so the fence line under it opens
 * a fence the next one closes. No closer of one or two lines serves both: the three-line closer does. Judged with the three readers of htmlBlockShapes6585.test.ts.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { neutraliseBodyEnd as reference } from '../../test/bodyEndReference.js';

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

const SHAPES: [string, string][] = [
  ['</textarea>\n  ```\n\n ```\n~~~', '\n```\n~~~x\n~~~'],
  ['</textarea>\n  ~~~\n\n~~~~\n```', '\n````\n~~~~x\n~~~~'],
];

describe('#9526 </textarea> line with fences across the blank line', () => {
  it.each([
    ['</textarea>\n  ```\n\n ```\n~~~', '</textarea>\n  ```\n\n ```\n~~~\n```\n~~~x\n~~~'],
    ['</textarea>\n  ~~~\n\n~~~~\n```', '</textarea>\n  ~~~\n\n~~~~\n```\n````\n~~~~x\n~~~~'],
  ])('closes %j with the three-line closer, in every reader', (body, out) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
    expect(reference(body)).toBe(out);
  });

  // BLIND P2-2 (Joshua): marked's generic closing-tag block leaves out every end tag of CommonMark's type 1 blocks, so `</pre>`, `</script>` and `</style>` are the same shape.
  it.each(['pre', 'script', 'style'])('closes the same two shapes behind </%s>', (tag) => {
    for (const [shape, closer] of SHAPES) {
      const body = shape.replace('</textarea>', `</${tag}>`);
      expect(losers(body)).toEqual(all);
      expect(neutraliseBodyEnd(body)).toBe(`${body}${closer}`);
      expect(losers(neutraliseBodyEnd(body))).toEqual([]);
      expect(reference(body)).toBe(`${body}${closer}`);
    }
  });

  // BLIND P2-1 (Joshua): the second candidate, for a backtick fence longer than three (its run and the tilde run follow the longest fence).
  it.each([
    ['</textarea>\n```js\n   ~~~\n `` \n  ~~~\n\n   ````  \n~~~', '\n````\n~~~~x\n~~~~'],
    [' ```` \n</div>\n````\n</textarea>\n ````` x\n\n  ~~~~ \n  ``\t', '\n`````\n~~~~~x\n~~~~~'],
  ])('uses the longer closer for %j', (body, closer) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(`${body}${closer}`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
    expect(reference(body)).toBe(`${body}${closer}`);
  });

  it('keeps the neighbour that works today: the same body behind </x>', () => {
    const body = '</x>\n  ```\n\n ```\n~~~';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n\`\`\``);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  it('leaves a body that keeps its anchor as written', () => {
    for (const body of ['</textarea>\n\nplain text', '</textarea>\n```\ncode\n```']) {
      expect(losers(body)).toEqual([]);
      expect(neutraliseBodyEnd(body)).toBe(body);
    }
  });
});
