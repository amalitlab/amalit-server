/**
 * #9891 (cor:spc:030:02 (b), Victor's FIT on the issue): a quote or heading that ENDS a list item (left of its content column, or at column 0) and then a line of four columns or more
 * that looks like a fence. With no item open at that line it is indented code (or a lazy quote line), not a fence above the run, so the top-level fence below it is the one left open:
 * `closeFenceAfterEndedItem` counted the deep line as "the one fence above", found no item holding it and left the body as it was, and all three readers lost the next anchor.
 * Limit 1: the four columns count only where no item is open at the line (a new marker line, or an outer item). Limit 2: nothing is added while an HTML block is open.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { deepLineAfterEndedItem, neutraliseBodyEnd } from './unterminatedHtml.js';
import { neutraliseBodyEnd as referencePass } from '../../test/bodyEndReference.js';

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
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null && (document.body.textContent ?? '').includes('Heading Z');
}
const pass = (body: string): string => neutraliseBodyEnd(body, () => {});
const F = '~~~';
const G = '````';

/** Each row: the body and the plain closer the pass must write (the last fence's run, alone on a line). */
const lost: Array<[string, string, string]> = [
  ['probe 1: a heading left of the column, a five-column fence line', `-   a\n   # q\n    ${F}\n     \n   ${F}`, F],
  ['probe 2: a heading at column 0 over an ordered item', `10. a\n# q\n     ${F}\n\n ${G}`, G],
  ['a heading at column 0 over a plain item', `- a\n# q\n    ${F}\n  ${F}`, F],
  ['a quote in place of the heading', `-   a\n   > q\n    ${F}\n     \n   ${F}`, F],
  ['a text line between the heading and the deep line', `- a\n# q\ntext\n    ${F}\n  ${F}`, F],
  ['an indented line between', `- a\n# q\n    x\n    ${F}\n  ${F}`, F],
  ['a blank line between', `- a\n# q\n\n    ${F}\n  ${F}`, F],
  ['a quote with no paragraph: `>`', `- a\n>\n    ${F}\n  ${F}`, F],
  ['a quote holding a heading: `> # q`', `- a\n> # q\n    ${F}\n  ${F}`, F],
  ['an HTML block that a blank line ended (`<div>` then a blank line)', `- a\n<div>\n\n    ${F}\n  ${F}`, F],
  ['a one-line comment (`<!-- c -->`)', `- a\n<!-- c -->\n    ${F}\n  ${F}`, F],
];

describe('#9891 a deep fence line under an ended item is no fence: the pass writes the plain closer', () => {
  it.each(lost)('%s', (_n, body, closer) => {
    for (const [name, render] of Object.entries(readers)) expect(keepsAnchor(body, render), `${name} loses the anchor as written`).toBe(false);
    const out = pass(body);
    expect(out).toBe(`${body}\n${closer}`);
    for (const [name, render] of Object.entries(readers)) expect(keepsAnchor(out, render), `${name} keeps it after the pass`).toBe(true);
    expect(referencePass(body, () => {}), 'the copy').toBe(out);
    expect(pass(out), 'a second run').toBe(out);
  });
});

/** Limits: bodies the readers keep as written, or where a closer would do harm: the pass leaves them byte for byte. */
const asWritten: Array<[string, string]> = [
  ['limit 1: a new item between the ending line and the deep line', `- a\n# q\n- b\n    ${F}\n  ${F}`],
  ['limit 1: an outer item still open (the heading ends only the inner one)', `- a\n  - b\n  # q\n     ${F}\n  ${F}`],
  ['limit 2: an HTML block still open (`<div>` with no blank line)', `- a\n<div>\n    ${F}\n  ${F}`],
];
/** The helper's own answer for the deep line of each body: a limit that is taken away turns its row red (the pass alone would not show it, its later checks refuse the closer too). */
describe('#9891 the two limits, asked of the helper itself', () => {
  const deepAt = (body: string): [string[], number] => { const lines = body.split('\n'); return [lines, lines.findIndex((l) => /^ {4,}~~~/.test(l))]; };
  it.each(asWritten)('%s: the deep line is still a fence', (_n, body) => {
    const [lines, k] = deepAt(body);
    expect(k).toBeGreaterThan(0);
    expect(deepLineAfterEndedItem(lines, k)).toBe(false);
  });
  it.each(lost.filter(([n]) => !/quote with no paragraph|quote holding/.test(n)).map(([n, b]) => [n, b] as [string, string]))('%s: the deep line is no fence', (_n, body) => {
    const [lines, k] = deepAt(body);
    expect(k).toBeGreaterThan(0);
    expect(deepLineAfterEndedItem(lines, k)).toBe(true);
  });
});

describe('#9891 the two limits', () => {
  it.each(asWritten)('%s: unchanged, the readers keep the anchor', (_n, body) => {
    for (const [name, render] of Object.entries(readers)) expect(keepsAnchor(body, render), `${name}`).toBe(true);
    expect(pass(body)).toBe(body);
    expect(referencePass(body, () => {})).toBe(body);
  });
});

/** Unchanged from main: the output is the one main writes (pinned as first run), each reader asserted separately, and a second run changes nothing. */
describe('#9891 what the fix leaves alone', () => {
  it.each([
    ['limit 1 with the last fence at column 0 (closed today)', `- a\n# q\n- b\n    ${F}\n${F}`, `- a\n# q\n- b\n    ${F}\n${F}\n${F}`],
    ['limit 1, outer item, last fence at column 0 (closed today)', `- a\n  - b\n  # q\n     ${F}\n${F}`, `- a\n  - b\n  # q\n     ${F}\n${F}\n${F}`],
    ['a thematic break ends the item (closed today)', `- a\n***\n    ${F}\n${F}`, `- a\n***\n    ${F}\n${F}\n${F}`],
    ['a quote one short of the column (#9865)', '- a\n > q\n  ~~~\n# h\n  ```', `- a\n > q\n  ~~~\n# h\n  \`\`\`\n${F}`],
    ['a quote at the column (#9865)', '- a\n  > q\n  ~~~\n# h\n  ```', '- a\n  > q\n  ~~~\n# h\n  ```\n```'],
  ])('%s', (_n, body, expected) => {
    const out = pass(body);
    expect(out).toBe(expected);
    for (const [name, render] of Object.entries(readers)) expect(keepsAnchor(out, render), `${name} keeps it`).toBe(true);
    expect(referencePass(body, () => {})).toBe(out);
    expect(pass(out)).toBe(out);
  });
});

// NOT covered (asked of Victor): a quote that holds a fence line before the deep line (`- a` / `> ~~~` / `    ~~~` / `  ~~~`). The plain closer saves it in all three readers, but
// the walk reads the quote's own fence as still open at the closer and the pass leaves the body as it is (as on main).
