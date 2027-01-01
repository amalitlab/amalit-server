/**
 * #9804 (cor:spc:030:02 (b), Victor's ruling: all three readers keep the anchor): the generated-body judge for the tab-ended closer rule of
 * `closeFenceAfterEndedItem`. The set is every body of the axes below (the count is asserted), each read by commonmark.js, markdown-it and marked.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { neutraliseBodyEnd as referencePass } from '../../test/bodyEndReference.js';

const parser = new commonmark.Parser();
const cm = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Array<(source: string) => string> = [
  (source) => cm.render(parser.parse(source)),
  (source) => md.render(source),
  (source) => marked.parse(source, { async: false }),
];
function keeps(body: string, render: (source: string) => string): boolean {
  const { document } = parseHTML(`<!doctype html><html><body>${render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`)}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null && (document.body.textContent ?? '').includes('Heading Z');
}
const keepsInAll = (body: string): boolean => readers.every((r) => keeps(body, r));
const pass = (body: string): string => neutraliseBodyEnd(body, () => {});

// Axes: item marker, fence character, what follows the closing run, what follows that line, a last fence of the other character, line end, trailing line end.
const MARKERS = ['- a', '* a', '1. a'];
const CHARS = ['~', '`'];
const AFTER = ['', ' ', '\t', ' \t', '\t '];
const TAILS = ['', 'x', 'CHAR'];
const LAST = ['', 'OTHER'];
const EOLS = ['\n', '\r\n'];
const ENDS = ['', '\n'];

function bodies(): string[] {
  const out: string[] = [];
  for (const marker of MARKERS) for (const ch of CHARS) for (const after of AFTER) for (const tail of TAILS) for (const last of LAST) for (const eol of EOLS) for (const end of ENDS) {
    const run = ch.repeat(3);
    const other = ch === '~' ? '`'.repeat(3) : '~~~';
    const lines = [marker, '> q', `  ${run}`, `${run}${after}`];
    if (tail === 'x') lines.push('x');
    if (tail === 'CHAR') lines.push(`  ${run}`);
    if (last === 'OTHER') lines.push(`  ${other}`);
    out.push(lines.join(eol) + end);
  }
  return out;
}

describe('#9804 the generated-body judge, commonmark.js, markdown-it and marked', () => {
  const all = bodies();
  it('the set has the count the PR states', () => {
    expect(all.length).toBe(3 * 2 * 5 * 3 * 2 * 2 * 2);
  });
  it('every body: the pass only appends, a second run changes nothing, the copy answers as the pass does, a body that keeps the anchor in all three stays byte for byte', () => {
    let changed = 0;
    let fixedTab = 0;
    for (const body of all) {
      const out = pass(body);
      expect(referencePass(body, () => {}), JSON.stringify(body)).toBe(out);
      expect(out.startsWith(body), JSON.stringify(body)).toBe(true);
      expect(pass(out), JSON.stringify(body)).toBe(out);
      if (keepsInAll(body)) expect(out, JSON.stringify(body)).toBe(body);
      if (out !== body) {
        changed += 1;
        // Whatever the pass writes, no reader loses the anchor after it.
        expect(keepsInAll(out), JSON.stringify(body)).toBe(true);
        if (out.includes('x\n~~~') || out.includes('x\r\n~~~') || out.includes('`x\n`') || out.includes('`x\r\n`')) fixedTab += 1;
      }
    }
    expect(fixedTab).toBe(72); // the bodies the two-line closer rescues: a tab, or a space and a tab, after the run, in 72 of the 720
  });
});
