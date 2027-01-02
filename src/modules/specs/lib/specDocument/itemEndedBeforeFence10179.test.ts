/**
 * #10179 (follow-up of #9981; cor:spc:030:02 (b)): the item-end guard of the quoted item reading, `itemEndedBeforeFence`, was O(markers x lines): for every list-marker line it scanned the
 * lines below. A 121 KB body (12,000 marker lines, a quote line, a fenced item and the `<!--` hit; the body cap is 128,000) took about 1.6 s, all of it in the guard, and the same body with no hit 3 ms.
 * It is linear now, with the same answers on every input:
 *  - a row against the scan it replaced (kept below as the oracle) on many generated small bodies, whose lines are the ones that decide it (markers of several widths, quote lines, fences, tabs, blanks);
 *  - a row against the reference copy, which the change leaves as it was: the pass and the reference agree on the measured body and on the generated ones;
 *  - a relative bound on the measured body, not a wall-clock number a busy runner breaks: the guard on 12,000 markers takes a small multiple of one linear pass over the same lines (the scan it replaced took two
 *    hundred times that), and the whole pass on the hit body takes a small multiple of the same body without the hit.
 */
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { itemEndedBeforeFenceForTests as itemEndedBeforeFence, neutraliseBodyEnd } from './unterminatedHtml.js';

// The scan this change replaced, as it stood (#9862 F5), kept as the oracle for the equality rows.
const BARE_ITEM_START = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)|$)/;
const INDENTED_FENCE = /^[ \t]+(?:`{3}|~{3})/;
const QUOTE_LINE = /^ {0,3}>/;
function oldItemEndedBeforeFence(body: string, hit: number): boolean {
  const lines = body.slice(0, hit).split('\n');
  lines.pop();
  if (lines.some((line) => /^[ \t]*\t|^ {0,3}(?:[-+*]|\d{1,9}[.)])[ ]*\t/.test(line))) return false;
  const columns = lines.map((line) => /^ */.exec(line)![0].length);
  let judged = false;
  for (let j = 0; j < lines.length; j += 1) {
    const m = BARE_ITEM_START.exec(lines[j]!);
    if (m === null) continue;
    const gap = (m[3] ?? '').length;
    const width = m[1]!.length + m[2]!.length + (gap >= 1 && gap <= 4 ? gap : 1);
    for (let i = j + 1; i < lines.length; i += 1) {
      if (columns[i]! >= width) { if (INDENTED_FENCE.test(lines[i]!)) return false; continue; }
      if (QUOTE_LINE.test(lines[i]!)) { judged = true; break; }
    }
  }
  return judged;
}

/** A small seeded generator (mulberry32): the rows are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** The lines that decide the guard: markers of several content widths, quote lines at several indents, indented and bare fences, a tab, a blank, text. */
const PIECES = [
  '- i', '* i', '+ i', '1. i', '12) i', '  - i', '   - i', '-    i', '-     i', '-', '1.', '- \t i',
  '> q', '  > q', '   > q', '    > q', '  ```', '   ~~~', '    ```', '```', '~~~', '\t```', '  x', '    x', 'x', '', '  ', '\tx', '<!--', '  <!--',
];
function bodyOf(next: () => number): string {
  const n = 1 + Math.floor(next() * 14);
  return Array.from({ length: n }, () => PIECES[Math.floor(next() * PIECES.length)]!).join('\n');
}

describe('#10179 the guard gives the answers of the scan it replaced', () => {
  it('on 30,000 generated bodies, at the end of the body and at every line start', () => {
    const next = rng(10179);
    let judgedTrue = 0;
    let judgedFalse = 0;
    for (let k = 0; k < 30_000; k += 1) {
      const body = bodyOf(next);
      const hits = [body.length];
      for (let at = body.indexOf('\n'); at !== -1; at = body.indexOf('\n', at + 1)) hits.push(at + 1);
      for (const hit of hits) {
        const want = oldItemEndedBeforeFence(body, hit);
        const got = itemEndedBeforeFence(body, hit);
        if (got !== want) expect(got, JSON.stringify({ body, hit })).toBe(want); // the message is built only on a mismatch: 100,000 comparisons
        if (want) judgedTrue += 1; else judgedFalse += 1;
      }
    }
    // The generator reaches both answers often, so the row is not an agreement on a constant.
    expect(judgedTrue).toBeGreaterThan(500);
    expect(judgedFalse).toBeGreaterThan(500);
  }, 120_000);

  it('on the shapes of #9862 F5: a quote line before the fence ends the item; one after it does not', () => {
    expect(itemEndedBeforeFence('- i\n> q\n  ```\n<!--', 19)).toBe(true);
    expect(itemEndedBeforeFence('- i\n  ```\n> q\n<!--', 19)).toBe(false);
    expect(itemEndedBeforeFence('x\n<!--', 2)).toBe(false);
    expect(itemEndedBeforeFence('\t- i\n> q\n  ```\n<!--', 20)).toBe(false);
  });

  it('the pass and its reference copy, which this change leaves as it was, agree on the generated bodies inside a quote', () => {
    const next = rng(9981);
    for (let k = 0; k < 400; k += 1) {
      const body = `${bodyOf(next)}\n<!--`.split('\n').map((line) => `> ${line}`).join('\n');
      const pass = neutraliseBodyEnd(body);
      expect(reference.neutraliseBodyEnd(body, () => {}), JSON.stringify(body)).toBe(pass);
      expect(neutraliseBodyEnd(pass)).toBe(pass);
    }
  });
});

