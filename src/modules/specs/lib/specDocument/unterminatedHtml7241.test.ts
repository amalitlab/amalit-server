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
    ['- a\r\n#x\r\n  ```\r\n\r\nhello'],
    // A fence closed above is no reason to leave it (a tilde block: a backtick run above is #5323's, see the limits below).
    ['~~~\nx\n~~~\n\n- a\n#x\n  ```\n\nhello'],
    ['~~~\nx\n~~~\n\n- a\n#x\n  ```\n'],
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
    ['- a\r\n#x\r\n  ```\r\n```'],
    ['~~~\nx\n~~~\n\n- a\n#x\n  ```\n```'],
  ])('keeps the anchor after %j', body => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt']);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7241 item 1: a bare run after a closed block above', () => {
  // #6580 listed this as a limit (closed only, the anchor lost in two readers): the bare run is now taken.
  it('escapes the opener and closes the run', () => {
    const body = '```\nx\n```\n- a\n#x\n  ~~~js\n```';
    expect(losers(body).length).toBeGreaterThan(0);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('```\nx\n```\n- a\n#x\n  &#126;&#126;&#126;js\n```\n```');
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

describe('#7241 item 1: where the body is not rewritten', () => {
  // Found by the LOCAL and QA seats at the first head: every reader keeps these, or the closing pass already fixes them, so the wider tail
  // must not escape the opener (it would turn a code block into literal text). A run of another length than the opener's is not taken; nor
  // is an opener below a line that may start an HTML block.
  it.each([
    ['- a\n#x\n  ````\n```\n````'],
    ['- a\n#x\n  ~~~~\n~~~\n~~~~'],
    ['<div>\n- a\n#x\n   ```\n\nhello world'],
  ])('does not touch %j, which every reader keeps', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each([
    ['- a\n#x\n  ````\n```'],
    ['- a\n#x\n  ```\n````\n```'],
  ])('only closes %j, as before', body => {
    const out = neutraliseBodyEnd(body);
    expect(out.startsWith(`${body}\n`)).toBe(true);
    expect(out).not.toMatch(/&#(?:96|126);/);
    expect(losers(out)).toEqual([]);
  });
  // The blank-line half of the guard: an item's fence above may still be open, so the opener is its code and is not escaped. #9975: the models read the `#x` line
  // as ending the item in marked, so the run after it is a top-level fence in marked and in CommonMark, and a closer is appended (nothing escaped).
  it.each([['- ```\n#x\n  ~~~\n\nprose', '- ```\n#x\n  ~~~\n\nprose\n~~~'], ['- ```\n#x\n  ~~~\n', '- ```\n#x\n  ~~~\n~~~']])('does not escape %j: the run is closed', (body, out) => {
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(losers(out)).toEqual([]);
  });
});

describe('#7241 item 1: what stays as authored', () => {
  // An item's fence that may be open above a prose-only tail: main escapes the opener (#6580) and so does this head, as before the wider tail.
  it('leaves the prose-only tail as #6580 wrote it', () => {
    const body = '- ```\n#x\n  ~~~\nx';
    expect(neutraliseBodyEnd(body)).toBe('- ```\n#x\n  &#126;&#126;&#126;\nx');
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // An earlier fence may still be open: the opener is then its code. The tail is taken only where no fence run sits above the opener.
  it.each([
    ['- ```\n#x\n  ~~~\n~~~'],
    ['- ```\n#x\n\n  ~~~\n~~~'],
    ['x\n- ```\n#x\n  ~~~\n~~~'],
    ['- ```\n#x\n  ~~~\nx\n~~~'],
    // A quote's fence, whose closer the walk does not read.
    ['> ```\n> c\n> ```\n\n- ```\n#x\n  ~~~\n~~~'],
  ])('does not touch %j, which every reader keeps', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // The limits of the fix, pinned so a change to them is a decision: a bare run indented one space is no bare run here, and an earlier run of the
  // same character above the opener may close it (#5323's guard, which the prose-only tail met before #7241), so a closed backtick block above
  // leaves the shape as it was.
  it.each([
    ['- a\n#x\n  ```\n ```', ['commonmark', 'markdownIt']],
    ['```\ncode\n```\n\n- a\n#x\n  ```\n\nhello', ['marked']],
    ['```\ncode\n```\n\n- a\n#x\n  ```\n```', ['commonmark', 'markdownIt']],
  ])('leaves %j as it was, the anchor lost in %j', (body, lost) => {
    expect(losers(body)).toEqual(lost);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it('leaves a fence whose content holds markup as it was', () => {
    for (const body of ['- a\n#x\n  ```\n\n<b>x</b>', '- a\n#x\n  ```\n\n- b', '- a\n#x\n  ```\n```\n# h']) {
      expect(neutraliseBodyEnd(body)).toBe(body);
    }
  });
  it('leaves a body with no such shape as it was', () => {
    for (const body of ['plain', '```\n\nx\n```', 'x\n\n\n']) expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // #9514: this body is no #6204 shape and gets no escape, but its last run opens a top-level fence (the item and its fence ended at `x`) that
  // swallowed the anchor in all three readers; it is now closed by the same run.
  it('closes the top-level fence after an item\'s fence (#9514)', () => {
    expect(neutraliseBodyEnd('- a\n\n  ```\n\nx\n  ```')).toBe('- a\n\n  ```\n\nx\n  ```\n```');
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
    ['a line that is not plain prose before the opener', '> q\n```\nx'],
    ['a bare-CR body', '```\rx\r```'],
  ])('cannot tell: %s', (_name, text) => {
    expect(outerFenceOpenAtEnd(text)).toBe('cannot-tell');
  });
});

describe('#7241 item 3: cannot-tell is handled as not-open', () => {
  // The outputs main wrote when the answer was a boolean (false for both): the container walk judges the text either way. The answer each
  // body gets is pinned with it, so a row cannot drift into the wrong kind.
  it.each([
    ['```a`b\nx\n  ```', 'cannot-tell', '```a`b\nx\n  ```\n```'],
    ['- a\n  ```\nx', 'cannot-tell', '- a\n  ```\nx'],
    // #9527: a heading or a rule above the opener is a line of its own, no container: the answer is 'open' (it was 'cannot-tell'), the output the same.
    ['# h\n```\nx', 'open', '# h\n```\nx\n```'],
    ['> q\n```\nx', 'cannot-tell', '> q\n```\nx\n```'],
    ['```a`b\nx', 'cannot-tell', '```a`b\nx'],
    ['x\n\n```a`b\ny\n\n```\nz', 'cannot-tell', 'x\n\n```a`b\ny\n\n```\nz\n```'],
    ['- a\n#x\n  ```\nhello', 'cannot-tell', '- a\n#x\n  &#96;&#96;&#96;\nhello'],
    ['text\n\n```js\nx', 'open', 'text\n\n```js\nx\n```'],
  ])('writes %j (%s) as it did', (body, answer, expected) => {
    expect(outerFenceOpenAtEnd(body)).toBe(answer);
    expect(neutraliseBodyEnd(body)).toBe(expected);
    expect(neutraliseBodyEnd(expected)).toBe(expected);
  });
});
