/**
 * #9529 (cor:spc:030:02 (b)): marked holds a fence open that CommonMark ends with a list item, because it reads an HTML line differently. The
 * pass appended nothing, so marked lost the next anchor. It now appends the bare run of that fence (the run marked holds open), never a generic
 * closer: another run, or an HTML line, still loses the anchor, and the rows below say so.
 *
 * The right closer depends on how the three readers parse, so the readers' versions are pinned here: after an upgrade a failure of the first
 * test means the readers changed, and the table of closers has to be checked again, not that the pass is wrong.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
/** The directory above `node_modules/marked`, found from this file upward, so the run's working directory does not matter (#9568). */
const packageRoot = ((): string => {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', 'marked', 'package.json'))) return dir;
    if (dirname(dir) === dir) throw new Error('node_modules/marked not found above the test file');
  }
})();

describe('#9529 the readers the closer is chosen for', () => {
  it('are the versions the table of closers was checked with', () => {
    const version = (name: string): string => (JSON.parse(readFileSync(join(packageRoot, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;
    expect({ commonmark: version('commonmark'), markdownIt: version('markdown-it'), marked: version('marked') })
      .toEqual({ commonmark: '0.31.2', markdownIt: '14.3.3', marked: '17.0.4' });
  });
});

// M1: a closing type 6 tag under a list item, then a fence. M2: a closing tag after a fence indented under an item, then a fence.
const M1 = '- b\n</div>\n~~~';
const M2 = '- b\n    ````x\n</x>\n ````';

describe('#9529 marked holds a fence the other readers end with the item', () => {
  it.each([
    ['M1', M1, '\n~~~'],
    ['M1, backtick run', '- b\n</div>\n```', '\n```'],
    ['M1, a longer run', '- b\n</div>\n````', '\n````'],
    ['M1, a numbered item', '1. b\n</div>\n~~~', '\n~~~'],
    ['M1, another type 6 tag', '- b\n</p>\n~~~', '\n~~~'],
    ['M1, an info string (the closer is bare)', '- b\n</div>\n~~~x', '\n~~~'],
    ['M1, second item', '- b\n- c\n</div>\n~~~', '\n~~~'],
    ['M2', M2, '\n````'],
    ['M2, the opener indented five columns', '- b\n     ````x\n</x>\n ````', '\n````'],
    ['M2, tilde fence', '- b\n    ~~~~x\n</x>\n ~~~~', '\n~~~~'],
    ['M2, a type 6 tag', '- b\n    ````x\n</div>\n ````', '\n````'],
    ['M2, textarea', '- b\n    ````x\n</textarea>\n ````', '\n````'],
  ])('%s: appends the matching run, and the anchor is kept by all three readers', (_name, body, closer) => {
    expect(losers(body)).toEqual(['marked']);
    expect(pass(body)).toBe(`${body}${closer}`);
    expect(losers(pass(body))).toEqual([]);
  });

  it('never cuts a character of the body, and a second pass changes nothing', () => {
    for (const body of [M1, M2]) {
      const out = pass(body);
      expect(out.startsWith(body)).toBe(true);
      expect(pass(out)).toBe(out);
    }
  });

  it('the reference pass writes the same output', () => {
    for (const body of [M1, M2, '- b\n</div>\n```']) expect(reference.neutraliseBodyEnd(body, () => undefined)).toBe(pass(body));
  });
});

describe('#9529 how the closer is written', () => {
  it('follows the body\'s line ending, and a trailing line end', () => {
    expect(pass('- b\n</div>\n~~~\n')).toBe('- b\n</div>\n~~~\n~~~');
    expect(pass('- b\r\n</div>\r\n~~~')).toBe('- b\r\n</div>\r\n~~~\r\n~~~');
    expect(pass('- b\r\n</div>\r\n~~~\r\n')).toBe('- b\r\n</div>\r\n~~~\r\n~~~');
    expect(losers(pass('- b\r\n</div>\r\n~~~'))).toEqual([]);
  });

  it('is not written where an earlier fence run is in the body, open or closed: the last line may close it', () => {
    // #9530: the first is #9529's own rule left alone; the second has a closed fence earlier, which #9530's walk follows to its end, so marked's open fence
    // is the last line's and gets its closer.
    const body = '```js\n- b\n</div>\n```';
    expect(pass(body)).toBe(body);
    const closed = `~~~\nx\n~~~\n${'p\n'.repeat(12)}- b\n</div>\n~~~`;
    expect(pass(closed)).toBe(`${closed}\n~~~`);
    expect(losers(pass(closed))).toEqual([]);
  });

  it.each([
    ['an indented heading line between the item and the tag', '- b\n # h\n</div>\n~~~'],
    ['an indented quote line', '- b\n > q\n</div>\n~~~'],
    ['an indented tag line', '- b\n <i>\n</div>\n~~~'],
    ['an indented rule', '- b\n ---\n</div>\n~~~'],
    ['a rule that looks like an item', '* * *\n</div>\n~~~'],
    ['a dash rule that looks like an item', '- - -\n</div>\n~~~'],
    ['a tab after the marker', '-\tb\n</div>\n~~~'],
    ['a nested item (its content column is not the one the fence is read against)', '- a\n  - b\n</div>\n  ~~~'],
    ['M2 with the opener indented three columns (all readers keep the anchor)', '- b\n   ````x\n</x>\n ````'],
    // The row `M2 with the opener indented six columns` moved to unterminatedHtml9534.test.ts (#9534): the item-fence reading now closes the last fence, and all three readers keep the anchor.
    ['a fence indented into the item (all readers hold it there)', '- b\n</div>\n  ~~~'],
    ['a fence indented into a numbered item', '1. b\n</div>\n   ~~~'],
  ])('%s: returned as it came', (_name, body) => {
    expect(pass(body)).toBe(body);
  });

  it('a body an earlier stage changed is read as well, so a second pass has nothing left to write', () => {
    // The comment opener is escaped by the first stage; the shape is then the same as without it.
    const body = '<!--\n    indented\n1. a\n</div>\n  ```';
    const out = pass(body);
    expect(out.endsWith('\n  ```\n```')).toBe(true);
    expect(pass(out)).toBe(out);
  });

  it('every row of the tables above is a fixed point', () => {
    for (const body of [M1, M2, '- b\n</div>\n```', '1. b\n</div>\n~~~', '- b\n    ~~~~x\n</x>\n ~~~~']) expect(pass(pass(body))).toBe(pass(body));
  });
});

describe('#9529 a generic closer does not do it: each wrong line still loses the anchor in marked', () => {
  it.each([
    ['M1 + the other fence character', M1, '\n```'],
    ['M1 + the HTML line again', M1, '\n</div>'],
    ['M2 + a shorter run', M2, '\n```'],
    ['M2 + the other fence character', M2, '\n~~~'],
    ['M2 + the HTML line again', M2, '\n</x>'],
    ['M2 + a run with an info string', M2, '\n`````x'],
  ])('%s', (_name, body, wrong) => {
    expect(losers(`${body}${wrong}`)).toEqual(['marked']);
    expect(pass(body)).not.toBe(`${body}${wrong}`);
  });
});

describe('#9529 neighbours of the shapes keep their answer', () => {
  it.each([
    ['the fence indented four (code in every reader)', '- b\n</div>\n    ~~~'],
    ['an opening tag, not a closing one', '- b\n<div>\n~~~'],
    ['no item above', 'b\n</div>\n~~~'],
    ['a quote above', '> b\n</div>\n~~~'],
    ['a fence closed in the body', '- b\n</div>\n~~~\n~~~'],
  ])('%s: the pass returns the body as it came', (_name, body) => {
    expect(pass(body)).toBe(body);
  });
});

describe('#9529 the closer never makes a reader lose the anchor it kept', () => {
  // A small LCG, so the table is the same on every run. Each body is one of the two skeletons, with a random line between the tag and the last line
  // (or none), then a random last line: the shapes the rule reads, and neighbours it must leave alone. Only a body whose output is the body plus
  // the bare run of its last line is judged, which is this rule's output and no other pass's.
  const SKELETON = ['- b\n</div>', '1. a\n</div>', '- b\n- c\n</div>', '- b\n    ````x\n</x>', '- b\n     ~~~~x\n</textarea>', '- a\n  - b\n</div>'];
  const MIDDLE = ['', '', 'p', '# h', '> q', '---', '- a', '  ~~~', '</div>', '<div>', '    indented'];
  const LAST = ['~~~', '```', '````', '~~~x', '  ~~~', '  ```', ' ````', '   ~~~', '```js', 'p'];
  it('over 2,000 generated bodies, an appended run only ever removes losing readers', () => {
    let seed = 9101;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
    let appended = 0;
    for (let i = 0; i < 2000; i += 1) {
      const middle = pick(MIDDLE);
      const b = [pick(SKELETON), ...(middle === '' ? [] : [middle]), pick(LAST)].join('\n');
      const out = pass(b);
      const run = /(?:`{3,}|~{3,})$/.exec(out)?.[0];
      if (out === b || run === undefined || out !== `${b}\n${run}`) continue;
      appended += 1;
      const before = losers(b);
      expect(losers(out).filter(name => !before.includes(name)), JSON.stringify(b)).toEqual([]);
    }
    expect(appended).toBeGreaterThan(0);
  });
});

// #9697 (3), KNOWN LIMIT, not fixed: the pass is applied once (#9542), and a fixed-point rule is a contract change that goes to Holger first (gate,
// https://github.com/amalitlab/amalit-server/issues/9697#issuecomment-8240433828). Pinned as it is, so a change to it shows here. The body keeps
// the anchor in all three readers as it is; the first pass appends `~~~~`, after which all three lose it; a second pass appends another `~~~~`,
// after which none does; a third appends nothing.
it('#9697 KNOWN LIMIT: `- b`, `  ~~~`, ` ~~~`, `~~~~` takes `~~~~` on the first pass and on the second', () => {
  const body = '- b\n  ~~~\n ~~~\n~~~~';
  const once = pass(body);
  const twice = pass(once);
  expect(losers(body)).toEqual([]);
  expect(once).toBe(`${body}\n~~~~`);
  expect(losers(once)).toEqual(['commonmark', 'markdownIt', 'marked']);
  expect(twice).toBe(`${once}\n~~~~`);
  expect(losers(twice)).toEqual([]);
  expect(pass(twice)).toBe(twice);
});
