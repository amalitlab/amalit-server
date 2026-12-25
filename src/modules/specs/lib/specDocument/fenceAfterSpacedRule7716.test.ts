/**
 * #7716 (cor:spc:030:02 (b)): a spaced thematic break (`- - -`, `* * *`) is no list item, so an open fence indented under it is a top-level
 * fence, and the closing pass must close it as it does under `---`.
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

describe('#7716 an open fence under a spaced thematic break is closed', () => {
  it.each([
    ['dashes', 'T.\n\n- - -\n\n  ```'],
    ['stars', 'T.\n\n* * *\n\n  ```'],
    ['a tilde fence', 'T.\n\n- - -\n\n  ~~~'],
    ['a three-space fence', 'T.\n\n* * *\n\n   ```'],
    ['five dashes', 'T.\n\n- - - - -\n\n  ```'],
    ['110 dashes', `T.\n\n${'- '.repeat(110).trimEnd()}\n\n  \`\`\``],
    ['uneven blanks, a tab and trailing blanks', 'T.\n\n-  -\t-  \n\n  ```'],
    ['no blank line around it', 'T.\n- - -\n  ```'],
    ['CRLF line ends', 'T.\r\n\r\n- - -\r\n\r\n  ```'],
    ['a list that the break ends', '- a\n\n- b\n\n* * *\n\n  ```'],
    ['a closed fence between the break and the open one', '- - -\n```\ncode\n```\n\n  ```'],
    ['a break indented one space, which ends the item above', '- a\n\n - - -\n\n  ```'],
    ['a one-space fence', 'T.\n\n- - -\n\n ```'],
    ['a break indented two spaces', 'T.\n\n  - - -\n\n  ```'],
    ['a break indented three spaces', 'T.\n\n   * * *\n\n   ```'],
    ['a column-0 fence closed between an item and the break', '- a\n\n```\nx\n```\n\n- - -\n\n  ```'],
    ['a closed item fence above a one-space fence', '- a\n  ```\n  x\n  ```\n\n- - -\n\n ```'],
    ['a closed item fence after a blank line, above a one-space fence', '- a\n\n  ```\n  x\n  ```\n\n- - -\n\n ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(once.startsWith(body)).toBe(true);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });

  it('adds the line it adds under `---`', () => {
    const closer = (rule: string): string => neutraliseBodyEnd(`T.\n\n${rule}\n\n  \`\`\``).slice(`T.\n\n${rule}\n\n  \`\`\``.length);
    expect(closer('---')).toBe('\n```');
    expect(closer('- - -')).toBe('\n```');
    expect(closer('* * *')).toBe('\n```');
  });
});

describe('#7716 a real list item still holds its fence', () => {
  it.each([
    ['two dashes are a nested list', 'T.\n\n- -\n\n  ```'],
    ['a break of other characters than the marker is the item\'s content', 'T.\n\n- * * *\n\n  ```'],
    ['plus signs are nested lists, never a break', 'T.\n\n+ + +\n\n  ```'],
    ['text after the dashes', 'T.\n\n- - - a\n\n  ```'],
    ['a break inside the item', '- a\n\n  - - -\n\n  ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#7716 a body whose anchor is kept today comes out as it does today', () => {
  it.each([
    ['an item above holds a fence that ends with it', '- a\n  ```\n1. b\n  ```\n- --\n\n  ````\n\nx'],
    ['the break is a line of an HTML block', '* * * \r\n</x>\r\n- --\r\n~~~\r\n  ~~~js\r\n\r\ncode'],
  ])('%s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  it('a break that is code of an open fence: the closer is still the open fence\'s own', () => {
    const body = '1. b\n  text\n~~~\n* * * \n  text\n\n  ````\ncode';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(`${body}\n~~~`)).toEqual([]);
  });

  it('a `#x` line under the break: the opener is still escaped (#6204)', () => {
    expect(neutraliseBodyEnd('- - -\n#x\n   ```')).toBe('- - -\n#x\n   &#96;&#96;&#96;');
    expect(neutraliseBodyEnd('* * *\n#x\n   ```')).toBe('* * *\n#x\n   &#96;&#96;&#96;');
  });
});
