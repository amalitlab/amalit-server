/**
 * #9530 (cor:spc:030:02 (b)): marked holds a fence open at the end of the body that CommonMark does not (an item the HTML line ends, or a tilde run
 * followed by a backtick that marked reads as a closer), and the pass appended nothing. The closer is a fixed rule over the pass's own tracking of the
 * fence: with `F` the run marked holds open, append `F` where CommonMark ends inside an HTML block (#9529's rule), else `Fx` and `F`. No reader runs
 * at write time; the three readers judge the output here.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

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

// A tilde fence the CommonMark readers close with the item or never open, and marked reads as open (the run, then a backtick, closes it for marked).
const M3 = '- b\n~~~\n ~~~~`\n  ~~~';

describe('#9530 nothing is open for CommonMark, and marked holds a fence open: `Fx`, then `F`', () => {
  it.each([
    ['the minimal body', M3, '\n~~~x\n~~~'],
    ['a longer tilde run', '- b\n~~~~\n ~~~~`\n  ~~~~', '\n~~~~x\n~~~~'],
    ['a backtick fence marked holds open', '- b\n````\n ````~\n  ```` x', '\n````'],
  ])('%s', (_name, body, closer) => {
    expect(losers(body)).toContain('marked');
    expect(pass(body)).toBe(`${body}${closer}`);
    expect(losers(pass(body))).toEqual([]);
  });
});

it('#9530 the neighbour `~~~` newline `~~~` and a backtick keeps its exact output (main already appends these two lines)', () => {
  expect(pass('~~~\n~~~`')).toBe('~~~\n~~~`\n~~~x\n~~~');
  expect(losers(pass('~~~\n~~~`'))).toEqual([]);
});

describe('#9530 CommonMark ends in an HTML block, marked holds the fence: `F`', () => {
  it.each([
    ['a tag line between the HTML line and the fence', '- b\n</div>\n</x>\n~~~', '\n~~~'],
    ['a text line between', '- b\n</div>\np\n~~~js', '\n~~~'],
    ['a code-looking line between', '- b\n</div>\ncode\n````x', '\n````'],
    ['a heading between, an indented opener', '- a\n</div>\n# h\n  ~~~', '\n~~~'],
    ['a rule between, a numbered item', '1. a\n</div>\n---\n```', '\n```'],
    ['a backtick opener with an info string after a fence-looking line', '- b\n</div>\n```\n ``~', '\n```'],
    ['a column-0 === is paragraph text, not an underline', '- a\n===\n</div>\np\n~~~', '\n~~~'],
    ['text, then a column-0 ===', '- b\nt\n===\n</div>\np\n~~~js', '\n~~~'],
    ['=== between the tag and the fence', '- b\n</div>\n===\n~~~', '\n~~~'],
    ['CRLF line ends', '- b\r\n</div>\r\np\r\n~~~js', '\r\n~~~'],
  ])('%s', (_name, body, closer) => {
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}${closer}`);
    expect(losers(pass(body))).toEqual([]);
  });
});

describe('#9530 what the rule keeps as it was', () => {
  it.each([
    ['a body whose last line ends with a line feed gets the closer without a blank line', '- b\n</div>\np\n~~~js\n', '~~~'],
  ])('%s', (_name, body, closer) => {
    expect(pass(body)).toBe(`${body}${closer}`);
  });

  it.each([
    ['fences inside an HTML block that a blank line ends', '<div>\n\n</div>\n   ~~~ x\n~~~js\n\n</textarea>'],
    ['a closing tag right after a heading opens an HTML block', '# h\n# h\n</x>\n   ~~~\n\n</textarea>'],
    ['an indented setext underline ends the item paragraph, so the tag opens a block', '- b\n  ===\n</x>\n````'],
    ['a bare CR is a line end the walk does not read', '- b\r</div>\rp\r~~~'],
    ['a quote above the fence is not modelled', '- b\n</div>\n> q\n~~~'],
    ["an opener at the item's column is the item's own fence", '- b\n</div>\n  ~~~x\n```'],
  ])('%s: unchanged', (_name, body) => {
    expect(pass(body)).toBe(body);
  });

  it('never cuts a character of the body, and a second pass changes nothing', () => {
    for (const body of [M3, '- b\n</div>\np\n~~~js', '- b\r\n</div>\r\np\r\n~~~js']) {
      const out = pass(body);
      expect(out.startsWith(body)).toBe(true);
      expect(pass(out)).toBe(out);
    }
  });

  it('the reference pass writes the same output', () => {
    for (const body of [M3, '~~~\n~~~`', '- b\n</div>\np\n~~~js', '- b\n</div>\n> q\n~~~', '- b\n````\n ````~\n  ```` x']) {
      expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(pass(body));
    }
  });
});

// #9697 (1): the bare-CR return in `closeMarkedOnlyFenceAtEnd`. The walk splits on line feeds only, so it reads `1. a\r~~~` as one item line and the
// `~~~` that follows `</div>` as marked's open fence; the readers read the bare CR as a line end and the `~~~` under it as closed. All three keep the
// anchor as the body is. Without the return the pass appends `~~~`, which opens a fence in every reader and loses the anchor in all three.
it('#9697 a bare CR holds the walk back: a body only that return keeps as it is', () => {
  const body = '1. a\r~~~\r\n</div>\n~~~';
  expect(losers(body)).toEqual([]);
  expect(pass(body)).toBe(body);
  expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(body);
});

// #9697 (2): the HTML types 1 to 5 return in `markedTopFenceOpenAtEnd`. Each body is a block of that type with a blank line and a fence line inside, and
// its end: the block holds the fence line as raw HTML in every reader, and all three keep the anchor. The walk does not model these blocks (its HTML block
// ends at a blank line, so it would read the `~~~` as an open fence): without the return the pass appends a closer to each.
describe('#9697 an HTML block of types 1 to 5 is not modelled: unchanged', () => {
  it.each([
    ['script', '<script>\n\n~~~\n</script>'],
    ['pre', '<pre>\n\n~~~\n</pre>'],
    ['style', '<style>\n\n~~~\n</style>'],
    ['textarea', '<textarea>\n\n~~~\n</textarea>'],
    ['a comment (`<!`)', '<!--\n\n~~~\n-->'],
    ['a processing instruction (`<?`)', '<?x\n\n~~~\n?>'],
  ])('%s', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(pass(body)).toBe(body);
    expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(body);
  });
});