describe('#10179 the guard is linear (a relative bound, not a wall-clock number)', () => {
  /** The measured body of the issue as the guard sees it: 12,000 marker lines, a quote line, a fenced item, and the hit line. */
  const guardBody = () => `${'- i\n'.repeat(12_000)}> q\n- j\n  \`\`\`\n  x\n  \`\`\`\n<!--`;
  /** The same body inside a quote, as the pass reads it (the body cap is 128,000 characters). */
  const passBody = (hit: string) => `${'> - i\n'.repeat(12_000)}> > q\n> - j\n>   \`\`\`\n>   x\n>   \`\`\`\n> ${hit}`;
  const time = (run: () => void): number => { const t0 = performance.now(); run(); return performance.now() - t0; };
  const best = (run: () => void, times = 5): number => Math.min(...Array.from({ length: times }, () => time(run)));

  it('the guard on 12,000 markers takes a small multiple of one linear pass over the same lines', () => {
    const body = guardBody();
    const hit = body.length - 4;
    const linear = () => { for (const line of body.slice(0, hit).split('\n')) { INDENTED_FENCE.test(line); QUOTE_LINE.test(line); BARE_ITEM_START.exec(line); } };
    linear(); itemEndedBeforeFence(body, hit); // warm up
    const baseline = best(linear);
    const guard = best(() => { itemEndedBeforeFence(body, hit); });
    expect(itemEndedBeforeFence(body, hit)).toBe(false);
    expect(guard, `guard ${guard.toFixed(1)} ms, one linear pass ${baseline.toFixed(1)} ms`).toBeLessThan(20 * Math.max(baseline, 1));
  });

  it('the whole pass on the hit body takes a small multiple of the same body with no hit', () => {
    const withHit = passBody('<!--');
    const noHit = passBody('y');
    neutraliseBodyEnd(withHit); neutraliseBodyEnd(noHit); // warm up
    const a = best(() => { neutraliseBodyEnd(withHit); }, 3);
    const b = best(() => { neutraliseBodyEnd(noHit); }, 3);
    expect(a, `hit ${a.toFixed(0)} ms, no hit ${b.toFixed(0)} ms`).toBeLessThan(10 * b + 50);
  });
});
