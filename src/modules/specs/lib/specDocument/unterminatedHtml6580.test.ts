/**
 * #6580: variants of #6204 that its table did not list, and the open outer fence its pins named. The next part's anchor must stay a live anchor
 * in every reader (cor:spc:030:02 (b)).
 */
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
const page = (body: string, render: (source: string) => string): ReturnType<typeof parseHTML>['document'] =>
  parseHTML(`<!doctype html><html><body>${render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`)}</body></html>`).document;
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const document = page(body, render);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string) => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);
const all = ['commonmark', 'markdownIt', 'marked'];

describe('#6580 hash line variants of #6204', () => {
  it.each([
    ['- a\n#x\n  ```js'],
    ['- a\n#x\n  ~~~js'],
    ['- a\n#x\n#y\n  ~~~'],
    ['- a\nb\n#x\n  ~~~'],
    ['- a\n  b\n#x\n  ~~~'],
    ['- a\n #x\n  ~~~'],
    ['- a\n#x\n   ~~~ js'],
    ['1. a\n#123\n   ```ts'],
  ])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(['marked']);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('keeps the anchor when the fence holds content', () => {
    const body = '- a\n#x\n  ~~~\ncode';
    expect(losers(body)).toEqual(['marked']);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // CommonMark ends the item at the unindented `let` line, so the fence never held it there: only marked read it as code. The escaped opener
  // makes it the same prose in every reader.
  it('shows a fence with content as the same prose in every reader', () => {
    for (const render of Object.values(readers)) {
      const document = page(neutraliseBodyEnd('- a\n#x\n  ~~~js\nlet x = 1'), render);
      expect(document.querySelector('pre')).toBeNull();
      expect(document.body.textContent).toContain('let x = 1');
    }
  });
  it('leaves a fence whose content holds markup as it was', () => {
    for (const body of ['- a\n#x\n  ~~~\n<b>x</b>', '- a\n#x\n  ~~~\n- b', '- a\n#x\n  ~~~\n# h', '- a\n#x\n  ~~~\n[x](y)']) {
      expect(neutraliseBodyEnd(body)).toBe(body);
    }
  });
});

describe('#6580 open outer fence above a #6204 shape', () => {
  it.each(['```\n- a\n#x\n  ~~~', '~~~~\n- a\n#x\n  ~~~', '```\n- a\n#x\n\n  ~~~', 'text\n\n```js\n- a\n#x\n  ~~~'])('closes the outer fence: %j', body => {
    expect(losers(body)).toEqual(all);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(out.startsWith(body)).toBe(true);
  });
  it('shows the lines it held as code', () => {
    for (const render of Object.values(readers)) {
      const document = page(neutraliseBodyEnd('```\n- a\n#x\n  ~~~'), render);
      expect(document.querySelector('pre code')?.textContent).toBe('- a\n#x\n  ~~~\n');
    }
  });
});

describe('#6580 shapes that stay as they were', () => {
  // Each is no #6204 shape, so the fence is closed (never escaped) exactly as before: the body plus one bare closer.
  it.each([
    // A real heading is #6204's own guard.
    '- a\n##\n  ~~~',
    // No list line above the hash line.
    'a\n#x\n  ~~~',
    // A blank line ends the item: the hash line is no continuation.
    '- a\n\nb\n#x\n  ~~~',
  ])('only closes %j', body => {
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    // The closer is the old behaviour, so no reader is worse off. (A closed outer fence above and a bare run after the opener was listed here until #7241, which escapes it.)
    expect(losers(neutraliseBodyEnd(body)).filter(name => !losers(body).includes(name))).toEqual([]);
  });
  // Lines after the opener that could start a block or an inline are not prose: nothing is escaped. (A blank line then prose was listed here
  // until #7241, which escapes it: unterminatedHtml7241.test.ts.)
  it.each(['- a\n#x\n  ~~~\n*b', '- a\n#x\n  ~~~\n1. b'])('leaves %j as authored', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #9560: the `<!--` is no longer left as authored. The item's end closes its fence for CommonMark and markdown-it, which then open a comment there that nothing ends,
  // so the opener is escaped. Marked reads the `#x` line as its own block, so the fence is a top-level one that nothing closes: it still loses the anchor (a fence
  // shape of its own, not the comment's), and the escape makes no reader worse off.
  it('escapes the `<!--` after the item fence (#9560): no reader is worse off, and CommonMark and markdown-it keep the anchor', () => {
    const body = '- a\n#x\n  ~~~\n<!-- x';
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('- a\n#x\n  ~~~\n&lt;!-- x');
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(losers(out)).toEqual(['marked']);
  });
  it('escapes the opener of a CRLF body too', () => {
    const body = '- a\r\n#x\r\n  ~~~js\r\ncode';
    expect(neutraliseBodyEnd(body)).toBe(body.replace('~~~', '&#126;&#126;&#126;'));
  });
  it('leaves an in-item fence that keeps the anchor byte for byte', () => {
    for (const body of ['- a\nb\n  ~~~', '- a\n  b\n  ~~~js', '- a\n  ~~~\ncode']) {
      expect(losers(body)).toEqual([]);
      expect(neutraliseBodyEnd(body)).toBe(body);
    }
  });
  // A backtick run whose info string holds a backtick opens no fence, so nothing there is escaped.
  it('leaves a backtick run with a backtick in its info string alone', () => {
    const body = '- a\n#x\n  ```js`x';
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it('leaves a closed outer fence alone', () => {
    const body = '```\n- a\n```\n- b\n  text';
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
