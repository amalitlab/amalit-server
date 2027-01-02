/**
 * #9981 (cor:spc:030:02 (b)), follow-ups of #9892 on the item-end guard `itemEndedBeforeFence` and on `firstUnterminatedInQuotedItemReading`:
 * (1) a marker-looking line inside a fence or an HTML block above the hit is read by its text, and changes nothing; (2) the probe cap counts
 * an item-quote example once; (3) the guard's reads are metered like its neighbour's. Judged in commonmark.js, markdown-it and marked.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import type { LookupMeter } from './lookups.js';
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
const quiet = () => {};
const quoted = (lines: string[]) => lines.map(l => `> ${l}`).join('\n');
const escapes = (out: string) => (out.match(/&lt;!--/g) ?? []).length;

describe('#9981 (1) a marker-looking line inside a fence or an HTML block above the hit', () => {
  // [name, the lines above the real item]. Each body ends in an item (`- i`) whose fence the `<!--` then follows: every reader opens a comment there.
  // The guard takes a marker line by its text and tries every one above the hit: the marker-looking `- x` is followed by a quote line (which would read as
  // ending an item, if `- x` were one), and the real item's own fence line is what settles it. The rows pin that this changes nothing (mutant: without the
  // fence override in the guard these rows fail).
  it.each<[string, string[]]>([
    ['a backtick fence', ['```', '- x', '> q', '```']],
    ['a tilde fence', ['~~~', '1. x', '> q', '~~~']],
    ['an HTML block', ['<div>', '- x', '> q', '']],
  ])('%s: the same as with a plain line, and the anchor is kept', (_name, above) => {
    const tail = ['- i', '  ```', '<!--'];
    for (const wrap of [(ls: string[]) => ls.join('\n'), quoted]) {
      const body = wrap([...above, ...tail]);
      const plain = wrap([...above.map(l => (/^(?:[-+*]|\d+\.) x$/.test(l) ? 'x' : l)), ...tail]);
      expect(losers(body)).toEqual(all);
      const out = neutraliseBodyEnd(body, quiet);
      expect(out).toBe(`${body.slice(0, body.length - '<!--'.length)}&lt;!--`);
      expect(losers(out)).toEqual([]);
      expect(out.replace(/- x|1\. x/, 'x')).toBe(neutraliseBodyEnd(plain, quiet));
    }
  });
});

describe('#9981 (2) the probe cap counts an item-quote example once', () => {
  // An item that opens with a quote, a quote line indented into it, then a quote run of its own that carries a fenced item and a comment: the run starts
  // inside the item's run, so it is read as a tail and as a whole. Above every example stands a fence that holds them as code; past the cap the next one is escaped.
  const example = '- > a\n  > x\n> - i\n>   ```\n> <!--';
  const body = (fence: string, n: number) => `${fence}\n${Array.from({ length: n }, () => example).join('\n\n')}`;
  // An INDENTED fence is not the column-0 fence #9862 F6 recognises, so the cap is what decides (on main the 4th example was already escaped).
  it.each([1, 3, 4, 5, 7])('%i examples under an indented open fence: none is escaped', (n) => {
    const out = neutraliseBodyEnd(body('  ~~~', n), quiet);
    expect(escapes(out)).toBe(0);
    expect(losers(out)).toEqual([]);
  });
  it('the eighth is the first one the cap escapes (MAX_QUOTE_PROBES is 8)', () => {
    for (const [n, escaped] of [[8, 1], [10, 3]] as const) {
      const out = neutraliseBodyEnd(body('  ~~~', n), quiet);
      expect(escapes(out)).toBe(escaped);
      expect(losers(out), `${n} examples`).toEqual([]);
    }
  });
  // A column-0 fence (#9862 F6): past the cap a run it holds open is refused unread, so 8 to 16 examples are left as they are and no reader loses the anchor.
  it.each([8, 10, 16])('%i examples under a column-0 open fence: none is escaped, no reader loses the anchor', (n) => {
    const out = neutraliseBodyEnd(body('~~~', n), quiet);
    expect(escapes(out)).toBe(0);
    expect(losers(out)).toEqual([]);
  });
});

describe('#9981 (3) the guard is metered', () => {
  // Measured on main at 0b44b9c007: a body of 12,000 marker lines, a quote line, an item with a fence and the hit (121 KB, near the 128,000-character cap)
  // takes about 1.6 s, all of it in the guard: every marker above the quote line scans the lines below it (`O(markers x lines)`), and nothing counted it.
  // Now the meter counts it, so a work test can see it. The cost itself is left as it is: a linear scan is #10179. This change adds no behaviour beyond the probe count.
  const shape = (markers: number) => quoted([...Array.from({ length: markers }, (_, i) => `- m${i}`), '> q', '- i', '  ```', '<!--']);
  const charsFor = (markers: number) => {
    const meter: LookupMeter = { chars: 0 };
    neutraliseBodyEnd(shape(markers), quiet, meter);
    return meter.chars;
  };
  it('the characters the guard reads are counted, and grow with markers x lines', () => {
    const [small, large] = [charsFor(150), charsFor(300)];
    // Twice the markers read about four times the characters in the guard; the other readers are linear, so a ratio above 3 is the guard's.
    expect(large / small).toBeGreaterThan(3);
    expect(large).toBeGreaterThan(100_000);
  });
});
