/**
 * #9568 (part 2 of the follow-ups to #9549; cor:spc:030:02 (b)): the rows the review seats of the held-fence closer (#9529) asked for. No behaviour of the
 * pass changes here.
 *
 * What each row pins: the rows call `neutraliseBodyEnd`, the whole pipeline, and on most shapes the held-fence closer (#9529) and #9530's walk write the
 * SAME line, so a row names the mutant that turns it red only where it can: the lookback, the two CR rows, the bare-CR guard and the info-string row tell the
 * held closer apart (made to return its text, those fail); the F1 marker-shape rows pin the output of the pipeline and go red under a refusal made in BOTH
 * marker readers (`itemContentColumn` and `markerContentColumn`), not under one of them. The measure behind F1 (generator and refusal patch) is in
 * https://github.com/amalitlab/amalit-server/issues/9758.
 *
 * F1, decided: the closers read a marker line whose content is a heading or a thematic break, or that has four or more spaces after the marker, as an
 * item, and rewrite a body that all three readers keep as written (the anchor is kept either way). A refusal of those lines alone is NOT safe: over
 * 14,400 generated bodies (5 markers, 5 gaps, 9 contents, extra lines, two tags, four fence indents, two runs) it turns 444 bodies per heading content
 * that the closer fixes today into ones that lose the anchor in marked, and a blanket refusal of a thematic-break content does the same to 132 per
 * shape (7,680 bodies). So the rows below pin what the pass does, and the narrower rule (the marker line directly above the tag) is #9758.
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
  commonmark: (s) => html.render(parser.parse(s)),
  markdownIt: (s) => md.render(s),
  marked: (s) => marked.parse(s, { async: false }),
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

describe('#9568 F1: the marker line of the item decides whether the closer writes', () => {
  // Pinned as it is (see the header): the body is rewritten although all three readers keep the anchor; the anchor is still kept, and the body is kept
  // whole. Mutant: a refusal of these marker lines in BOTH `itemContentColumn` and `markerContentColumn`: every row is red (the body comes back as it came), and
  // the follow-up flips them on purpose.
  it.each([
    ['a heading is the item\'s content', '- # h\n</div>\n~~~'],
    ['a level 2 heading', '- ## h\n</div>\n~~~'],
    ['a heading in a numbered item with two digits', '10. # h\n</div>\n~~~'],
    ['four spaces after the marker', '-    b\n</div>\n~~~'],
    ['five spaces after the marker (the content is code)', '-     b\n</div>\n~~~'],
    ['four spaces after a numbered marker', '1.    b\n</div>\n~~~'],
  ])('%s: all three readers keep the anchor as written, and the closer rewrites it anyway (known, not fixed here)', (_name, body) => {
    expect(losers(body)).toEqual([]);
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(losers(pass(body))).toEqual([]);
  });

  // The same, with a line between the item and the tag: marked loses the anchor and the closer is needed, which is why a blanket refusal is not safe.
  it('a heading item with an indented paragraph line before the tag: marked loses the anchor and the closer keeps it', () => {
    const body = '- # h\n  p\n</div>\n~~~';
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(losers(pass(body))).toEqual([]);
  });

  // Mutant: a refusal in both readers of these marker lines (a quote, a tag, a `+`, `*`, `1)`, `2.` marker, three spaces): each row is red, marked keeps losing it.
  it.each([
    ['a quote is the item\'s content', '- > q\n</div>\n~~~'],
    ['a tag is the item\'s content', '- <i>\n</div>\n~~~'],
    ['a task item', '- [ ] t\n</div>\n~~~'],
    ['a star item', '* b\n</div>\n~~~'],
    ['a plus item', '+ b\n</div>\n~~~'],
    ['a numbered item that does not start at 1', '2. b\n</div>\n~~~'],
    ['a numbered item with two digits', '10. b\n</div>\n~~~'],
    ['a numbered item with a parenthesis', '1) b\n</div>\n~~~'],
    ['three spaces after the marker', '-   b\n</div>\n~~~'],
  ])('%s: marked holds the fence, and the closer is the bare run', (_name, body) => {
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(losers(pass(body))).toEqual([]);
  });

  it('a top-level item indented one to three spaces is read as nested and left alone: marked keeps losing the anchor (scope note, not fixed here)', () => {
    for (const body of [' - b\n</div>\n~~~', '   - b\n</div>\n~~~', '  1. b\n</div>\n~~~']) {
      expect(losers(body)).toEqual(['marked']);
      expect(pass(body)).toBe(body);
    }
    // Four spaces make it code in every reader: nothing to do.
    expect(losers('    - b\n</div>\n~~~')).toEqual([]);
    expect(pass('    - b\n</div>\n~~~')).toBe('    - b\n</div>\n~~~');
  });

  it('a nested item is left alone (the residue of the same shape, one level down)', () => {
    expect(losers('- a\n  - b\n</div>\n~~~')).toEqual(['marked']);
    expect(pass('- a\n  - b\n</div>\n~~~')).toBe('- a\n  - b\n</div>\n~~~');
  });
});

describe('#9568 F2: the guards of the closer, each with a row', () => {
  // Mutant: MARKED_HELD_LOOKBACK 8 -> 9: the M2 row with eight plain lines above the opener is then rewritten and the second expectation is red.
  // (The M1 shape is read from the whole body by #9530's walk as well, so no row of it can tell the lookback.)
  it('the lookback: an M2 shape reads seven lines above the opener and not eight', () => {
    const m2 = (plain: number) => `- b\n${'  p\n'.repeat(plain)}    ${'`'.repeat(4)}x\n</x>\n ${'`'.repeat(4)}`;
    expect(pass(m2(7))).toBe(`${m2(7)}\n${'`'.repeat(4)}`);
    expect(pass(m2(8))).toBe(m2(8));
    expect(losers(m2(8))).toEqual(['marked']);
  });

  // Mutant: the bare-CR guard (`lines.some(l => l.includes('\r'))`) removed: the first body is rewritten, `x\ry` being read as one line.
  it('a bare CR in the lines read is a line end to the readers and not to this walk: left to the other passes', () => {
    const body = 'x\ry\n- b\n</div>\n~~~';
    expect(pass(body)).toBe(body);
    expect(pass('a\r- b\n</div>\n~~~')).toBe('a\r- b\n</div>\n~~~');
  });

  // The `lines.length < 3` return is a defensive guard and has an EQUIVALENT mutant: with fewer than three lines neither shape can be found (M1 needs an
  // item, the tag and the fence; M2 four lines), so the body is returned either way. The row pins that the two-line body is read as it is.
  it('a body of two lines is read as it is', () => {
    expect(pass('</div>\n~~~')).toBe('</div>\n~~~');
  });

  it('a body that starts with a newline: the empty first line changes no result', () => {
    for (const body of ['\n- b\n</div>\n~~~', '\n\n- b\n</div>\n~~~']) {
      expect(pass(body)).toBe(`${body}\n~~~`);
      expect(losers(pass(body))).toEqual([]);
    }
  });

  it('an earlier fence outside the lines read, open or closed, is followed by the other closer and not this one', () => {
    const closed = `\`\`\`\nx\n\`\`\`\n${'p\n'.repeat(12)}- b\n</div>\n~~~`;
    expect(pass(closed)).toBe(`${closed}\n~~~`);
    const open = `\`\`\`\nx\n${'p\n'.repeat(12)}- b\n</div>\n~~~`;
    expect(pass(open)).toBe(`${open}\n\`\`\``);
  });

  it('a blank line between the closing tag and the opener is another shape (the tag block ended): the closer of #9530 writes', () => {
    expect(losers('- b\n</div>\n\n~~~')).toEqual(['commonmark', 'markdownIt', 'marked']);
    expect(pass('- b\n</div>\n\n~~~')).toBe('- b\n</div>\n\n~~~\n~~~');
  });
});

describe('#9568 F3: a trailing CR', () => {
  // Mutant: the last line not stripped of its CR before the fence test: the opener `~~~\r` does not match and the closer is not written.
  it('a lone trailing CR on a body without a closing line end is ignored for the check, and the output keeps it', () => {
    const body = '- b\n</div>\n~~~\r';
    expect(pass(body)).toBe(`${body}\n~~~`);
    expect(pass(body).startsWith(body)).toBe(true);
    expect(losers(pass(body))).toEqual([]);
  });

  // #9568 KNOWN LIMIT, not fixed here (the gate is tests and comments): a CRLF body that ends in a lone CR takes the body's own
  // line ending, `\r\n`, after that CR, which is an empty line between the opener and the closer; commonmark and markdown-it then lose the anchor marked
  // used to lose. The fix is to complete the CR with `\n` alone. Pinned as it is, so a change shows here; it is amalit-server#9759.
  it('KNOWN LIMIT: a CRLF body that ends in a lone CR gets the closer after an empty line', () => {
    const body = '- b\r\n</div>\r\n~~~\r';
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}\r\n~~~`);
    expect(losers(pass(body))).toEqual(['commonmark', 'markdownIt']);
  });
});

describe('#9568 small items of the other seats', () => {
  // Mutant: the backtick test on the opener's info string removed from the last-line match: the body is rewritten with a run that is no opener.
  it('a backtick fence with a backtick in its info string is no opener: the body comes back as it came', () => {
    expect(pass('- b\n</div>\n```a`b`')).toBe('- b\n</div>\n```a`b`');
    // A tilde fence may hold a backtick in its info string, and is an opener.
    expect(pass('- b\n</div>\n~~~a`b')).toBe('- b\n</div>\n~~~a`b\n~~~');
    expect(losers(pass('- b\n</div>\n~~~a`b'))).toEqual([]);
  });

  it('the reference pass (a mirror of the pass: it proves no output) writes the same on every row of this file', () => {
    const bodies = [
      '- # h\n</div>\n~~~', '-    b\n</div>\n~~~', '- # h\n  p\n</div>\n~~~', '- > q\n</div>\n~~~', '2. b\n</div>\n~~~', '1) b\n</div>\n~~~', '-   b\n</div>\n~~~',
      ' - b\n</div>\n~~~', '- a\n  - b\n</div>\n~~~', 'x\ry\n- b\n</div>\n~~~', '- b\n</div>\n~~~\r', '- b\r\n</div>\r\n~~~\r', '\n- b\n</div>\n~~~',
      '- b\n</div>\n```a`b`', '- b\n</div>\n~~~a`b', '- b\n</div>\n\n~~~', '</div>\n~~~',
    ];
    for (const body of bodies) expect(reference.neutraliseBodyEnd(body, () => undefined), JSON.stringify(body)).toBe(pass(body));
  });
});
