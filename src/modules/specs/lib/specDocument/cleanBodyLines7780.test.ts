/**
 * #7780 item 3: `cleanBodyLines` (three jobs: drop the title and dividers, collapse blank runs, trim) replaced `cleanBody` and `collapseBlankRuns`
 * in #7772. The assembled text must be what it was: this file holds a copy of the two old functions and compares the new one with it, on the
 * shapes the issue names and on a seeded corpus. Delete the copy together with this file if `cleanBodyLines` ever changes what it writes on purpose.
 */
import { describe, expect, it } from 'vitest';
import { stepFence, type OpenFence } from './fences.js';
import { cleanBodyLines, trimNewlines } from './render.js';

const SPEC_CORE_DIV = /^<div class="spec-core"[^>]*><\/div>\s*$/;

function eachOutsideFence(text: string, fn: (line: string) => string | null): string {
  let fence: OpenFence | null = null;
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const step = stepFence(line, fence);
    const wasOpen = fence !== null;
    fence = step.open;
    if (step.fenceLine || wasOpen) { out.push(line); continue; }
    const r = fn(line);
    if (r !== null) out.push(r);
  }
  return out.join('\n');
}

/** `cleanBody` and `collapseBlankRuns` as they were before #7772 (render.ts at 6630ea5636's parent). */
function oldCleanBody(text: string, shift: boolean): string {
  let droppedH1 = false;
  const lines = eachOutsideFence(text, (line) => {
    if (SPEC_CORE_DIV.test(line)) return null;
    const h = /^(#{1,6})(\s.*)$/.exec(line);
    if (!h) return line;
    if (!droppedH1 && h[1]!.length === 1) { droppedH1 = true; return null; }
    return shift ? `${'#'.repeat(Math.min(6, h[1]!.length + 1))}${h[2]}` : line;
  });
  return trimNewlines(oldCollapseBlankRuns(lines));
}
function oldCollapseBlankRuns(text: string): string {
  let fence: OpenFence | null = null;
  let blanks = 0;
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const wasOpen = fence !== null;
    const step = stepFence(line, fence);
    fence = step.open;
    if (step.fenceLine || wasOpen) { blanks = 0; out.push(line); continue; }
    if (line.trim() === '') { blanks += 1; if (blanks > 1) continue; } else blanks = 0;
    out.push(line);
  }
  return out.join('\n');
}

const SHAPES: [string, string][] = [
  ['a fence with a title-like line and blank runs inside', '# T\n\n```\n# not a title\n\n\n\ncode\n```\n\n\nafter'],
  ['a tilde fence and a longer closer', '~~~\n\n\n~~~~\n\n\nx'],
  ['blank runs outside a fence', 'a\n\n\n\nb\n\n\nc'],
  ['whitespace-only lines count as blank', 'a\n  \n\t\n \nb'],
  ['the first H1 dropped, a second kept and moved down', '# One\n\ntext\n\n# Two\n\n## Three'],
  ['a heading level 6 stays at 6', '###### Six\n\nx'],
  ['spec-core dividers', '<div class="spec-core"></div>\nText\n<div class="spec-core" id="x"></div>  \nMore'],
  ['a divider inside a fence stays', '```\n<div class="spec-core"></div>\n```'],
  ['CRLF line ends', '# T\r\n\r\n\r\ntext\r\n\r\n```\r\ncode\r\n```\r\n'],
  ['leading and trailing blank lines', '\n\n\ntext\n\n\n'],
  ['only blank lines', '\n\n\n'],
  ['empty', ''],
  ['only a title', '# T'],
  ['an unclosed fence to the end', 'a\n\n```\n\n\nb'],
  ['a blank run right after a fence closer', '```\ncode\n```\n\n\n\nafter'],
];

describe('#7780 cleanBodyLines writes what cleanBody wrote', () => {
  it.each(SHAPES)('%s', (_name, text) => {
    for (const shift of [true, false]) expect(cleanBodyLines(text, shift).text, `shift ${shift}`).toBe(oldCleanBody(text, shift));
  });

  it('a seeded corpus of 3000 bodies', () => {
    const pieces = ['', '', '', 'text', '# T', '## H', '#### Deep', '###### Six', '```', '~~~', '````', '  ', '\t', '<div class="spec-core"></div>', 'a\rb', '- item', '```js', '> q'];
    let seed = 7780;
    // mulberry32: every bit is mixed, so every piece and every size is drawn about as often as any other
    const next = (n: number): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
    for (let k = 0; k < 3000; k += 1) {
      const text = Array.from({ length: next(14) }, () => pieces[next(pieces.length)]!).join(next(5) === 0 ? '\r\n' : '\n');
      for (const shift of [true, false]) expect(cleanBodyLines(text, shift).text, JSON.stringify([text, shift])).toBe(oldCleanBody(text, shift));
    }
  });

  it('each origin names the line of the text the output line came from', () => {
    const text = '# T\n\n\n## H\n<div class="spec-core"></div>\n\n\nx\n```\n\n\n```\n\n';
    const src = text.split('\n');
    const { text: out, origins } = cleanBodyLines(text, false);
    const lines = out.split('\n');
    expect(origins).toHaveLength(lines.length);
    lines.forEach((line, i) => { expect(src[origins[i]!], `line ${i}`).toBe(line); });
    // the title (0), the blank run (1, 2) and the divider (4) are gone, the second blank run inside the fence stays whole
    expect(origins).toEqual([3, 5, 7, 8, 9, 10, 11]);
  });
});
