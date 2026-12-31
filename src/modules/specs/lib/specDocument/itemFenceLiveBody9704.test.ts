/**
 * #9704 (cor:spc:030:02 (b)): a body that keeps the anchor in all three readers must come back from the first pass as it is. The plain walk
 * reads `- b` / `  ~~~` / ` ~~~` / `~~~~` as a fence the item holds that the next line closes, then a fence nothing closes, so `closeOnce`
 * appended a fourth run; the readers end the item at ` ~~~` (a less indented line), open a top-level fence there and close it on `~~~~`, so the
 * body was fine and the appended run opened a fence of its own that hid the next anchor. The item reading ({@link liveInItemReading}) reads it as
 * the readers do.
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

const BODY = '- b\n  ~~~\n ~~~\n~~~~';

describe('#9704 a body an item\'s fence and a less indented fence line leave live is left as it is', () => {
  it('the body keeps the anchor in all three readers as written', () => {
    expect(losers(BODY)).toEqual([]);
  });

  it('the first pass leaves it unchanged, and so does the mirror', () => {
    expect(pass(BODY)).toBe(BODY);
    expect(reference.neutraliseBodyEnd(BODY, () => undefined)).toBe(BODY);
    expect(losers(pass(BODY))).toEqual([]);
  });

  it.each([
    ['a backtick fence', '- b\n  ```\n ```\n````'],
    ['an ordered item', '1. b\n   ~~~\n  ~~~\n~~~~'],
    ['a line of text in the item fence', '- b\n  ~~~\n  x\n ~~~\n~~~~'],
  ])('%s', (_name, body) => {
    expect(pass(body)).toBe(body);
  });

  // The body stays as it is only where the readers' walk and the item reading both find nothing open. Each row below fails one of the two, loses the
  // anchor as written, and still gets its closer (so the rule does not keep a body that hides the anchor).
  it.each([
    ['the walk finds it live, a reader does not (marked closes the fence on ` ~~~~```)', '~~~~\n1. a\n ~~~~`\n```js\n- b\np\n~~~~'],
    ['the item reading finds it live, the walk does not', '\n1. a\n ~~~\n  ~~~\n   ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const out = pass(body);
    expect(out).not.toBe(body);
    expect(out.startsWith(body)).toBe(true);
    expect(losers(out)).toEqual([]);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(out);
  });

  it('a second pass changes nothing', () => {
    for (const body of [BODY, '~~~~\n1. a\n ~~~~`\n```js\n- b\np\n~~~~']) {
      const out = pass(body);
      expect(pass(out)).toBe(out);
    }
  });
});
