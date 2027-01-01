/**
 * #9514 (cor:spc:030:02 (b)) — the bounded corpus run of the gate: Bridget's generator (ama:node:hadronmemory.com:hadron-dev-team-bridget:findings:neutralise-body-end-generated-2026-12-30)
 * on its five seeds, 2,000 bodies each, judged by the three readers. The full run (60,000 a seed) is the PR's local evidence; this is its CI part.
 *
 * Per seed it pins how many bodies still lose the anchor after neutraliseBodyEnd, and how many of those are the item-fence family (a fence
 * two or three columns in, right under a list marker line, as the generator's family filter has it). The pinned numbers are ceilings (BLIND
 * at a62bf08d, P2): a fix that keeps more anchors, here or in a sibling issue, lowers a count and needs no edit here (lower them when you touch
 * the file); a count that rises past its ceiling is a body that lost its anchor, a regression, not a number to raise. A reader upgrade that moves
 * them is read the same way. Every body also keeps all its characters (the pass only escapes a character or appends lines: it never cuts one).
 * The bodies whose output a second pass changes are counted too, with a ceiling: each of them is one where #9514's step did not act, and its
 * output is the one main gives (#9512's: main closes a fence an item's end already closed, so its closer opens a fence and the anchor is lost;
 * on a second pass #9514's step closes that fence). In the full run (60,000 a seed) that is 53 bodies (51 before #9515), every one with main's output; an output
 * of #9514's step is left as it is by a second pass ({@link closePastItemFence}). The output is never parsed again, and #9512's fix lowers that
 * count. Each seed runs in about a second; the timeout is headroom for a loaded runner.
 *
 * #9512 (cor:spc:030:02 (b)) adds two ceilings to the same run: bodies that keep the anchor in all three readers as written and lose it after the
 * pass (the gate's bar; the residue is #9529's marked-only shape and an escape after a stray `</textarea>`, not an appended closer for a fence an
 * item already ended), and bodies that keep it as written and still come back changed (unneeded changes; the spec accepts some escapes, so this
 * is a ceiling, not zero). Both are read the same way as the counts above: a rise is a regression.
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
/** The pass's one-character escapes: `<` as `&lt;`, a fence character as its numeric reference. */
const ESCAPED: Readonly<Record<string, string>> = { '<': '&lt;', '`': '&#96;', '~': '&#126;' };
/**
 * Whether `out` is `body`, each character as it is or as its escape, then only appended lines: the two are walked side by side, so a cut
 * character, a reordered one or a character reference the body already held is never mistaken for a kept one (BLIND at a62bf08d, P3).
 */
function keepsEveryCharacter(body: string, out: string): boolean {
  let at = 0;
  for (const c of body) {
    if (out[at] === c) at += 1;
    else if (ESCAPED[c] !== undefined && out.startsWith(ESCAPED[c], at)) at += ESCAPED[c].length;
    else return false;
  }
  // #9530 appends its closer with the body's own line ending, so a CRLF body is followed by CR LF.
  return at === out.length || out[at] === '\n' || out.startsWith('\r\n', at) || body.endsWith('\n');
}

const BODIES = 2000;
describe('#9514 the bounded corpus run', () => {
  it.each<[number, number, number, number, number, number]>([
    // [seed, ceilings: bodies that lose the anchor after the pass, of them in the item-fence family, outputs a second pass changes,
    //  #9512: bodies kept as written and lost after the pass, bodies kept as written and changed]
    // #9515 (an escaped opener is a plain line to topFenceOpenPastItems) lowered the counts and moved one second-pass change to seed 31337: a body
    // that loses the anchor on main and there, with main's output, which a second pass now closes (two in the full run: 51 became 53).
    // #9512 (its item reading drops a closer for a fence an item's end already closed) lowered every count and took the second-pass changes to 0.
    // #9975 (the models of marked's and CommonMark's open fences close both families): 41/23, 41/15, 26/13, 37/20, 34/17 lose the anchor (59/36, 55/23, 46/25, 55/29, 47/25 on main at 18842db7c3),
    // the bodies kept as written and changed are the same 9, 7, 9, 13, 14 and none of them is lost after the pass.
    [9101, 41, 23, 0, 0, 9],
    [424242, 41, 15, 0, 0, 7],
    [7777, 26, 13, 0, 0, 9],
    [31337, 37, 20, 0, 0, 13],
    [88, 34, 17, 0, 0, 14],
  ])('seed %i', (seed, lost, familyLost, secondPass, keptThenLost, keptThenChanged) => {
    const next = generator(seed);
    let lostAfter = 0;
    let family = 0;
    const cut: string[] = [];
    let unstable = 0;
    let keptLost = 0;
    let keptChanged = 0;
    for (let i = 0; i < BODIES; i += 1) {
      const body = next();
      const out = neutraliseBodyEnd(body, () => {});
      if (!keepsEveryCharacter(body, out)) cut.push(body);
      if (neutraliseBodyEnd(out, () => {}) !== out) unstable += 1;
      if (out !== body && !loses(body)) {
        keptChanged += 1;
        if (loses(out)) keptLost += 1;
      }
      if (!loses(out)) continue;
      lostAfter += 1;
      if (itemFence(body)) family += 1;
    }
    expect(cut).toEqual([]);
    expect(lostAfter).toBeLessThanOrEqual(lost);
    expect(family).toBeLessThanOrEqual(familyLost);
    expect(unstable).toBeLessThanOrEqual(secondPass);
    expect(keptLost).toBeLessThanOrEqual(keptThenLost);
    expect(keptChanged).toBeLessThanOrEqual(keptThenChanged);
  }, 120000);
});
