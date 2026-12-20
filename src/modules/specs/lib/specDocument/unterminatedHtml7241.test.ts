/**
 * #7241: the anchor-loss shapes #7230's seats found that #6580's rows did not list (a fence opened under a `#x` line, followed by blank lines or
 * a bare fence run), direct pins of `outerFenceOpenAtEnd`, and its three answers. The next part's anchor must stay a live anchor in every reader
 * (cor:spc:030:02 (b)).
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd, outerFenceOpenAtEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: source => html.render(parser.parse(source)),
  markdownIt: source => md.render(source),
  marked: source => marked.parse(source, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const { document } = parseHTML(`<!doctype html><html><body>${render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`)}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string) => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);

describe('#7241 item 1: a fence opened under a #x line, then blank lines or prose', () => {
  // marked ends the item at `#x` and holds the fence open at the top level; CommonMark keeps the fence in the item, which the next
  // unindented line ends. The escaped opener leaves the same prose in every reader.
  it.each([
    ['- a\n#x\n  ```\n\nhello world'],
    ['- a\n#x\n  ~~~\n\nhello world'],
    ['- a\n#x\n  ```\nhello\n\nworld'],
    ['- a\n#x\n  ```\n\n'],
    ['- a\n#x\n  ```\n'],
    ['\n- a\n#x\n   ```\n'],
    ['- a\n#x\n\n  ```\n\nhello'],
  ])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7241 item 1: a fence opened under a #x line, then a bare run at column 0', () => {
  // CommonMark and markdown-it read the run as the opener of a fence the item's end left nothing to close; marked read it as the closer.
  it.each([
    ['- a\n#x\n  ```\n```'],
    ['- a\n#x\n  ~~~\n~~~'],
    ['- a\n#x\n  ```\nx\n```'],
    ['- a\n#x\n\n  ```\n```'],
  ])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7241 item 1: a bare run of the other character', () => {
  it.each([['- a\n#x\n  ```\n~~~'], ['- a\n#x\n  ~~~\n```']])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7241 item 1: what stays as authored', () => {
  // An earlier fence may still be open: the opener is then its code. The tail is taken only where no fence run sits above the opener.
  it.each([
    ['- ```\n#x\n  ~~~\n~~~'],
    ['- ```\n#x\n\n  ~~~\n~~~'],
    ['x\n- ```\n#x\n  ~~~\n~~~'],
    ['- ```\n#x\n  ~~~\nx\n~~~'],
  ])('does not touch %j, which every reader keeps', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it('leaves a fence whose content holds markup as it was', () => {
    for (const body of ['- a\n#x\n  ```\n\n<b>x</b>', '- a\n#x\n  ```\n\n- b', '- a\n#x\n  ```\n```\n# h']) {
      expect(neutraliseBodyEnd(body)).toBe(body);
    }
  });
  it('leaves a body with no such shape as it was', () => {
    for (const body of ['plain', '- a\n\n  ```\n\nx\n  ```', '```\n\nx\n```', 'x\n\n\n']) expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#7241 item 2: outerFenceOpenAtEnd', () => {
  it.each([
    ['an opener and prose', '```\nhello world', 'open'],
    ['a tilde opener', '~~~\nhello', 'open'],
    ['an opener, a blank line, prose', 'text\n\n```js\n\nhello', 'open'],
    ['a longer closer', '```\nx\n````', 'not-open'],
    ['the same length closer', '```\nx\n```', 'not-open'],
    ['a shorter closer', '````\nx\n```', 'open'],
    ['a mismatched closer', '```\nx\n~~~', 'open'],
    ['a tilde outer fence holding backtick runs', '~~~\n```\nx\n```', 'open'],
    ['a closer indented three spaces', '```\nx\n   ```', 'not-open'],
    ['a closer indented four spaces, which is code', '```\nx\n    ```', 'open'],
    ['a closer with trailing blanks', '```\nx\n```  ', 'not-open'],
    ['a closer with an info string, which is code', '```\nx\n```js', 'open'],
    ['no fence', 'hello\n\nworld', 'not-open'],
    ['a closed fence then prose', '```\nx\n```\ny', 'not-open'],
    ['CRLF line ends', '```\r\nx\r\n```\r\n', 'not-open'],
    ['CRLF, still open', '```\r\nx\r\n', 'open'],
  ] as const)('%s', (_name, text, expected) => {
    expect(outerFenceOpenAtEnd(text)).toBe(expected);
  });
  it.each([
    ['a backtick in the info string', '```a`b\nx'],
    ['an indented opener', '  ```\nx'],
    ['an opener after markup', '- a\n```\nx'],
    ['a line that is not plain prose before the opener', '# h\n```\nx'],
    ['a bare-CR body', '```\rx\r```'],
  ])('cannot tell: %s', (_name, text) => {
    expect(outerFenceOpenAtEnd(text)).toBe('cannot-tell');
  });
});

describe('#7241 item 3: cannot-tell is handled as not-open', () => {
  // The outputs main wrote when the answer was a boolean (false for both): the container walk judges the text either way.
  it.each([
    ['```a`b\nx\n  ```', '```a`b\nx\n  ```\n```'],
    ['- a\n  ```\nx', '- a\n  ```\nx'],
    ['# h\n```\nx', '# h\n```\nx\n```'],
    ['text\n\n```js\nx', 'text\n\n```js\nx\n```'],
    ['```a`b\nx', '```a`b\nx'],
    ['x\n\n```a`b\ny\n\n```\nz', 'x\n\n```a`b\ny\n\n```\nz\n```'],
    ['- a\n#x\n  ```\nhello', '- a\n#x\n  &#96;&#96;&#96;\nhello'],
  ])('writes %j as it did', (body, expected) => {
    expect(neutraliseBodyEnd(body)).toBe(expected);
    expect(neutraliseBodyEnd(expected)).toBe(expected);
  });
});
