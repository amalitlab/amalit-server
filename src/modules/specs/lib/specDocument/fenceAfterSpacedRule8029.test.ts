/**
 * #8029 (cor:spc:030:02 (b)): the two variants of #7716 that #7768 left as written. A fence indented under a spaced thematic break
 * (`- - -`, `* * *`) is a top-level fence, and the closing pass must close it, also when (1) a CLOSED fence of an item stands above the break
 * and (2) a line above the break starts with `<` but no HTML block can be open at the break. The refusals stay: no closer inside code, and a
 * body that is fine comes out byte for byte.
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
const F = '```';

describe('#8029 (1) a closed item fence above the break', () => {
  it.each([
    ['a two-space fence', `- a\n  ${F}\n  x\n  ${F}\n\n- - -\n\n  ${F}`],
    ['a three-space fence', `- a\n  ${F}\n  x\n  ${F}\n\n- - -\n\n   ${F}`],
    ['stars', `- a\n  ${F}\n  x\n  ${F}\n\n* * *\n\n  ${F}`],
    ['tildes', `- a\n  ~~~\n  x\n  ~~~\n\n- - -\n\n  ~~~`],
    ['no blank line around the break', `- a\n  ${F}\n  x\n  ${F}\n- - -\n  ${F}`],
    ['the item fence after a blank line', `- a\n\n  ${F}\n  x\n  ${F}\n\n- - -\n\n  ${F}`],
    ['CRLF line ends', `- a\r\n  ${F}\r\n  x\r\n  ${F}\r\n\r\n- - -\r\n\r\n  ${F}`],
    ['two closed item fences', `- a\n  ${F}\n  x\n  ${F}\n\n  ~~~\n  y\n  ~~~\n\n- - -\n\n  ${F}`],
  ])('%s: a closer is added in every reader', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(once.startsWith(body)).toBe(true);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});

describe('#8029 (2) a `<` line above the break that no HTML block holds open there', () => {
  it.each([
    ['a closed comment', `<!-- c -->\n\n- - -\n\n  ${F}`],
    ['a comment, then text', `<!-- n -->\n\nT.\n\n- - -\n\n  ${F}`],
    ['an anchor with its end tag', `<a id="x"></a>\n\n- - -\n\n  ${F}`],
    ['an inline tag in a paragraph', `T.\n<b>x</b>\n\n- - -\n\n  ${F}`],
    ['a closed block of type 6', `<div>x</div>\n\n- - -\n\n  ${F}`],
    ['stars', `<!-- c -->\n\n* * *\n\n  ${F}`],
    // #9683: the walk models a spaced thematic break, so the `<` line in the closed fence above it is read as code: the closer is written (main left all three readers losing).
    ['a `<` line inside a fence directly above the break', `- a\n\n${F}\n<div>\n${F}\n- - -\n\n  ${F}`],
  ])('%s: a closer is added in every reader', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(once.startsWith(body)).toBe(true);
    expect(losers(once)).toEqual([]);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});

describe('#8029 the walk keeps the old answer where it cannot tell (each equal to what main answered)', () => {
  it.each([
    ['a quote around the item', `> - a\n>   ${F}\n>   x\n>   ${F}\n\n- - -\n\n  ${F}`],
    ['a `<` line in the break\'s own run', `T\n<a>\n- - -\n\n  ${F}`],
  ])('%s', (_name, body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // The walk cannot tell for these five, but the line-by-line models of #9975 can (an item's fence is its own; the fence under the break is a top-level
  // one in marked and in CommonMark): the run of the last fence is appended, and every reader keeps the anchor.
  it.each([
    ['a closer at another column than its opener', `- a\n  ${F}\n  x\n   ${F}\n\n- - -\n\n  ${F}`],
    ['a closer shorter than its opener', `- a\n  ${F}\`\n  x\n  ${F}\n\n- - -\n\n  ${F}`],
    ['a closer of the other character', `- a\n  ${F}\n  x\n  ~~~\n\n- - -\n\n  ${F}`],
    ['an opener that shares its line with the list marker', `- ${F}\n  x\n  ${F}\n\n- - -\n\n  ${F}`],
    ['a `<` line inside a fence directly above the break', `- a\n\n${F}\n<div>\n${F}\n- - -\n\n  ${F}`],
  ])('%s: closed by the models (#9975)', (_name, body) => {
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n${F}`);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });

  it('a backtick run with a backtick in its info string is no fence, so the break and the fence under it are top level', () => {
    const body = `- a\n  ${F} a\`b\n  x\n\n- - -\n\n  ${F}`;
    expect(losers(body)).not.toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n${F}`);
  });

  it('a lone type 7 tag ended by a blank line holds no block at the break', () => {
    const body = `<a>\n\n- - -\n\n  ${F}`;
    expect(losers(body)).not.toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n${F}`);
  });
});

describe('#8029 what must stay as it is', () => {
  it.each([
    ['the item fence is open: the break and the fence below are its code', `- a\n  ${F}\n  x\n\n  - - -\n\n  ${F}`],
    ['the item ends before its fence closes: the later run is a fence of its own', `- a\n  ${F}\nb\n  ${F}\n\n- - -\n\n  ${F}`],
    ['no break at all', `<!-- c -->\n\nT.\n\n  ${F}\n  x\n  ${F}`],
  ])('%s: the body comes out as written when it keeps its anchor', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  it('an open item fence that holds the break ends with its item: the body is as written', () => {
    const body = `- a\n  ${F}\n  x\n\n  - - -\n\n  y`;
    const out = neutraliseBodyEnd(body);
    expect(losers(body)).toEqual([]);
    expect(out).toBe(body);
  });

  it('a one-space fence after a closed item fence is closed, as #7768 left it', () => {
    const body = `- a\n  ${F}\n  x\n  ${F}\n\n- - -\n\n ${F}`;
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n${F}`); // main's answer too
  });

  it('a break that is a line of an open HTML block is no break: the answer is the one it was', () => {
    const body = `<div>\n- - -\n\n  ${F}`;
    expect(neutraliseBodyEnd(body)).toBe(`${body}\n${F}`); // main's answer too
  });
});
