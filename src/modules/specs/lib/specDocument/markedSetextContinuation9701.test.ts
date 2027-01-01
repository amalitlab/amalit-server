/**
 * #9701 (cor:spc:030:02 (b), #9530's rule: only marked holds a fence open): a paragraph with a line indented four or more, a `===` line, a closing
 * type 7 tag, then a fence. CommonMark and markdown-it read the `===` as an underline and the tag starts an HTML block that holds the fence; marked
 * refuses the underline over the indented line (its setext heading takes no paragraph with an indented-code line), reads the tag as one more line of
 * the paragraph, and the fence opens. The pass wrote nothing there. It now appends the closers of #9530's rule, and only appends.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import * as reference from '../../test/bodyEndReference.js';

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
const crlf = (s: string) => s.replace(/\n/g, '\r\n');

describe('#9701 a setext line over a paragraph with a four-space line, then a closing tag and a fence', () => {
  // [name, body, what the pass appends (LF)]. Marked loses the anchor in every body as written.
  const rows: Array<[string, string, string]> = [
    ['the issue\'s body, ending in a blank line: the run alone would open a fence in CommonMark', 'p\n    ``x\np\n===\n</x>\n# h\n````\n\n', '````x\n````'],
    ['the same without the blank line', 'p\n    ``x\np\n===\n</x>\n# h\n````', '\n````'],
    ['the indented line last above the underline', 'p\n    x\n===\n</x>\n# h\n````', '\n````'],
    ['a tilde fence', 'p\n    x\np\n===\n</x>\n# h\n~~~', '\n~~~'],
    ['a fence with an info string and a line of code', 'p\n    x\np\n===\n</x>\n# h\n````js\ncode', '\n````'],
  ];
  it.each(rows)('%s', (_name, body, append) => {
    expect(losers(body)).toEqual(['marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}${append}`);
    expect(losers(out)).toEqual([]);
    expect(out.startsWith(body)).toBe(true);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });
  it.each(rows)('CRLF: %s', (_name, body, append) => {
    const b = crlf(body);
    expect(losers(b)).toEqual(['marked']);
    const out = neutraliseBodyEnd(b, quiet);
    expect(out).toBe(`${b}${crlf(append)}`);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });

  // Unchanged: no reader loses the anchor, or the shape is another issue's.
  it.each<[string, string]>([
    ['`---` for `===`: a break in marked, an underline in CommonMark, an HTML block in both', 'p\n    x\np\n---\n</x>\n# h\n````'],
    ['three spaces for four: every reader underlines', 'p\n   x\np\n===\n</x>\n# h\n````'],
    ['no indented line', 'p\np\n===\n</x>\n# h\n````'],
    ['a type 6 tag', 'p\n    x\np\n===\n</div>\n# h\n````'],
    ['a real setext heading (no indented line above its underline), then indented code and the tag (BLIND P2-1)', 'p\n===\n    x\n</x>\n# h\n````'],
    ['the same with a one-character underline `=`', 'p\n=\n    x\n</x>\n# h\n````'],
    ['the same with trailing spaces after the underline', 'p\n===  \n    x\n</x>\n# h\n````'],
    ['the same with an underline indented three spaces', 'p\n   ===\n    x\n</x>\n# h\n````'],
    ['the fence closed', 'p\n    x\np\n===\n</x>\n# h\n````\n````'],
  ])('unchanged: %s', (_name, body) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(crlf(body), quiet)).toBe(crlf(body));
  });

  // KNOWN LIMIT: an opening type 7 tag (`<x>`, `<x/>`) under the same paragraph is not modelled: the body comes back as main returns it and marked loses the anchor (BLIND P2-2).
  it.each([['<x>'], ['<x/>']])('KNOWN LIMIT: the opening tag %s', (tag) => {
    const body = `p\n    x\np\n===\n${tag}\n# h\n\`\`\`\``;
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(losers(body)).toEqual(['marked']);
  });

  // Closed before this change, and still closed the same way.
  it('a blank line after the tag: the closer was already added', () => {
    const body = 'p\n    x\np\n===\n</x>\n\n# h\n````';
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(body + "\n````");
    expect(losers(out)).toEqual([]);
  });

  it('no underline at all: every reader opens the fence, and the usual closer (not this rule) closes it (BLIND F4)', () => {
    const body = 'p\n    x\np\n</x>\n# h\n````';
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(body + '\n````');
    expect(losers(out)).toEqual([]);
  });

  // QA at 5674c283 (Clark): bodies the rule must leave to the other passes. A line with a `<` or a list marker after the tag is not modelled.
  it.each([
    ['F1: a raw-text closing tag after the fence (a second pass wrote again)', 'p\n    c\n===\n</x>\n```\n\n</pre>'],
    ['F1: </textarea>', 'p\n    c\n===\n</x>\n```\n\n</textarea>'],
    ['F2: a bare dash between the tag and the fence', 'para\n    code\n===\n</x>\n-\n```x\nhidden'],
    ['F2: a dash and a space', 'para\n    code\n===\n</x>\n- \n```x\nhidden'],
    ['F2: a tilde fence', 'para\n    code\n===\n</x>\n-\n~~~x\nhidden'],
  ])('%s', (_name, body) => {
    for (const b of [body, crlf(body)]) {
      const out = neutraliseBodyEnd(b, quiet);
      // Exact: the rule writes nothing here, and the other passes write nothing either (the body comes back as main returns it).
      expect(out).toBe(b);
      expect(neutraliseBodyEnd(out, quiet)).toBe(out);
    }
  });

  // BLIND delta P2-1: a `-` setext underline over a paragraph with no indented line ends it too. The closer comes from the usual pass, not from this rule. #9873: for `--` the walk reads the
  // underline, the tag starts an HTML block that holds the fence, no reader loses the anchor and no closer is written. #9916: a bare `-` is read so too.
  it('a `--` setext underline: no closer, no reader needs one (#9873)', () => {
    const body = 'p\n--\n    x\n</x>\n# h\n````';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(reference.neutraliseBodyEnd(body, quiet)).toBe(body);
  });
  // KNOWN LIMIT (#9916, PR #9965 seats): the usual closer is still written, though no reader needs it. The bare `-` reading drops main's closer only where
  // the line right after the `-` starts an HTML block in marked; here it is an indented code line, and the walk does not follow what marked reads after it.
  it('KNOWN LIMIT: a `-` setext underline, then a code line: still closed though no reader needs it', () => {
    const body = 'p\n-\n    x\n</x>\n# h\n````';
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\`\``);
    expect(reference.neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\`\``);
  });

  // KNOWN LIMIT (BLIND delta P3-a): a `<` in a line after the tag, fenced code included, leaves the body to the other passes, so marked still loses it.
  it('KNOWN LIMIT: a < in the fenced code after the tag', () => {
    const body = 'p\n    x\np\n===\n</x>\n# h\n````\n<b';
    const out = neutraliseBodyEnd(body, quiet);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
    expect(losers(body)).toEqual(['marked']);
  });

  it('the reference the pass is compared with carries the same change', () => {
    for (const body of [...rows.map(r => r[1]), 'p\n===\n    x\n</x>\n# h\n````', 'p\n    x\np\n</x>\n# h\n````']) expect(reference.neutraliseBodyEnd(body, quiet)).toBe(neutraliseBodyEnd(body, quiet));
  });
});
