/**
 * amalit-server#10007 (cor:spc:030:02 (b)): one run of the pass keeps the next part's anchor in marked. On these bodies the closer the
 * closing pass wrote (an empty list item with a tilde run, or a backtick run with a character after it) closes a fence MARKED holds open
 * at the end (`~~~js`, or a run whose closer carries a tab or a trailing character); the #9682 step then dropped it as "the closer that
 * leaves G open" and wrote the `Gx`, `G` pair alone, which marked reads inside its own open fence. A second run appended the closer that
 * works. The document runs the pass once. (Came in with #9682's `closeCommonmarkOnlyFenceAtEnd`.)
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd as referencePass } from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: [string, (source: string) => string][] = [
  ['commonmark', (source) => html.render(parser.parse(source))],
  ['markdownIt', (source) => md.render(source)],
  ['marked', (source) => marked.parse(source, { async: false })],
];
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
const ISSUE: [string][] = [
    ['~~~js\n   ~~~\t\n- b\n1. i\n   ```\n```'],
    ['  ```\n  `````~\n   ````  \n- i\n  ```\n- a\n```'],
];
// Found on a fence-and-list line corpus (five seeds x 60,000 bodies, the lines of the two issue bodies): each loses the anchor in marked after one run on main.
const CORPUS: [string][] = [
    ['```x\n  ```\n-\n> q\n    indented\n  ```\t\n  `````~'],
    ['```\n```\n-\n> q\n  ```\t\n  `````~'],
    ['   ~~~\n~~~js\n   ~~~\t\n- b\n  ```\t\n\n````'],
    ['\n   ~~~\n   ~~~\t\n- i\n   ~~~\n  ```\t\n~~~'],
    ['\n```\n  ```\t\n1. i\n   ~~~\n~~~'],
    ['```\n  ```\t\n- i\n  ```\n   ~~~\t\n- a\n````'],
    ['-\n> q\n~~~js\n    indented\n```\n   ~~~\t\n  ```'],
    ['-\n> q\n```js\n```x\n  `````~\n   ~~~\t'],
    ['  ```\t\n  ```\t\n- b\n   ~~~\n~~~'],
    ['~~~\n   ~~~\t\n- a\n   ~~~\t\n   ````  \n````'],
];
describe('#10007 one run keeps the anchor in every reader', () => {
  it.each([...ISSUE, ...CORPUS])('%j', (body) => {
    const out = neutraliseBodyEnd(body);
    for (const [name, render] of readers) expect(keepsAnchor(out, render), `${name}: ${JSON.stringify(out)}`).toBe(true);
    expect(neutraliseBodyEnd(out), 'a second run writes nothing').toBe(out);
    expect(referencePass(body), 'the reference copy agrees').toBe(out);
  });
});
