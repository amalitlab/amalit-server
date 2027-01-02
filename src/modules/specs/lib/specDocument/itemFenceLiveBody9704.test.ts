/**
 * #9704 (cor:spc:030:02 (b)): a body that keeps the anchor in all three readers must come back from the first pass as it is. The plain walk
 * reads `- b` / `  ~~~` / ` ~~~` / `~~~~` as a fence the item holds that the next line closes, then a fence nothing closes, so `closeOnce`
 * appended a fourth run; the readers end the item at ` ~~~` (a less indented line), open a top-level fence there and close it on `~~~~`, so the
 * body was fine and the appended run opened a fence of its own that hid the next anchor. The item reading ({@link liveInItemReading}) reads it as
 * the readers do.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd, topFenceOpenPastItems } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: s => html.render(parser.parse(s)),
  markdownIt: s => md.render(s),
  marked: s => marked.parse(s, { async: false }),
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
const pass = (body: string) => neutraliseBodyEnd(body, () => undefined);

const BODY = '- b\n  ~~~\n ~~~\n~~~~';

describe('#9704 a body an item\'s fence and a less indented fence line leave live is left as it is', () => {
  it('the body keeps the anchor in all three readers as written', () => {
    expect(losers(BODY)).toEqual([]);
  });

  it('the first pass leaves it unchanged, and so does the mirror', () => {
    expect(pass(BODY)).toBe(BODY);
    expect(reference.neutraliseBodyEnd(BODY, () => undefined)).toBe(BODY);
    expect(losers(pass(BODY))).toEqual([]);
  });

  it.each([
    ['a backtick fence', '- b\n  ```\n ```\n````'],
    ['an ordered item', '1. b\n   ~~~\n  ~~~\n~~~~'],
    ['a line of text in the item fence', '- b\n  ~~~\n  x\n ~~~\n~~~~'],
  ])('%s', (_name, body) => {
    // #9721 (BLIND R3 of #9707): kept as written means kept in all three readers as written, and the mirror agrees.
    expect(losers(body)).toEqual([]);
    expect(pass(body)).toBe(body);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });

  // The body stays as it is only where the readers' walk and the item reading both find nothing open. Each row below fails one of the two, loses the
  // anchor as written, and still gets its closer (so the rule does not keep a body that hides the anchor).
  it.each([
    ['the walk finds it live, a reader does not (marked closes the fence on ` ~~~~```)', '~~~~\n1. a\n ~~~~`\n```js\n- b\np\n~~~~'],
    ['the item reading finds it live, the walk does not', '\n1. a\n ~~~\n  ~~~\n   ```'],
  ])('%s', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const out = pass(body);
    expect(out).not.toBe(body);
    expect(out.startsWith(body)).toBe(true);
    expect(losers(out)).toEqual([]);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(out);
  });

  it('a second pass changes nothing', () => {
    for (const body of [BODY, '~~~~\n1. a\n ~~~~`\n```js\n- b\np\n~~~~']) {
      const out = pass(body);
      expect(pass(out)).toBe(out);
    }
  });
});

/** A small LCG, so the generated bodies are the same on every run: an item (or two), then fence lines of both characters, indents and info strings. */
function generated(count: number, seed: number): string[] {
  let state = seed;
  const rnd = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
  const ITEMS = ['- b', '1. b', '- b\n  - d', '1. a\n   1. d', '> - b'];
  const FENCES = ['  ~~~', '  ```', '    ~~~', '    ```', '   ```', '   ~~~', '     ```', '  ````', '  ~~~~', ' ~~~', ' ```', '~~~', '```', '~~~~', '````', '~~~~~', '```js', '  ```js', ' ~~~x', '  x', '', '<div>', '# h', '\t```'];
  return Array.from({ length: count }, () => [pick(ITEMS), ...Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(FENCES))].join('\n'));
}

// The generated tables run tens of thousands of bodies through the pass: a runner under load needs more than the default 5 s.
describe('#9721 item 2: the probes of nothingOpenPastItems', { timeout: 120_000 }, () => {
  // `nothingOpenPastItems` puts a run of six backticks, and then of six tildes, after a blank line and asks the walk which run is open. The tilde probe is
  // REDUNDANT, and this row pins the claim it rests on: whatever the text leaves open, a run of the other character is content to it or closes it (a
  // fence of at most six closes it, and the walk then names nothing; a longer one, or one of the other character, holds the probe and is named instead),
  // so neither probe names itself unless nothing is open. Dropping the tilde probe changes no answer on these bodies, and it is kept as the symmetric check.
  const named = (text: string, run: string) => topFenceOpenPastItems(`${text}\n\n${run}`, true) === run;
  it('the backtick probe and the tilde probe name themselves on exactly the same bodies', () => {
    let both = 0;
    for (const body of generated(30000, 12345)) {
      const backtick = named(body, '`'.repeat(6));
      expect(named(body, '~'.repeat(6)), JSON.stringify(body)).toBe(backtick);
      if (backtick) both += 1;
    }
    expect(both).toBeGreaterThan(0); // the table has bodies with nothing open, so the rows above are not vacuous
  });
});

describe('#9721 item 3: a closeOnce that finds no closer', { timeout: 120_000 }, () => {
  // The caller's warning (`onNoCloser`) means: no closing lines work, and the body loses the anchor in a reader as written, so it stays swallowed.
  // The conditions of #9704 return a body that is live in the item reading as it is; they never turn such a warning off for a body that loses the anchor, and
  // no body the readers keep as written reaches the warning (measured: 600,000 bodies of this table, 316 with no closer, none live as written).
  it.each([
    // #9682: the two bodies this test used (an item fence, a less indented tilde, a longer run; four backticks in the item, tildes after it) are closed now: the fence only
    // CommonMark and markdown-it hold open gets `Gx`, `G` (unterminatedHtml9534.test.ts pins them). The body is #9683's (both open): #9975's models read it, and the
    // closers for both families are written (`G`, `Fx`, `F`); the warning is closeOnce's own, it still finds no closer of its kind.
    ['a tag-free item fence, then two backtick fences at the top: both readers hold one open (#9683, #9975)', '- i\n```~\n```~\n   ~~~'],
  ])('%s: closed for both families, one warning from the closeOnce (its callback means closeOnce found no closer of its own kind; it does not say the output is open)', (_name, body) => {
    let warned = 0;
    const out = neutraliseBodyEnd(body, () => { warned += 1; });
    expect(out).toBe(`${body}\n\`\`\`\n~~~x\n~~~`);
    expect(warned).toBe(1);
    expect(losers(body)).not.toEqual([]);
    expect(losers(out)).toEqual([]);
    let mirrorWarned = 0;
    expect(reference.neutraliseBodyEnd(body, () => { mirrorWarned += 1; })).toBe(out);
    expect(mirrorWarned).toBe(1);
  });

  it('a warning only for a body that loses the anchor as written, over 60,000 generated bodies', () => {
    let warned = 0;
    for (const body of generated(60000, 97211)) {
      let w = 0;
      neutraliseBodyEnd(body, () => { w += 1; });
      if (w === 0) continue;
      warned += 1;
      expect(losers(body), JSON.stringify(body)).not.toEqual([]);
    }
    expect(warned).toBeGreaterThan(0);
  });
});

