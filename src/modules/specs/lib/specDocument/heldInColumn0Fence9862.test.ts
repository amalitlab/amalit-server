/**
 * #9862 (F6) — `heldInColumn0Fence`, the one-pass scan that says which lines start inside a column-0 code fence every reader holds open. Its whole value is that it is SOUND: a line it
 * flags is code in commonmark.js, markdown-it and marked. Rows: Victor's FIT (issue comment 8284253687) points 5 to 7: the two shortest bodies that broke the first version, one body
 * per cause of `off`, and the permanent check that asks the three readers at every flagged line of a line-soup corpus (mixed closers, U+2028, U+2029, NBSP, tabs, CR). The reference copy
 * in `bodyEndReference.ts` (a character loop, written another way) must give the same answer on every line.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { heldInColumn0FenceForTests as scan } from './unterminatedHtml.js';
import { heldInColumn0FenceReference as reference } from '../../test/bodyEndReference.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const render: Record<string, (s: string) => string> = {
  commonmark: s => html.render(parser.parse(s)),
  markdownIt: s => md.render(s),
  marked: s => marked.parse(s, { async: false }),
};
/** Whether `reader` reads a `<!--` written after `above` (a quote line, as the runs are) as code: the escaped text is in its output and no raw comment is. */
const holdsAsCode = (reader: string, above: string): boolean => {
  const out = render[reader]!(`${above}> <!--ZQX`);
  return out.includes('&lt;!--ZQX') && !out.includes('<!--ZQX');
};
const heldByAll = (above: string): boolean => Object.keys(render).every((r) => holdsAsCode(r, above));
const linesOf = (body: string) => body.split('\n');

describe('#9862 F6 (5) the two bodies that broke the first scan', () => {
  it('a mixed closer (marked closes ``` at ```~): nothing is claimed below it, and nothing below the real closer', () => {
    expect(scan(linesOf('```\n````~~\nx\n```\ny'))).toEqual([false, true, false, false, false]);
    expect(reference(linesOf('```\n````~~\nx\n```\ny'))).toEqual([false, true, false, false, false]);
  });
  it('U+2028 and U+2029 in the opener\'s info text: the opener is read, and the real closer closes it', () => {
    for (const sep of ['\u2028', '\u2029']) {
      const lines = linesOf(`\`\`\`js${sep}x\n\`\`\`\ny`);
      expect(scan(lines)).toEqual([false, true, false]);
      expect(reference(lines)).toEqual([false, true, false]);
    }
  });
});

describe('#9862 F6 (6) one body per cause of `off`: no claim after it', () => {
  // each body: the cause, then a fence that would be claimed, its content and a last line
  it.each<[string, string]>([
    ['a tab in a line', 'a\tb'],
    ['a CR in a line', 'a\rb'],
    ['an indented fence lookalike', '  ```'],
    ['a backtick fence whose info text holds a backtick', '``` a`b'],
    ['an HTML block of type 1 (<pre>)', '<pre>'],
    ['an HTML block of type 2 (a comment)', '<!-- x'],
    ['a processing instruction', '<?'],
    ['a declaration', '<!DOCTYPE x>'],
    ['a tag line followed by a fence line before the blank', '<div>\n```'],
    ['a link reference definition label followed by a fence line', '[a]:\n~~~'],
  ])('%s', (_name, cause) => {
    const lines = linesOf(`${cause}\n\`\`\`\nx\ny`);
    expect(scan(lines).some(Boolean)).toBe(false);
    expect(reference(lines).some(Boolean)).toBe(false);
  });
  it.each<[string, string]>([
    ['a closer with a tab after the run', '```\nx\n```\t\n```\ny'],
    ['a closer with a CR after the run', '```\nx\n```\r\n```\ny'],
    ['a mixed closer of tildes', '~~~\nx\n~~~`\n~~~\ny'],
    ['a bare CR inside the fence', '```\nx\ry\n```\n```\nz'],
  ])('inside a fence: %s', (_name, body) => {
    const lines = linesOf(body);
    const got = scan(lines);
    expect(got[1]).toBe(true);
    expect(got.slice(3).some(Boolean)).toBe(false); // nothing claimed after the doubtful line
    expect(reference(lines)).toEqual(got);
  });
  it('NBSP is not a blank line: a tag stretch goes on past it', () => {
    const lines = linesOf('<div>\n\u00a0\n```\nx\ny');
    expect(scan(lines).some(Boolean)).toBe(false);
    expect(reference(lines).some(Boolean)).toBe(false);
  });
  it('the plain case: a closed fence, then prose, then another fence', () => {
    const lines = linesOf('```\na\n```\nb\n~~~~\nc\n~~~~\nd');
    expect(scan(lines)).toEqual([false, true, true, false, false, true, true, false]);
    expect(reference(lines)).toEqual(scan(lines));
  });
});

const SOUP = ['```', '```', '~~~', '~~~', '````', '~~~~', '``` a', '```a`b', '~~~ x`', ' ```', '  ~~~', '    ```', '```  ', '```x', '> ```', '- ```', '- i', '* i', '1. i', '   ```', '<div>', '<!--', '-->',
  '</div>', '<pre>', '</pre>', '<script>', '', '', 'text', '# h', '---', '> q', '[a]:', '=', '\t```', 'i', '> - i\n>   ```\n> <!--', '- > - i\n  >   ```\n  > <!--', '<!--</div>', '<a', '<!x', '<?', ' <div>',
  'a <!--', '    code', '- - -', '>```', '1) ```', '```` ', '```\u00a0', '~~~~~~', 'x ```', '<![CDATA[', '\u00a0', '|a|b|', '\\```', '<br>', '```\t', '```  \t', '```\r', 'a\rb', '```\r```', '\r```',
  '~~~\t', '~~~\r', '```~', '````~~', '~~~`', '~~~~`~', '```js\u2028x', '```js\u2029x', '~~~\u2028', '``` \u2028', '```~ ', '~~~` '];
function* soup(seed: number, count: number): Generator<string> {
  let st = seed >>> 0;
  const rnd = (): number => (st = (Math.imul(st, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let k = 0; k < count; k += 1) {
    const n = 3 + Math.floor(rnd() * 12);
    const ls: string[] = [];
    for (let j = 0; j < n; j += 1) ls.push(SOUP[Math.floor(rnd() * SOUP.length)]!);
    yield ls.join('\n');
  }
}

describe('#9862 F6 (7) the soundness check is permanent: every flagged line is code in all three readers', () => {
  it('on a line-soup corpus (mixed closers, U+2028, U+2029, NBSP, tabs, CR, indented and container lines)', () => {
    let flagged = 0;
    const bad: string[] = [];
    for (const seed of [51, 52, 53]) {
      for (const body of soup(seed, 700)) {
        const lines = linesOf(body);
        const held = scan(lines);
        expect(reference(lines)).toEqual(held); // the reference copy answers the same on every line
        let at = 0;
        for (let k = 0; k < lines.length; k += 1) {
          if (held[k] && k > 0) {
            flagged += 1;
            if (!heldByAll(body.slice(0, at))) bad.push(`${JSON.stringify(body)} line ${k}`);
          }
          at += lines[k]!.length + 1;
        }
      }
    }
    expect(flagged).toBeGreaterThan(2000); // the corpus reaches the claim
    expect(bad.slice(0, 5)).toEqual([]);
  }, 600000);
});
