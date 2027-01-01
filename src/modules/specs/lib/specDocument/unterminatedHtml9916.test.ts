/**
 * #9916 (follow-up of #9873 / PR #9904, cor:spc:030:02 (b)), items 1, 2 and 5: needless closing fences left after #9904.
 *
 * Item 1, a bare `-` underline: every reader reads `p\n-\n</x>\n```x` so that the tag starts an HTML block holding the fence (CommonMark and markdown-it
 * under a setext heading, marked under an empty list item), so the closer the pass wrote is needed by none. The walk now reads a bare `-` as the
 * underline, under the same plain-text conditions as `--`, and also over a paragraph holding a line indented four or more (marked reads the `-` as
 * an empty item there, not as text).
 *
 * Item 2, a paragraph holding a line indented four or more: marked ends that paragraph at a `-` line right after the indented line and reads what
 * follows as a block of its own (a setext heading where a `=` or `-` underline comes, as in the #9810 F4 body), and it reads a line followed by a `-`
 * underline as a heading of its own. The marked fence walk (`markedTopFenceOpenAtEnd`) took both for lines of the paragraph, and the body walk refused
 * the `--` under a line that is not indented: both wrote a closer no reader needs. Where marked does read the paragraph on (a `--` right under the
 * indented line with a tag line after it, `===`, a `--` followed by a tab), the closer is needed and still written.
 *
 * Item 5: the plain-text gate of the `--` underline reads through the pass's lookups, so the meter counts it.
 *
 * Judged in commonmark.js, markdown-it and marked, each body followed by the anchor and a heading; the reference pass writes the same.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import type { LookupMeter } from './lookups.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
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
const quiet = () => {};

describe('#9916 item 1: a bare `-` underline, no closer, as no reader needs one', () => {
  it.each<[string, string]>([
    ['over two lines', 'p\nc\n-\n</x>\n```x'],
    ['over one line', 'p\n-\n</x>\n```x'],
    ['an opening type 7 tag', 'p\nc\n-\n<y>\n```x'],
    ['a tilde fence', 'p\nc\n-\n</x>\n~~~x'],
    ['the tag indented two', 'p\nc\n-\n  </x>\n```x'],
    ['over a paragraph with a line indented four', 'p\n    c\n-\n</x>\n```x'],
    ['over a paragraph with a tab-indented line, an opening tag', 'p\n\tc\n-\n<y>\n```x'],
  ])('unchanged: %s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });
});

describe('#9916 item 2: a paragraph holding an indented line, then a `-` line', () => {
  it.each<[string, string]>([
    ['the #9810 F4 body as garbled in the thread', 'p\n    c\n--\n</x>`xp\nc\n===\n</x>\n```x'],
    ['`--`, a line, `===`: marked\'s heading starts at the `--`', 'p\n    c\n--\nq\n===\n</x>\n```x'],
    ['`--`, two lines, `===`', 'p\n    c\n--\nq\nr\n===\n</x>\n```x'],
    ['a line, then `--`: a heading of that line in marked', 'p\n    c\nq\n--\n</x>\n```x'],
    ['the same with an opening tag', 'p\n    c\nq\n--\n<y>\n```x'],
    ['the same with trailing spaces after the underline', 'p\n    c\nq\n--  \n</x>\n```x'],
  ])('unchanged: %s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });

  // Marked reads on, the fence opens, and the closer is needed: still written.
  it.each<[string, string]>([
    ['`--` right under the indented line, a closing tag (#9873)', 'p\n    c\n--\n</x>\n```x'],
    ['`===` under the indented line (#9701)', 'p\n    c\n===\n</x>\n```x'],
    ['a line, then `===`: marked takes `===` under such a paragraph for text', 'p\n    c\nq\n===\n</x>\n```x'],
    ['`--` with a tab after it is no `-` line to marked', 'p\n    c\n--\t\nq\n===\n</x>\n```x'],
    ['an indented line right above the `--`: marked reads the paragraph on', 'p\n    c\nq\n    r\n--\n</x>\n```x'],
  ])('still closed, as marked needs it: %s', (_name, body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n\`\`\``);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  // STATED LIMITS: no reader needs these closers and they are still written. Two `-` lines make no plain text for the body walk (#9873's gate);
  // a `-` with a trailing blank is an empty item to marked.
  it.each<[string, string]>([
    ['two `--` lines', 'p\n    c\n--\nq\n--\n</x>\n```x'],
    ['a `-` with a trailing blank', 'p\nc\n- \n</x>\n```x'],
  ])('KNOWN LIMIT, still closed: %s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\``);
    expect(referencePass(body, quiet)).toBe(`${body}\n\`\`\``);
  });

  // The corpus runs (seed 3 of the 300,000 run) found these two: CommonMark reads the `--` as an underline and what follows as a paragraph that the tag
  // does not interrupt, where the pass's CommonMark walk finds the anchor live. The marked closer is what keeps them, so the marked walk's rule above
  // holds only in a plain text and where the line after the `-` line is text: here it is an underline, and a link definition makes the text no plain one.
  it.each<[string, string]>([
    ['`===` right after the `--`', 'p\n    c\n--\n===\n</x>\n```x'],
    ['a link definition line after the `--`', 'p\n    c\n--\nq\n[a]: /u--\n</x>\n```x\n~~~\nx\n~~~'],
  ])('still closed, CommonMark needs it: %s', (_name, body) => {
    expect(losers(body)).not.toEqual([]);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n\`\`\``);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  // Also from the 300,000 run (seeds 2 and 4): marked reads no tag with a form feed in it, and keeps a `--` block with a `<<` line in it as one paragraph.
  // Main wrote these closers; the new readings hold only in a text with no form feed, and after the indented line only where no other tag line follows.
  it.each<[string, string]>([
    ['a form feed in the tag after `q\n--`', 'p\n    c\nq\n--\n<y\f>\n```x'],
    ['a form feed in the tag after a bare `-`', 'p\nc\n-\n<y\f>\n```x'],
    ['the same over an indented line', 'p\n    c\n-\n<y\f>\n```x'],
    ['a `<</pre>` line after the `--`', 'p\n    c\n--\n<</pre>\n/x>`xp\nc\n===\n</x>\n```x'],
    ['a `<</pre>` line further down', 'p\n    c\n--\nq\n<</pre>\nc\n===\n</x>\n```x'],
  ])('still closed, marked needs it: %s', (_name, body) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n\`\`\``);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  // The LOCAL seat's corpus (PR #9965, ~660,000 bodies): the new readings drop main's closer only where the line after the `-` line starts an HTML block in
  // marked too. A `</pre>` or `<prex>` line is paragraph text to marked (its type 7 refuses those names) and a block to CommonMark; under a paragraph holding
  // an indented line the bare `-` is an empty item to marked, so a tag line indented to its content, or a text line, belongs to the item.
  it.each<[string, string, string]>([
    ['two `</pre>` lines after a bare `-`', 'c\n-\n</pre>\n</pre>\n~~~', '~~~'],
    ['a tag line indented to the empty item after a bare `-`', 'c\n    c\n-\n  </x>\n```x', '```'],
    ['a `</pre>` and a `<y>` line after an indented bare `-`', 'p\n  -\n</pre>\n<y>\n~~~', '~~~'],
    ['a code line in the empty item after a bare `-`', '\n=\n\tc\n-\n    c\n</x>\n    -\n~~~x', '~~~'],
    ['two `</pre>` lines after `q\n--` under an indented line', 'p\n    c\nq\n--\n</pre>\n</pre>\n~~~', '~~~'],
    ['one `</pre>` line after a bare `-`', 'c\n-\n</pre>\n~~~', '~~~'],
    ['a name marked refuses as a prefix (`</presto>`)', 'c\n-\n</presto>\n~~~', '~~~'],
    ['an opening tag marked refuses as a prefix (`<prex>`)', 'c\n-\n<prex>\n~~~', '~~~'],
    ['such a line further down, after a code line', 'c\n-\n    c\n</presto>\n```', '```'],
    ['BLIND F1: a tag indented two after an indented bare `-`', 'p\n    c\n-\n  </x>\n```x', '```'],
    ['BLIND F1: a tag indented three, a tilde fence', 'p\n    c\n-\n   </x>\n~~~', '~~~'],
    ['BLIND F1: a tab-indented paragraph line', 'p\n\tc\n-\n  </x>\n```x', '```'],
    ['BLIND F1: a text line in the item, then tag lines', 'p\n\tc\n-\n    c\n</x>\n  </x>\np\n```x', '```'],
    ['LOCAL delta: a `</presto>` line after ` --`, `c`, `=` under an indented tag line', 'p\n    </x>\n --\nc\n=\n</presto>\n```', '```'],
  ])('main\'s closer kept, marked needs it: %s', (_name, body, closer) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n${closer}`);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  // The LOCAL delta's corpus (PR #9965 at b4d350b9): the first pass escapes the unterminated `<script>` / `<pre>`, and the closers read its output. On main the
  // closer is written and every reader keeps the anchor; at b4d350b9 none was, and marked lost it. A `</presto>` line after the marked walk's `-` line, and a `=`
  // under a paragraph holding an indented line after the bare `-` (an underline to CommonMark, text to marked: #9701).
  it.each<[string, string, string]>([
    ['a `</presto>` line after ` --` under an escaped `<script>`', '    -\n    c\n<script>\n --\n</presto>\nc\n```x', '    -\n    c\n&lt;script>\n --\n</presto>\nc\n```x\n```'],
    ['a `=` under an indented line after the bare `-`', '<pre>\n-\n===\n    -\n=\n  </x>\n  c\n```', '&lt;pre>\n-\n===\n    -\n=\n  </x>\n  c\n```\n```'],
  ])('main\'s closer kept after the escape, marked needs it: %s', (_name, body, expected) => {
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  // The BLIND delta at 18ba91d4 (1,040,456 bodies): a one-line block right after the `-` (`<?x?>`, which marked ends at the `?>`) passes the line-after test,
  // and the `<prex>` line after it is text to marked and a block to CommonMark, so the later lines are scanned too. At 18ba91d4 the body came back unchanged
  // and marked lost the anchor; main writes these closers and every reader keeps it.
  it.each<[string, string, string]>([
    ['`<?x?>` then `<prex>` after a bare `-`', 'p\n-\n<?x?>\n<prex>\n~~~', 'p\n-\n<?x?>\n<prex>\n~~~\n\n-\n  ~~~'],
    ['the same with a backtick fence', 'p\n-\n<?x?>\n<prex>\n```x', 'p\n-\n<?x?>\n<prex>\n```x\n```~`'],
    ['the same over two paragraph lines', 'p\nc\n-\n<?x?>\n<prex>\n~~~', 'p\nc\n-\n<?x?>\n<prex>\n~~~\n\n-\n  ~~~'],
  ])('BLIND delta: main\'s closer kept, marked needs it: %s', (_name, body, expected) => {
    expect(losers(body)).toContain('marked');
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  it('a tag line left of the empty item\'s content column still starts a block: no closer', () => {
    const body = 'p\n    c\n-\n <y>\n~~~';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });

  // #9919 (merged on main after this row was written): marked reads no `===` underline under a tag-only line, so the pass now closes this body, as main does.
  it('a tag line taken as text above the `===`: closed since #9919', () => {
    const body = 'p\n    c\nq\n</x>\n===\n</x>\n```x';
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n\`\`\``);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });

  it('a second pass changes nothing on the rows above', () => {
    for (const body of ['p\nc\n-\n</x>\n```x', 'p\n    c\n-\n</x>\n```x', 'p\n    c\n--\n</x>`xp\nc\n===\n</x>\n```x', 'p\n    c\nq\n--\n</x>\n```x', 'p\n    c\n--\n</x>\n```x']) {
      const once = neutraliseBodyEnd(body, quiet);
      expect(neutraliseBodyEnd(once, quiet)).toBe(once);
    }
  });
});

describe('#9916 item 5: the underline gate reads through the metered lookups', () => {
  // The gate scans the whole text once, where a `--` line is reached; a body without such a line never runs it. The difference in what the meter
  // counts is at least one scan of the long tail (before #9916 the gate used unmetered string searches, and the two counts differed by nothing like it).
  it('the meter counts the scans of the gate', () => {
    const tail = `\n\n${'word '.repeat(4000)}`;
    const reads = (body: string): number => { const meter: LookupMeter = { chars: 0 }; neutraliseBodyEnd(body, quiet, meter); return meter.chars; };
    expect(reads(`p\n--\n</x>${tail}`) - reads(`p\nq\n</x>${tail}`)).toBeGreaterThanOrEqual(tail.length);
  });
});
