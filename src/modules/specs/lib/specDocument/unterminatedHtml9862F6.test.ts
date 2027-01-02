/**
 * #9862 (F6, cor:spc:030:02 (b)): many quoted examples in one code block. From 8 of them the pass rewrote a body that lost nothing (the probe cap fails closed), and at about 40 it
 * reached MAX_RESTARTS and escaped every `<`, prose HTML included. A run that a COLUMN-0 fence above holds open in every reader is code to all of them, so past the cap it is
 * refused without a probe (`heldInColumn0Fence`). Rows: Victor's acceptance table 1 to 4 of the FIT (issue comment 8284253687); 5 to 7 are in `heldInColumn0Fence9862.test.ts`.
 * The bodies `main` gives for F1, F2a, F2b and the column-0 item shape are pinned as they are: the scan must not change them (the exact-hidden-state alternative does, F2a and F2b).
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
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
const unit = '> - i\n>   ```\n> <!--';
const examples = (n: number, fence = '````') => `${fence}\n${Array.from({ length: n }, () => unit).join('\n\n')}\n${fence}\n\nprose <br> here`;
const realOpener = '- > - i\n  >   ```\n  > <!--';

describe('#9862 F6 (1, 2) many examples in a closed column-0 fence are left as written', () => {
  it.each([7, 8, 20, 40, 64, 100])('%i examples in a backtick fence', (n) => {
    const body = examples(n);
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });
  it.each([8, 40, 100])('%i examples in a tilde fence', (n) => {
    const body = examples(n, '~~~~~');
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
    expect(referencePass(body, quiet)).toBe(body);
  });
  it('the prose `<br>` below is kept at 40 and 100 (it was escaped at 40 and up)', () => {
    expect(neutraliseBodyEnd(examples(40), quiet)).toContain('prose <br> here');
    expect(neutraliseBodyEnd(examples(100), quiet)).toContain('prose <br> here');
  });
});

describe('#9862 F6 (3) a real opener below the fence is still escaped, whatever the fence holds', () => {
  it.each([8, 12, 30, 64])('%i examples, a closed fence, then a real quoted opener', (n) => {
    const body = `${examples(n)}\n\n${realOpener}`;
    expect(losers(body)).toEqual(['commonmark', 'markdownIt', 'marked']);
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toContain('prose <br> here');
    expect(out.endsWith('  > &lt;!--')).toBe(true);
    expect(out.startsWith(examples(n).replace('prose <br> here', ''))).toBe(true); // the examples are untouched
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });
  it('12 examples, then the column-0 item shape: escaped as on main (the cap still covers a run the scan does not hold)', () => {
    const body = `${examples(12)}\n\n1. i\n   \`\`\`\n${realOpener}`;
    const out = neutraliseBodyEnd(body, quiet);
    expect(losers(out)).toEqual([]);
    expect(referencePass(body, quiet)).toBe(out);
  });
});

describe('#9862 F6 (4) the bodies the exact-hidden-state answer turns into losses are as on main', () => {
  const F1 = '1. i\n   ```\n</pre>\n````\n\n- > - i\n  >   ```\n  > <!--~~~';
  const F2a = '* i\n  ~~~\n- > - i\n  >   ```\n  > <!--</div>\n</pre>\n~~~\n> <!-->   ```';
  const F2b = '* i\n  ```\n> > - i\n> >   ```\n> > <!--- </pre>\n</pre>\n-->\n````';
  const COL0 = '1. i\n   ```\n- > - i\n  >   ```\n  > <!--';
  it.each<[string, string, string, string[]]>([
    ['F1 (Brooks): escaped, marked still loses as on main', F1, '1. i\n   ```\n</pre>\n````\n\n- > - i\n  >   ```\n  > &lt;!--~~~', ['marked']],
    ['F2a: left as it is, marked loses as on main', F2a, F2a, ['marked']],
    ['F2b: left as it is, marked loses as on main', F2b, F2b, ['marked']],
    ['the column-0 item shape: left as it is (main loses it in all three)', COL0, COL0, ['commonmark', 'markdownIt', 'marked']],
  ])('%s', (_name, body, out, lost) => {
    expect(neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(referencePass(body, quiet)).toBe(out);
    expect(losers(neutraliseBodyEnd(body, quiet))).toEqual(lost);
  });
});
