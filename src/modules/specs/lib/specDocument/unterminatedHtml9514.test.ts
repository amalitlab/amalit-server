/**
 * #9514 (cor:spc:030:02 (b)) — the bounded corpus run of the gate: Bridget's generator (ama:node:hadronmemory.com:hadron-dev-team-bridget:findings:neutralise-body-end-generated-2026-12-30)
 * on its five seeds, 2,000 bodies each, judged by the three readers. The full run (60,000 a seed) is the PR's local evidence; this is its CI part.
 *
 * Per seed it pins how many bodies still lose the anchor after neutraliseBodyEnd, and how many of those are the item-fence family (a fence
 * two or three columns in, right under a list marker line, as the generator's family filter has it). A fix that keeps more anchors lowers a
 * count: lower it here in the same change. A count that rises is a body that lost its anchor: a regression, not a number to raise.
 * Every body also keeps all its characters (the pass only escapes a character or appends lines: it never cuts one). The bodies whose output a
 * second pass changes are counted too: they are #9512's (the pass closes a fence an item's end already closed, so its closer opens a fence and the
 * anchor is lost; on a second pass #9514's step closes that fence). The output is never parsed again, and #9512's fix lowers that count.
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
const readers: ((source: string) => string)[] = [
  (source) => html.render(parser.parse(source)),
  (source) => md.render(source),
  (source) => marked.parse(source, { async: false }),
];
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
const loses = (body: string): boolean => readers.some((render) => !keepsAnchor(body, render));

// The generator, unchanged from the node above.
const OPEN = ['```', '```js', '~~~', '~~~js', '````', ' ```', '  ```', '- i\n  ```', '1. i\n   ```'];
const IND = ['', ' ', '  ', '   ', '    '];
const TRAIL = ['', ' ', '  ', '\t', '~', '`', 'x', ' x'];
const CLOSECH = ['```', '~~~', '````', '``', '`````', '~~~~'];
const OTHER = ['code', '</x>', '</textarea>', '<div>', '</div>', '<!--', '- a', '- b', '1. a', '', '# h', '---', 'p', '  ~~~', '  ```', '   ~~~', '> q', '    indented'];
function generator(seed: number): () => string {
  let state = seed;
  const rnd = (): number => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)]!;
  return () => {
    const lines: string[] = [];
    const n = 2 + Math.floor(rnd() * 7);
    for (let k = 0; k < n; k += 1) {
      const r = rnd();
      if (r < 0.2) lines.push(pick(OPEN));
      else if (r < 0.4) lines.push(pick(IND) + pick(CLOSECH) + pick(TRAIL));
      else lines.push(pick(OTHER));
    }
    if (rnd() < 0.5) lines.push(pick(['  ~~~', '  ```', '~~~', '```']));
    const body = lines.join('\n');
    return rnd() < 0.1 ? body.replace(/\n/g, '\r\n') : body;
  };
}
/** The generator's family filter, in its order: a body is counted in the first family that applies. */
function itemFence(body: string): boolean {
  const lines = body.replace(/\r/g, '').split('\n');
  if (lines.some((l) => /^ {0,3}(`{3,}|~{3,})\t/.test(l) || /^ {0,3}`{3,}~/.test(l))) return false; // #7708's closers
  if (lines.some((l) => l.includes('<!--'))) return false; // the comment family
  return lines.some((l, k) => /^ {2,3}(`{3,}|~{3,})/.test(l) && k > 0 && /^(- |1\. )/.test(lines[k - 1]!));
}
/** Whether `out` holds every character of `body` in order, once the pass's character references (`&lt;`, `&#96;`, `&#126;`) are read back. */
function keepsEveryCharacter(body: string, out: string): boolean {
  out = out.replace(/&lt;/g, '<').replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(Number(code)));
  let at = 0;
  for (const c of body) {
    at = out.indexOf(c, at);
    if (at === -1) return false;
    at += 1;
  }
  return true;
}

const BODIES = 2000;
describe('#9514 the bounded corpus run', () => {
  it.each<[number, number, number, number]>([
    // [seed, bodies that lose the anchor after the pass, of them in the item-fence family, outputs a second pass changes]
    [9101, 157, 67, 2],
    [424242, 134, 50, 0],
    [7777, 135, 58, 0],
    [31337, 152, 60, 0],
    [88, 144, 63, 1],
  ])('seed %i', (seed, lost, familyLost, secondPass) => {
    const next = generator(seed);
    let lostAfter = 0;
    let family = 0;
    const cut: string[] = [];
    let unstable = 0;
    for (let i = 0; i < BODIES; i += 1) {
      const body = next();
      const out = neutraliseBodyEnd(body, () => {});
      if (!keepsEveryCharacter(body, out)) cut.push(body);
      if (neutraliseBodyEnd(out, () => {}) !== out) unstable += 1;
      if (!loses(out)) continue;
      lostAfter += 1;
      if (itemFence(body)) family += 1;
    }
    expect(cut).toEqual([]);
    expect({ lostAfter, family, unstable }).toEqual({ lostAfter: lost, family: familyLost, unstable: secondPass });
  }, 120000);
});
