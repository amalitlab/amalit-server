/**
 * #9862 (follow-ups of #9840, cor:spc:030:02 (b)): the edge shapes of the quoted-item reading, judged by the three readers, each body followed by the anchor and a heading.
 *
 * Item 1 (F3): a quote opened after a list marker (`- > - i\n  >   ```\n  > <!--`): the item's content is a quote that holds an item whose fence the quote line ends, so every
 * reader opens a comment nothing ends and loses the anchor. `QUOTE_LINE` wanted `>` at the line start, so the walk read nothing of it.
 *
 * Item 2 (F5): `> - i\n> > ```\n>   ```\n> <!--` lost nothing (the last line is code in the outer quote's fence) and was written as `&lt;!--`: the item reading, run on the
 * outer quote's content, placed the `  ```` line in the item, though the quote line `> ```` before it had ended the item.
 *
 * Item 3 (F6, many fenced examples) is not in this PR: it is a redesign of the probe (see the PR); its rows below pin what a body with 7, 8 and 40 quoted examples gets today.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml, neutraliseBodyEnd } from './unterminatedHtml.js';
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

describe('#9862 (1, F3) a quote opened after a list marker', () => {
  it.each<[string, string, string]>([
    ['the issue\'s body', '- > - i\n  >   ```\n  > <!--', '- > - i\n  >   ```\n  > &lt;!--'],
    ['an ordered item', '1. > - i\n   >    ```\n   > <!--', '1. > - i\n   >    ```\n   > &lt;!--'],
    ['text above and below', 'a\n\n- > - i\n  >   ```\n  > <!--\n\nb', 'a\n\n- > - i\n  >   ```\n  > &lt;!--\n\nb'],
    ['a quote inside the quote', '- > > - i\n  > >   ```\n  > > <!--', '- > > - i\n  > >   ```\n  > > &lt;!--'],
  ])('%s', (_name, body, out) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it('a quote that starts inside the item\'s run is also read as the run it is at the text\'s level', () => {
    // `- > ` holds the first two lines; `> - <!--` is a quote of its own, and its `<!--` opens a comment the fence of the item did not hold.
    const body = '- > \n  >   ```\n> - <!--\n  >   ```';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe('- > \n  >   ```\n> - &lt;!--\n  >   ```');
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
    // Reading the item's lines as a quote run of their own, as main did, still finds this one (the item's run must not take it away).
    const merged = '- > i\n   > - i\n  >   ~~~\n> - <!--';
    expect(neutraliseBodyEnd(merged, quiet)).toBe('- > i\n   > - i\n  >   ~~~\n> - &lt;!--');
    expect(losers(neutraliseBodyEnd(merged, quiet))).toEqual([]);
  });

  it('leaves a `<!--` the item\'s quote still holds as code', () => {
    const body = '- > - i\n  >   ```\n  >   <!--';
    expect(losers(body)).toEqual([]);
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });
});

describe('#9862 (2, F5) the outer quote\'s open fence across the item line', () => {
  it.each<[string, string]>([
    ['the issue\'s body', '> - i\n> > ```\n>   ```\n> <!--'],
    ['text below', '> - i\n> > ```\n>   ```\n> <!--\n\nb'],
  ])('is not rewritten: %s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });

  it('a quote line AFTER the item\'s fence still ends the item and its fence: the `<!--` is escaped', () => {
    const body = '> - i\n>   ```\n> > x\n> <!--';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe('> - i\n>   ```\n> > x\n> &lt;!--');
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
    expect(losers(neutraliseBodyEnd(body, quiet))).toEqual([]);
  });

  // BLIND F1 (Beckett): a quote indented to the item's own content column is the item's, and does not end it; only a quote outside that column does.
  it.each<[string, string, string]>([
    ['a dash item with its own quote', '> - x\n>   > q\n>   ```\n> <!--', '> - x\n>   > q\n>   ```\n> &lt;!--'],
    ['an ordered item with its own quote', '> 1. x\n>    > q\n>    ```\n> <!--', '> 1. x\n>    > q\n>    ```\n> &lt;!--'],
  ])('an item\'s own quote does not end it: %s', (_name, body, out) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  it('a quote indented less than the item\'s content ends it, and the fence after it is the quote run\'s own', () => {
    const body = '> - i\n>  > q\n>   ```\n> <!--';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });

  // LOCAL P2 (Andi): the hit's own line is not a line between the item and its fence, even when it opens with a quote marker.
  it('the hit\'s own quote prefix does not end the item the fence belongs to', () => {
    const body = '> - i\n  >   ```\n> - > i\n> > <!--';
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe('> - i\n  >   ```\n> - > i\n> > &lt;!--');
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
    expect(losers(neutraliseBodyEnd(body, quiet))).toEqual([]);
  });

  // BLIND delta F1 (Beckett): a paragraph line that only looks like a marker (no space after it) is not the item's marker.
  it.each<[string, string]>([
    ['bold text', '**Note:**'], ['emphasis', '*emphasis*'], ['a negative number', '-5'], ['a decimal', '2.5 x'], ['a plus sign', '+x'],
  ])('a line that only looks like a marker does not stand for the item: %s', (_name, line) => {
    const body = `> - x\n>   ${line}\n>   > q\n>   \`\`\`\n> <!--`;
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe(`> - x\n>   ${line}\n>   > q\n>   \`\`\`\n> &lt;!--`);
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
    expect(losers(neutraliseBodyEnd(body, quiet))).toEqual([]);
  });

  // LOCAL delta P2 (Andi): a tab is a stop of the whole line, quote marker included, which the run's body no longer has: a body with a tab in an indent or after a marker is not judged (main's reading stands).
  it.each<[string, string, string]>([
    ['Andi\'s body 1', '   > \t```\n   > 1. b\n   >   > ```\n   >    ```\n   > <!--', '   > \t```\n   > 1. b\n   >   > ```\n   >    ```\n   > &lt;!--'],
    ['Andi\'s body 2', '> * x\n>   > ```\n  > > q\n> \t```\n>   ```\n> <!--', '> * x\n>   > ```\n  > > q\n> \t```\n>   ```\n> &lt;!--'],
    ['Andi\'s body 3', '>\t```\n>```\n>-\ttab\n>    ```\n>> <!--\n><!--', '>\t```\n>```\n>-\ttab\n>    ```\n>> &lt;!--\n>&lt;!--'],
    ['a tab after the marker', '> -\tx\n>     > q\n>     ```\n> <!--', '> -\tx\n>     > q\n>     ```\n> &lt;!--'],
  ])('a tab is not judged, main\'s reading stands: %s', (_name, body, out) => {
    expect(losers(body).length).toBeGreaterThan(0);
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  // LOCAL delta P2 (Andi): the item the fence belongs to is not the nearest marker above the hit; a later marker (a nested item) between the fence and the hit must not stand for it.
  it.each<[string, string]>([
    ['a nested item after the fence', '>- i\n>   ```\n>   - b\n>   > q\n> > <!--'],
    ['an ordered item after the fence', '> - i\n>   ```\n>   1. b\n>   > q\n> > <!--'],
  ])('a marker between the fence and the hit does not stand for the item: %s', (_name, body) => {
    expect(losers(body)).toEqual(all);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body.replace(/<!--$/, '&lt;!--'));
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
    expect(losers(neutraliseBodyEnd(body, quiet))).toEqual([]);
  });

  // BLIND delta D1 (Beckett): an earlier item that a quote line ended must not judge a hit that belongs to a later item.
  it.each<[string, string]>([
    ['a later item with its fence on its marker line', '> - a\n> > q\n> - ```\n> <!--'],
    ['a later item with an indented fence', '> - a\n> > q\n> - b\n>   ```\n> <!--'],
  ])('an earlier item ended by a quote does not judge a later item\'s hit: %s', (_name, body) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(body.replace(/<!--$/, '&lt;!--'));
    expect(referencePass(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
    expect(losers(neutraliseBodyEnd(body, quiet))).toEqual([]);
  });

  it('the plain item fence of #9816 is unchanged', () => {
    const body = '> - i\n>   ```\n> <!--';
    expect(neutraliseBodyEnd(body, quiet)).toBe('> - i\n>   ```\n> &lt;!--');
  });
});

describe('#9862 (3, F6) many quoted examples in one code block are left as they are, up to the probe cap (64 refused runs)', () => {
  const examples = (n: number) => `\`\`\`\`\n${Array.from({ length: n }, () => '> - i\n>   ```\n> <!--').join('\n\n')}\n\`\`\`\`\n\nprose <br> here`;

  it.each([7, 8, 20, 40, 60])('%i examples are left as they are (main rewrote them from 8)', (n) => {
    expect(losers(examples(n))).toEqual([]);
    expect(neutraliseBodyEnd(examples(n), quiet)).toBe(examples(n));
    expect(referencePass(examples(n), quiet)).toBe(examples(n));
  });

  it('past the cap the probe fails closed: the examples are escaped (nothing is lost), never left to lose an anchor', () => {
    const out = neutraliseBodyEnd(examples(100), quiet);
    expect(losers(examples(100))).toEqual([]);
    expect(losers(out)).toEqual([]);
    expect(out).not.toBe(examples(100));
    expect(referencePass(examples(100), quiet)).toBe(out);
  });

  it('a real opener below many fenced examples is still escaped', () => {
    const body = `${examples(40)}\n\n> - i\n>   \`\`\`\n> <!--`;
    const out = neutraliseBodyEnd(body, quiet);
    expect(out.endsWith('> &lt;!--')).toBe(true);
    expect(out.startsWith(examples(40).slice(0, 200))).toBe(true);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  // The probe read an indented fence after a list marker as a top-level fence, so a column-0 run below it was "hidden" and a real opener there lost the anchor; the
  // cap of 8 refused runs only hid that when many examples stood above. The probe reads the item's fence as the item reading does (main loses the first three, too).
  const itemFence = '1. i\n   ```\n- > - i\n  >   ```\n  > <!--';
  it.each([
    ['alone', itemFence],
    ['below a comment', `<!--\nx\n-->\n${itemFence}`],
    ['below many examples', `\`\`\`\`\n${Array.from({ length: 12 }, () => '> - i\n>   ```\n> <!--').join('\n\n')}\n\`\`\`\`\n\n${itemFence}`],
  ])('an item fence that a column-0 item ends does not hide the run below it: %s', (_name, body) => {
    const out = neutraliseBodyEnd(body, quiet);
    expect(out.endsWith('  > &lt;!--')).toBe(true);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  // BLIND F1 (Arden, cost): the escape loop reads the runs again after each escape, so what the probes say about a run above the change is kept for the next pass; without that the
  // probes of one call run out of their budget and the hidden examples are escaped by the restarts of the openers below them.
  it('many openers below many hidden examples leave the examples alone (the probes are asked once per text)', () => {
    const opener = '> - i\n>   ```\n> <!--';
    const fence = examples(40).split('\n\nprose')[0]!;
    const body = `${fence}\n\n${Array.from({ length: 30 }, () => opener).join('\n\n')}`;
    const out = neutraliseBodyEnd(body, quiet);
    expect(out.startsWith(fence)).toBe(true);
    expect(out.match(/&lt;!--/g)?.length).toBe(30);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  // LOCAL F1 (Brooks): the two reader models can disagree on the text above a run (commonmark ends the item's fence at `</pre>`, marked reads it on); a run is refused only where BOTH say
  // it is hidden, so a model that sees the run still gets its anchor (main escapes this body; the probe read as "either hides" left it).
  it('a run that one reader model sees is not refused by the other\'s reading of the text above', () => {
    const body = '1. i\n   ```\n</pre>\n````\n\n- > - i\n  >   ```\n  > <!--~~~';
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe('1. i\n   ```\n</pre>\n````\n\n- > - i\n  >   ```\n  > &lt;!--~~~');
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(out)).toEqual(['marked']); // as on main: only marked loses it, and it did before
  });
});
