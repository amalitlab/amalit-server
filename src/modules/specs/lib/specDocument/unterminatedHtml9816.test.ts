/**
 * #9816 (follow-ups of #9700, cor:spc:030:02 (b)).
 *
 * Item 1: a `<!--` at the column 0 of a block quote's content after a fence opened in a list item INSIDE the quote (`> - i\n>   ```\n> <!--`). Every reader ends the
 * item, and the item's fence with it, at that line, and opens an HTML comment nothing ends: the anchor is lost in commonmark.js, markdown-it and marked, as for #9560
 * outside a quote. The walk places an item's continuation-line fence only where no quote is on the line, so it read the `<!--` as code and escaped nothing.
 * Judged in the three readers, each body followed by the anchor and a heading; the reference pass writes the same.
 *
 * Item 2: the `<`-only filter of `firstUnterminatedInItemReading` (the pass and `bodyEndReference.ts`) has a named row here: without it the item reading's fence opener is
 * written as `&#96;&#96;&#96;` for a body that lost nothing. Until now only the generated seed 31337 of unterminatedHtml9514.test.ts killed a mutant that drops it.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml, neutraliseBodyEnd, scansOfLastCallForTests } from './unterminatedHtml.js';
import { neutraliseBodyEnd as referencePass } from '../../test/bodyEndReference.js';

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

describe('#9816 (1) a `<!--` after a fence that a list item inside a block quote ended', () => {
  it.each<[string, string, string]>([
    ['the issue\'s body: a dash item, backtick fence', '> - i\n>   ```\n> <!--', '> - i\n>   ```\n> &lt;!--'],
    ['an ordered item', '> 1. i\n>    ```\n> <!--', '> 1. i\n>    ```\n> &lt;!--'],
    ['a tilde fence', '> - i\n>   ~~~\n> <!--', '> - i\n>   ~~~\n> &lt;!--'],
    ['a quote marker indented three columns', '   > - i\n   >   ```\n   > <!--', '   > - i\n   >   ```\n   > &lt;!--'],
    ['a quote inside a quote', '> > - i\n> >   ```\n> > <!--', '> > - i\n> >   ```\n> > &lt;!--'],
    ['text above and below the quote', 'a\n\n> - i\n>   ```\n> <!--\n\nb', 'a\n\n> - i\n>   ```\n> &lt;!--\n\nb'],
  ])('%s', (_name, body, out) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  // The quote's own fence, or an item's fence the next quote line does not end, holds the `<!--` as code: nothing is escaped.
  it.each<[string, string]>([
    ['a fence of the quote itself', '> ```\n> <!--'],
    ['an item fence, the line indented into the item', '> - i\n>   ```\n>   <!--'],
    ['an item fence the next quote line does not end', '> - i\n>   ```\n>   x\n>   <!--'],
    // BLIND F2 (Axel): the outer quote's fence holds every line of the inner quote as code, whatever its own markers say.
    ['a quote inside the fence of the quote around it', '> ```\n> > - i\n> >   ```\n> > <!--'],
    ['the same, a level deeper', '> > ```\n> > > - i\n> > >   ```\n> > > <!--'],
  ])('leaves a `<!--` inside a fence still open: %s', (_name, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });

  // BLIND F1 (Axel): a body of n repeated quote runs read 12.9 s at n=400 when every run's probe walked the whole text above it. The pin counts the walks the pass runs
  // (scansOfLastCallForTests: a count, not a clock), which grew with the number of runs then and no longer does: the first accepted run answers, and the probes are capped.
  const scans = (body: string): number => { escapeUnterminatedHtml(body); return scansOfLastCallForTests(); };
  it('runs no more walks for 400 quote runs than for 100', () => {
    const body = (n: number) => '> - i\n>   ```\n> <!--\n\nx\n\n'.repeat(n);
    const small = scans(body(100));
    expect(small).toBeGreaterThan(0);
    expect(scans(body(400))).toBeLessThanOrEqual(small + 8);
  });
  // LOCAL delta P2 (Anita) and BLIND F4 (Axel): a code fence that holds k quoted example runs, then a real one after it. However many examples the fence holds, the real
  // one keeps the anchor in all three readers (up to the probe cap the examples are left alone; past it the cap fails closed).
  it.each([0, 1, 3, 4, 5, 8, 9, 12])('a real quoted item fence after a code block of %i quoted examples keeps the anchor', (k) => {
    const body = '```\n' + '> - i\n>   ```\n> <!--\n\n'.repeat(k) + '```\n\n> - i\n>   ```\n> <!--';
    const out = neutraliseBodyEnd(body, quiet);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });
  it('runs no more walks for 400 quote runs than for 100 when a fence above refuses every one', () => {
    const body = (n: number) => '```\n' + '> - i\n>   ```\n> <!--\n\n'.repeat(n);
    const small = scans(body(100));
    expect(small).toBeGreaterThan(0);
    expect(scans(body(400))).toBeLessThanOrEqual(small + 8);
  });

  // A quote that stands inside a fence above it is code to the readers: the quote reading does not look at it, so a body that lost nothing is not changed.
  it('writes nothing for a quote that a fence above holds as code', () => {
    const body = '```\n> - i\n>   ```\n> <!--';
    expect(neutraliseBodyEnd(body, quiet)).not.toContain('&lt;');
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
  });

  // Every body of up to three lines from this alphabet, each line unquoted or behind one quote marker, keeps the anchor in all three readers after the pass.
  it('keeps the anchor in all three readers for every short body of quoted item fences (a bounded sweep)', () => {
    const lines = ['- i', '  ```', '<!--', '  ~~~', 'x', '', '```'];
    const bad: string[] = [];
    const walk = (prefix: string[]) => {
      if (prefix.length >= 2 && prefix.some(l => l.includes('<'))) {
        for (const quoted of [true, false]) {
          const body = prefix.map((l, k) => (quoted && k > 0 ? (l === '' ? '>' : `> ${l}`) : l)).join('\n');
          const out = neutraliseBodyEnd(body, quiet);
          if (losers(out).length > 0 || referencePass(body, quiet) !== out) bad.push(JSON.stringify(body));
        }
      }
      if (prefix.length < 3) for (const l of lines) walk([...prefix, l]);
    };
    walk([]);
    expect(bad).toEqual([]);
  }, 120_000);
});

describe('#9816 (2) the item reading answers only for a `<` opener', () => {
  // A fence opener the item reading finds is no part of #9560: the body loses nothing, and writing it as `&#96;&#96;&#96;` would change what it renders.
  const body = '- a\n  ~~~  \n</textarea>\n- a\n  ```\n- a';
  it('a body whose item fence the item reading ends is unchanged by the pass, whole', () => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
  });
  it('the reference pass leaves it as it is too', () => {
    expect(referencePass(body, quiet)).toBe(body);
  });
  it('no fence opener of it is written as numeric references', () => {
    expect(neutraliseBodyEnd(body, quiet)).not.toMatch(/&#96;|&#126;/);
    expect(referencePass(body, quiet)).not.toMatch(/&#96;|&#126;/);
  });
});
