/**
 * #7033 (cor:spc:030:02 (b)): the textarea variants behind a bare `<!` that #6473's closer did not reach. V1: the start's attributes; V2: what
 * stands before the `<!`; V3: more than one blank line after it. Minor: the closer follows the body's line ending, and the end-tag guard matches
 * whole tag names. Each body loses the anchor in 3 of 3 readers on main; the output is the body plus the closer line and nothing else.
 */
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { losers, READERS, RENDERERS } from '../../test/specDocumentDifferential.js';
import { renderSpecDocument, type DocPart } from './render.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const part = (loc: string, body: string, name: string): DocPart => ({
  loc, body, name, isPlaceholder: false, superseded: false, supersededBy: [], approval: { state: 'NOT_APPROVED' },
});
const twoParts = (body: string) => renderSpecDocument({
  memory: 'synthetic:specs', renderedAt: new Date('2026-11-06T00:00:00Z'), links: new Map(),
  feature: part('fx:110', 'Feature body.', 'Feature: F'),
  parts: [part('fx:110:a', body, 'Rule: First'), part('fx:110:b', 'second body', 'Rule: Second')],
});
/** The readers in which the second part keeps its anchor and its `h2` in the assembled document, outside any `textarea`. */
const keeps = (markdown: string) => READERS.filter((r) => {
  const { document } = parseHTML(`<!doctype html><html><body>${RENDERERS[r](markdown)}</body></html>`);
  const anchor = document.getElementById('fx-110-b');
  const h2 = [...document.querySelectorAll('h2')].find((h) => h.textContent?.includes('Rule: Second'));
  return anchor !== null && anchor.closest('textarea') === null && h2 !== undefined && h2.closest('textarea') === null;
});

const TAIL = '\n<div>text</div>\n\n- item';
const closed = (body: string, eol: string) => `${body}${body.endsWith('\n') ? '' : eol}</textarea>`;

