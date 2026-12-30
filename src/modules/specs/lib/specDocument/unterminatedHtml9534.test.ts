/**
 * #9534 (cor:spc:030:02 (b)): a fence opened in a list item and ended with it by a column-0 run (#9514's shape), where the body also holds a
 * line `topFenceOpenPastItems` did not model: a heading, a quote, a thematic break, a type 7 tag line or a line of two backticks. The pass gave no
 * answer there, or appended a run that closes nothing. Each body keeps the anchor in all three readers after the pass, with the run it needs.
 * The guard rows are bodies the generated old-against-new run (five seeds, 60,000 bodies each) found where a first cut of the new reading lost an
 * anchor a reader kept: each comes back as main returns it.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd, topFenceOpenPastItems } from './unterminatedHtml.js';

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
const quiet = () => {};
const all = ['commonmark', 'markdownIt', 'marked'];

describe('#9534 an item fence ended by a column-0 run, with a line the walk did not model', () => {
  // [name, body, the run the pass appends]. Every body loses the anchor in all three readers as written.
  it.each<[string, string, string]>([
    ['a heading before the item', '# h\n- i\n  ```\n```', '```'],
    ['a quote before the item', '> q\n- i\n  ```\n```', '```'],
    ['a thematic break before the item', '---\n- i\n  ```\n```', '```'],
    ['a line of two backticks ends the item fence', '- i\n  ```\n``\n```', '```'],
    ['a type 7 tag line reads on in the item: the run that closes the last fence replaces `~~~~`', '- a\n</x>\n  ~~~\n````', '````'],
    ['a one-space run ends the item and its fence; the last fence is a tilde fence: `~~~` replaces ```` ```` ````', '- i\n  ```\n ```\n````\n  ```\n ```\n~~~js', '~~~'],
  ])('%s', (_name, body, run) => {
    expect(losers(body)).toEqual(all);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n${run}`);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });

  it('names the open run past the lines it now models', () => {
    expect(topFenceOpenPastItems('# h\n- i\n  ```\n```', true)).toBe('```');
    expect(topFenceOpenPastItems('- i\n  ```\n``\n```', true)).toBe('```');
  });

  // What #9514 fixes keeps its exact output.
  it.each([
    ['- i\n  ```\n```', '- i\n  ```\n```\n```'],
    ['- i\n  ```\ntext\n```', '- i\n  ```\ntext\n```\n```'],
  ])('keeps #9514\'s output for %j', (body, out) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  // Guards, each a body from the generated old-against-new run: returned as main returns it, the same readers losing the anchor.
  it.each<[string, string, string, string[]]>([
    ['a type 6 tag line (`</div>`) interrupts a paragraph: it is no continuation, so the walk names no run', '1. a\n</div>\n ````\n- a\n\ncode\n- i\n  ```', '1. a\n</div>\n ````\n- a\n\ncode\n- i\n  ```', ['marked']],
    ['a fence marked closes at a run and a tilde (CommonMark reads it as code), after a heading', '# h\n````  \n `````~\n- i\n  ```\n  ~~~', '# h\n````  \n `````~\n- i\n  ```\n  ~~~', ['commonmark', 'markdownIt']],
    ['the same after a quote', '> q\n ```\n~~~js\n   ````~\n````\n1. a\n````\n- a\n  ```', '> q\n ```\n~~~js\n   ````~\n````\n1. a\n````\n- a\n  ```', ['commonmark', 'markdownIt']],
    ['the same for a tilde fence and a backtick, before a thematic break', '1. a\n~~~js\n</div>\n ~~~`\n   ~~~\n    indented\n---\n ~~~', '1. a\n~~~js\n</div>\n ~~~`\n   ~~~\n    indented\n---\n ~~~', ['commonmark', 'markdownIt']],
    ['a closer that closes nothing stays where the walk (with the item ended by a cut fence) would not take the run: main\'s closer', '- a\n  ~~~\n````\n  `````~\n  `````  \n```', '- a\n  ~~~\n````\n  `````~\n  `````  \n```\n```', ['marked']],
    ['a type 6 tag line under an item paragraph with a fence run after it', '- a\n</div>\n  ~~~\n````', '- a\n</div>\n  ~~~\n````', ['marked']],
  ])('%s', (_name, body, out, lost) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(losers(out)).toEqual(lost);
  });
});
