/**
 * #7767 (cor:spc:030:02 (b)): a thematic break (`---`, `***`, `_ _ _`) ends a list item even with no blank line above it or
 * one space of indent, so an open fence indented under it is a top-level fence and the closing pass must close it.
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
  commonmark: (source) => html.render(parser.parse(source)),
  markdownIt: (source) => md.render(source),
  marked: (source) => marked.parse(source, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string): string[] => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);

describe('#7767 an open fence under a thematic break that ends a list item is closed', () => {
  it.each([
    ['--- directly under the item', '- a\n---\n\n  ```'],
    ['*** directly under the item', '- a\n***\n\n  ```'],
    ['_ _ _ directly under the item', '- a\n_ _ _\n\n  ```'],
    ['___ (unspaced) directly under the item', '- a\n___\n\n  ```'],
    ['--- indented one space', '- a\n\n ---\n\n  ```'],
    ['*** indented one space', '- a\n\n ***\n\n  ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(once.startsWith(body)).toBe(true);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});

describe('#7767 controls that already hold', () => {
  it('a blank line above --- keeps the anchor', () => {
    expect(losers(neutraliseBodyEnd('- a\n\n---\n\n  ```'))).toEqual([]);
  });
  it('--- under a paragraph outside a list is a heading underline: the fence below is a top-level one and gets the same closer', () => {
    const body = 'T\n---\n\n  ```';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n\`\`\``);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

describe('#7767 a break that is code of an earlier fence is not read as a break', () => {
  it.each([
    ['a spaced break, a fence, a break one space in, an open fence', '- - -\n~~~\n ---\n  ```'],
    ['a column-0 break in the fence', '- - -\n~~~\n---\n  ```'],
    ['stars', '- - -\n~~~\n ***\n  ```'],
  ])('%s', (_name, body) => {
    const once = neutraliseBodyEnd(body);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});

describe('#7767 a break that stays inside the item leaves its fence alone', () => {
  it.each([
    ['--- indented to the item\'s content is its setext underline', '- a\n  ---\n\n  ```'],
    ['*** indented to the item\'s content is a break inside the item', '- a\n  ***\n\n  ```'],
    ['a nested item holds a --- of its own', '- a\n  - b\n    ---\n\n    ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#7767 a --- indented four spaces is not a break', () => {
  // `SOLID_BREAK_LINE` allows 0 to 3 spaces of indent, so a four-space `---` is never a break that ends the item above it.
  it('under a list item it is content of the item: the fence stays inside it and the body is left as it is', () => {
    const body = '- a\n\n    ---\n\n  ```';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it('outside a list it is indented code: the fence below is a top-level one and gets the usual closer', () => {
    const body = 'a\n\n    ---\n\n  ```';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n\`\`\``);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

describe('#7767 an open fence under a break after nested items and a lazy line', () => {
  it.each([
    ['nested items above', '- a\n  - b\n---\n\n  ```'],
    ['a lazy line between the item and the break', '- a\nb\n---\n\n  ```'],
    ['an ordered item', '1. a\n---\n\n   ```'],
    ['a tilde fence', '- a\n***\n\n  ~~~'],
    ['a hash line between the break and the fence', '- a\n***\n#x\n  ~~~'],
    ['CRLF line ends', '- a\r\n---\r\n\r\n  ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});
