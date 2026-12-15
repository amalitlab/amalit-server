/** #6202: list state must not swallow a later body-end fence and the next anchor. */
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

describe('#6202 one-space fence after list', () => {
  it.each(['- a\n ~~~', '- a\n ```', '- a\n\n ~~~', '- a\n\n ```', '-\ta\n ~~~'])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('counts tab-expanded list padding when deciding whether a fence is outside', () => {
    const body = '-\ta\n   ~~~';
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each(['- a\n  ~~~', '- a\n   ~~~', '- a\n  ```', '- a\n   ```', '-     a\n  ~~~'])('safe in-list fence stays byte-for-byte: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([
    '* a\n ~~~', '+ a\n ```', '1. a\n  ~~~', '12. a\n   ```',
    '  - a\n   ~~~', '-    a\n   ~~~', '-\ta\n   ```',
    '123456789. a\n ~~~', '- - -\n ~~~', '* * *\n ~~~',
    '- a\n  - b\n  - c\n ~~~',
  ])('keeps the anchor when the fence is outside the item column: %j', body => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('keeps the existing closer for a ten-digit non-list marker', () => {
    const body = '1234567890. a\n ~~~';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each([
    '* a\n  ~~~', '+ a\n  ```', '1. a\n   ~~~', '12. a\n    ```',
    '-    a\n     ~~~', '-     a\n  ~~~', '-   \n  ~~~', '- a\n\t~~~', '-\ta\n\t~~~',
  ])('preserves a safe fence in the item column: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([['- a\n~~~', '- a\n~~~\n~~~'], ['a\n ~~~', 'a\n ~~~\n~~~'], ['</textarea>\n- a\n ~~~', '</textarea>\n- a\n &#126;&#126;&#126;']])('already-neutralised control stays live: %j', (body, expected) => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
  });
  it('also closes the #6029 blank-line variant', () => {
    const body = '</textarea>\n- a\n\n ~~~';
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('leaves the held #6024 heading variant unchanged', () => {
    const body = '</textarea>\n- a\n# h\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([
    '- a\n  - b\n  ```\n  code',
    '- a\n  1. b\n  ```\n  code',
    '- a\n  - b\n\n  ```\n  code',
    '-   \n  ```\n  code',
  ])('keeps an enclosing or blank-first-line list fence unchanged: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('preserves closed fences across a list and a following fence pair', () => {
    const body = '- a\n  ```\n  code\n    ```\n\n ```\n x\n ```';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('preserves a dedented ordered item after a list-contained fence', () => {
    const body = '- a\n  ```\n10.  b\n    ```';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it.each(['```\nx\n```\n- a\n ~~~', '```\nx\n```\n\n- a\n ~~~'])('keeps the anchor after a closed unrelated earlier fence: %j', body => {
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #6426 (1), #6029's first control: a column-0 fence after a blank line ends the list, so it is the open body-end fence.
  it('#6426: closes a column-0 fence after a blank line following a list item (#6029 control)', () => {
    const body = '</textarea>\n- a\n\n~~~';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #6426 (2), #6029's second control: a fence in the item column after a blank line is inside the item and safe.
  it('#6426: leaves an in-item fence after a blank line byte for byte (#6029 control)', () => {
    const body = '</textarea>\n\n- a\n\n  ~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #6426 (3): the sibling-skip guard in lastFenceInContainer. Without it the second item is taken as enclosing
  // the fence, the body comes back unchanged, and all three readers lose the anchor.
  it('#6426: a sibling item cannot enclose a fence in a later item (sibling-skip guard)', () => {
    const body = ' - a\n -  b\n   ~~~';
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

