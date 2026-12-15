/** #6202 and #6204: list state must not swallow a later body-end fence and the next anchor. */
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

describe('#6204 hash line between list and fence', () => {
  it.each([
    ['</textarea>\n- a\n#not-heading\n  ~~~', ['marked']],
    ['- a\n#not-heading\n  ~~~', ['marked']],
    ['- a\n#not-heading\n  ```', ['marked']],
    ['- a\n#not-heading\n   ~~~', ['marked']],
    ['- a\n#x\n\n  ~~~', ['marked']],
    ['- a\n#not-heading\n\n  ~~~', ['marked']],
    ['- a\n# heading\n  ~~~', all],
    ['- a\n# heading\n   ~~~', all],
  ])('keeps the anchor after %j', (body, expected) => {
    expect(losers(body)).toEqual(expected);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  it('a lazy paragraph continuation with an in-list fence stays byte-for-byte', () => {
    const body = '- a\nb\n  ~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // A `#x` line is no heading: CommonMark keeps the list item open across it, so a column-0 closer would open a new fence there.
  it.each(['- a\n#x\n  ~~~\ncode', '- a\n#x\n  ```\ncode', '- a\n#x\ny\n  ~~~'])('adds no closer after a non-heading hash line: %j', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).not.toContain('commonmark');
  });
  it('closes a fence that follows a real heading and holds content', () => {
    const body = '- a\n# heading\n  ~~~\ncode';
    expect(losers(body)).toEqual(all);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // The earlier fence may still be open inside the item, so the walk keeps #6414's conservative answer and does not stop at the heading.
  it('adds no closer after a heading when an earlier fence sits in the list', () => {
    const body = '- a\n  ```\n  c\n# h\n    ~~~';
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(neutraliseBodyEnd(body))).not.toContain('commonmark');
  });
  // Anchor survival alone does not tell a closed fence from an escaped one, so these pin the exact output.
  it.each(['##', '## h', '### h', '#### h', '##### h', '###### h', '##\th'])('closes, never escapes, the fence after a %j heading', heading => {
    const body = `- a\n${heading}\n  ~~~`;
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // #6414's conservative rule leaves the walk out of this one; the hash-line escape must not step in for a real heading of any level.
  it.each(['#', '# h', '##', '## h'])('leaves the fence after a %j heading alone when an earlier fence sits in the list', heading => {
    const body = `- z\n  \`\`\`\n  c\n- a\n${heading}\n  ~~~`;
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // The last line is code inside a fence that is already open: rewriting it would show the entities in the code block.
  // These still lose the anchor, as before #6204; closing that outer fence is #6580's.
  it.each(['```\n- a\n#x\n  ~~~', '~~~~\n- a\n#x\n  ~~~', '```\n- a\n#x\n\n  ~~~'])('never rewrites a line inside an open fence: %j', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it('escapes from two spaces in', () => {
    const body = '- z\n  ```\n  c\n  ```\n- a\n#x\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe(body.replace('~~~', '&#126;&#126;&#126;'));
  });
  // From one space in the fence is top level in every reader, so it gets a closer (#6417: the closed fence above the item no longer keeps it as written).
  it('closes, not escapes, a one-space fence', () => {
    const body = '- z\n  ```\n  c\n  ```\n- a\n#x\n ~~~';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // Each holds one guard of the hash-line escape: a real heading, and a line above the hash line that is no list item.
  it.each(['- z\n  ```\n  c\n  ```\n- a\n##\n  ~~~', '- z\n  ```\n  c\n- a\n```\n#x\n  ~~~'])('leaves %j byte for byte', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  // What the reader shows, not only what the pass wrote: the content stays a code block and no fence line or entity shows as text.
  it.each(['- a\n## heading\n  ~~~\nlet x = 1', '- a\n###### h\n  ```\nlet x = 1', '100. a\n#x\n  ~~~\nlet x = 1', '1. a\n#x\n  ~~~\nlet x = 1'])(
    'still renders a fenced code block in every reader: %j', body => {
      for (const render of Object.values(readers)) {
        const { document } = parseHTML(`<!doctype html><html><body>${render(`${neutraliseBodyEnd(body)}\n\n<a id="srv-a"></a>`)}</body></html>`);
        expect([...document.querySelectorAll('pre code')].map(code => code.textContent?.trim())).toEqual(['let x = 1']);
        expect(document.body.textContent).not.toMatch(/~~~|```|&#/);
      }
    });
  // The fence is left of the item's content column, so it is a top-level fence and a closer is enough.
  it.each(['100. a\n#x\n  ~~~', '10. a\n#x\n   ~~~', '1. a\n#x\n  ~~~', '-    a\n#x\n   ~~~', '   - a\n#x\n   ~~~', '-\ta\n#x\n   ~~~'])(
    'closes, never escapes, a fence the item does not contain: %j', body => {
      expect(neutraliseBodyEnd(body)).toBe(`${body}\n~~~`);
      expect(losers(neutraliseBodyEnd(body))).toEqual([]);
    });
  it('escapes a fence an enclosing item contains, though the nearer item does not', () => {
    const body = '- z\n  - a\n#x\n  ~~~';
    expect(neutraliseBodyEnd(body)).toBe('- z\n  - a\n#x\n  &#126;&#126;&#126;');
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
  // A backtracking match over this line costs seconds; reading it once costs milliseconds.
  it('reads a long blank list line once', { timeout: 5_000 }, () => {
    const body = `- ${' '.repeat(200_000)}\n#x\n  y`;
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each(['- a\n# heading\n~~~', '# heading\n  ~~~'])('already-neutralised control stays live: %j', body => {
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(`${body}\n~~~`);
    expect(losers(out)).toEqual([]);
  });
  it.each([
    '```\n- a\n#not-heading\n  ```',
    '~~~\n- a\n#not-heading\n  ~~~',
    '- a\n  #not-heading\n  ~~~',
  ])('does not alter a safe or already-closed body: %j', body => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each(['- a\n#not-heading\n  ~~~', '- a\n#not-heading\n  ```'])('is idempotent: %j', body => {
    const once = neutraliseBodyEnd(body);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });

});