describe('#7033 V1: the start is one complete open tag', () => {
  it.each([
    "<textarea\nfoo='a b'>",
    '<textarea\nfoo=bar>',
    '<textarea\nfoo="a.b:c/d">',
    '<textarea\nfoo="a>b">',
    '<textarea\nfoo="a<b">',
    '<textarea\nfoo/>',
  ])('closes behind %j', (start) => {
    const body = `<!\n\n${start}${TAIL}`;
    expect(losers(body)).toEqual(READERS);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(closed(body, '\n'));
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it.each([
    '<!\n\n<textarea\nfoo\n\n- item',
    '<!\n\n<textarea\nfoo="a\n\n- item',
  ])('a start that never completes gets no closer (the first pass escapes it and every reader keeps the anchor): %j', (body) => {
    const out = neutraliseBodyEnd(body);
    expect(out.endsWith('</textarea>')).toBe(false);
    expect(losers(out)).toEqual([]);
  });
});

describe('#7033 V2: complete blocks before the bare <!', () => {
  const HEAD = `<!\n\n<textarea\nfoo>${TAIL}`;
  it.each([
    ['a heading', '# Title'],
    ['a thematic break', '---'],
    ['a quote', '> quoted'],
    ['a list', '- one\n- two'],
    ['a numbered list', '1. one\n2. two'],
    ['a closed div', '<div>text</div>'],
    ['a closed fence', '```\ncode\n```'],
    ['a comment', '<!-- note -->'],
    ['a link definition', '[a]: /url'],
    ['a table', '| a | b |\n|---|---|\n| 1 | 2 |'],
    ['an indented code block', '    code'],
    ['a paragraph with a backtick', 'a `b` c'],
    ['a paragraph with a tag', 'a <b>c</b> d'],
  ])('closes behind %s', (_name, before) => {
    const body = `${before}\n\n${HEAD}`;
    expect(losers(body)).toEqual(READERS);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(closed(body, '\n'));
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it('an open fence before the <!: no textarea closer, every reader keeps the anchor (the readers read the rest as code)', () => {
    const body = `\`\`\`\ncode\n\n${HEAD}`;
    const out = neutraliseBodyEnd(body);
    expect(out.endsWith('</textarea>')).toBe(false);
    expect(losers(out)).toEqual([]);
  });

  it('an open comment before the <!: the first pass escapes the comment, so the textarea is closed and every reader keeps the anchor', () => {
    const body = `<!-- note\n\n${HEAD}`;
    const out = neutraliseBodyEnd(body);
    expect(losers(body)).toEqual(READERS);
    expect(out).toBe(`&lt;!-- note\n\n${HEAD}\n</textarea>`);
    expect(losers(out)).toEqual([]);
  });

  it('a quote line directly above the <!: not built (listed in #7033), no closer', () => {
    const body = `> quote\n${HEAD}`;
    expect(neutraliseBodyEnd(body).endsWith('</textarea>')).toBe(false);
  });

  it.each(['> <!\n\n<textarea\nfoo>' + TAIL, '- <!\n\n<textarea\nfoo>' + TAIL])('a quote or list item that carries the <!: no closer (the first pass escapes it and every reader keeps the anchor), %j', (body) => {
    const out = neutraliseBodyEnd(body);
    expect(out.endsWith('</textarea>')).toBe(false);
    expect(losers(out)).toEqual([]);
  });
});

describe('#7033 V3: more than one blank line after the <!', () => {
  it.each([
    ['two blank lines', '<!\n\n\n<textarea\nfoo>'],
    ['three blank lines', '<!\n\n\n\n<textarea\nfoo>'],
    ['a blank line, then a line of spaces', '<!\n\n \n<textarea\nfoo>'],
    ['a line of spaces, then a blank line', '<!\n \n\n<textarea\nfoo>'],
    ['CRLF blank lines', '<!\r\n\r\n\r\n<textarea\r\nfoo>'],
  ])('%s: the anchor is lost and the textarea is closed', (_name, head) => {
    const crlf = head.includes('\r');
    const body = crlf ? `${head}\r\n<div>text</div>\r\n\r\n- item` : `${head}${TAIL}`;
    expect(losers(body)).toEqual(READERS);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(closed(body, crlf ? '\r\n' : '\n'));
    expect(losers(out)).toEqual([]);
  });
  it('a bare CR as the blank line is a line break to the readers and not to the walk (#5336): no closer', () => {
    const out = neutraliseBodyEnd(`<!\r\r<textarea\nfoo>${TAIL}`);
    expect(out.endsWith('</textarea>')).toBe(false);
  });
});

describe('#7033 where the <!  is tried: the body start, and a bound of eight line-head <!', () => {
  const HEAD = `<!\n\n<textarea\nfoo>${TAIL}`;
  it('a body that starts with a blank line then the <!', () => {
    const body = `\n${HEAD}`;
    expect(neutraliseBodyEnd(body)).toBe(closed(body, '\n'));
  });
  it('a body whose first line is the <!', () => {
    expect(neutraliseBodyEnd(HEAD)).toBe(closed(HEAD, '\n'));
  });
  // Each filler is a closed bogus comment at a line head (no textarea behind it); the walk tries eight and then gives up, as closeFenceAtEnd does.
  const filler = (n: number) => 'x\n\n<!\nplain>\n\n'.repeat(n);
  it('the eighth line-head <! is still tried', () => {
    const body = `${filler(7)}${HEAD}`;
    expect(neutraliseBodyEnd(body).endsWith('</textarea>')).toBe(true);
  });
  it('the ninth is not: no closer (a stated limit, nothing is escaped or moved)', () => {
    const body = `${filler(8)}${HEAD}`;
    expect(neutraliseBodyEnd(body).endsWith('</textarea>')).toBe(false);
  });
});

describe('#7033 adversarial input stays fast', () => {
  it.each([
    ['many attributes, no >', `<!\n\n<textarea\n${'a=b '.repeat(20000)}`],
    ['a long run of blanks in the tag', `<!\n\n<textarea${' '.repeat(40000)}x`],
    ['many equal signs', `<!\n\n<textarea a${' = '.repeat(15000)}`],
    ['an unterminated quote', `<!\n\n<textarea a='${'b '.repeat(20000)}`],
    ['many line-head <!', 'x\n\n<!\n'.repeat(8000)],
  ])('%s', (_name, body) => {
    const t = Date.now();
    neutraliseBodyEnd(body);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('#7033 minor items', () => {
  it('a CRLF body ends in a CRLF closer; an LF body is unchanged', () => {
    const crlf = '<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>\r\n\r\n- item';
    expect(neutraliseBodyEnd(crlf)).toBe(`${crlf}\r\n</textarea>`);
    const lf = '<!\n\n<textarea\nfoo>\n<div>text</div>\n\n- item';
    expect(neutraliseBodyEnd(lf)).toBe(`${lf}\n</textarea>`);
  });
  it('a body already ending in a newline gets the closer on the next line', () => {
    const body = '<!\n\n<textarea\nfoo>\n<div>text</div>\n\n- item\n';
    expect(neutraliseBodyEnd(body)).toBe(`${body}</textarea>`);
  });
  it('a mixed body (some line feeds without a CR) takes an LF closer', () => {
    const body = '<!\r\n\r\n<textarea\r\nfoo>\n<div>text</div>\r\n\r\n- item';
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n</textarea>`);
  });
  it.each([
    ['a capitalised TEXTAREA', '<!\n\n<TEXTAREA\nfoo>\n<div>text</div>\n\n- item'],
    ['one to three leading spaces', '<!\n\n   <textarea\nfoo>\n<div>text</div>\n\n- item'],
    ['an attribute with a value', '<!\n\n<textarea\nfoo="bar">\n<div>text</div>\n\n- item'],
  ])('%s is closed', (_n, body) => {
    expect(neutraliseBodyEnd(body)).toBe(closed(body, '\n'));
  });
  it.each(['</scripting>', '</prefix>', '</styles>', '</textareas>'])('a longer end-tag name %s no longer blocks the closer', (tag) => {
    const body = `<!\n\n<textarea\nfoo>\n<div>text</div>\n${tag}\n\n- item`;
    expect(neutraliseBodyEnd(body)).toBe(closed(body, '\n'));
  });
  it.each(['</pre>', '</script>', '</style>', '</textarea>', '</pre >', '</PRE>', '</pre/>'])('a real %s still blocks it', (tag) => {
    const body = `<!\n\n<textarea\nfoo>\n<div>text</div>\n${tag}\n\n- item`;
    expect(neutraliseBodyEnd(body)).not.toBe(closed(body, '\n'));
  });
});
