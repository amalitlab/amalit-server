/** #6148: multiline raw-text start after a blank behind a bare bogus comment. */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml } from './unterminatedHtml.js';
import { renderSpecDocument, type DocPart } from './render.js';
import { ALPHABET, READERS, corpus, lives as differentialLives } from '../../test/specDocumentDifferential.js';

const reader = new commonmark.Parser();
const writer = new commonmark.HtmlRenderer();
const markdownIt = new MarkdownIt({ html: true });
const RENDERERS: Record<string, (md: string) => string> = {
  'commonmark.js': (md) => writer.render(reader.parse(md)),
  'markdown-it': (md) => markdownIt.render(md),
  marked: (md) => marked.parse(md, { async: false }),
};
const lives = (body: string, renderer: string): boolean => {
  const html = RENDERERS[renderer](`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const el = document.getElementById('srv-a');
  return el !== null && el.tagName === 'A' && [...el.attributes].length === 1
    && el.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template') === null
    && (document.body.textContent ?? '').includes('Heading Z');
};
const losers = (body: string) => Object.keys(RENDERERS).filter((r) => !lives(body, r));
const ALL = Object.keys(RENDERERS);

describe('#6148', () => {
  it('keeps the following anchor in every reader', () => {
    const body = '<!\n\n<textarea\nfoo>\n<div>text</div>';
    expect(losers(body)).toEqual(ALL);
    const out = escapeUnterminatedHtml(body);
    expect(out).toContain('&lt;textarea');
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it.each([
    '<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>',
    '<!\r\n \n  <textarea\r\nfoo>\n<div>text\r\nmore</div>',
  ])('keeps the following anchor with CRLF line endings: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    const out = escapeUnterminatedHtml(body);
    expect(out).toContain('&lt;textarea');
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it.each([
    '<!\n \n<textarea\nfoo="x">\n<div>x</div>',
    '<!\n\n  <textarea\nfoo>\n<div></div>',
  ])('keeps the anchor with a blank-line and plain-div variation: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    expect(losers(escapeUnterminatedHtml(body))).toEqual([]);
  });

  it.each([
    '<!\n\n<textarea\nfoo>\n<div>text</div>\n</textarea>',
    '```\n<!\n\n<textarea\nfoo>\n<div>text</div>\n```',
    '<!\n\n    <textarea\nfoo>\n<div>text</div>',
  ])('leaves already-safe text byte-for-byte: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });
});

const part6412 = (loc: string, body: string, name: string): DocPart => ({
  loc, body, name, isPlaceholder: false, superseded: false, supersededBy: [], approval: { state: 'NOT_APPROVED' },
});
const document6412 = (body: string) => renderSpecDocument({
  memory: 'synthetic:specs', renderedAt: new Date('2026-11-06T00:00:00Z'), links: new Map(),
  feature: part6412('fx:110', 'Feature body.', 'Feature: F'),
  parts: [part6412('fx:110:a', body, 'Rule: First'), part6412('fx:110:b', 'second body', 'Rule: Second')],
});

describe('#6412: the next part survives a hidden raw-text start', () => {
  it.each([
    ['text after div', '<!\n\n<textarea\nfoo>\n<div>text</div>\n\nmore'],
    ['div attribute', '<!\n\n<textarea\nfoo>\n<div class="a">text</div>'],
    ['hyphen', '<!\n\n<textarea\nfoo>\n<div>a-b</div>'],
    ['non-ASCII', '<!\n\n<textarea\nfoo>\n<div>café</div>'],
    ['combining character', '<!\n\n<textarea\nfoo>\n<div>cafe\u0301</div>'],
    ['paragraph', '<!\n\n<textarea\nfoo>\n<p>text</p>'],
    ['two divs', '<!\n\n<textarea\nfoo>\n<div>a</div>\n<div>b</div>'],
    ['one-line start', '<!\n\n<textarea foo>\n<div>text</div>'],
    ['script start', '<!\n\n<script\nfoo>\n<div>text</div>'],
    ['CRLF before opener', 'text\r\n\r\n<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>'],
    ['single CRLF before opener', 'text\r\n<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>'],
    ['CRLF with trailing text', '<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>\r\n\r\nmore'],
  ])('%s: escapes the start and preserves the next part in all three readers', (_name, body) => {
    const tag = body.includes('<script') ? 'script' : 'textarea';
    const escaped = escapeUnterminatedHtml(body);
    expect(escaped).toContain(`&lt;${tag}`);
    expect(escapeUnterminatedHtml(escaped)).toBe(escaped);
    const doc = document6412(body);
    for (const [name, render] of Object.entries(RENDERERS)) {
      const { document } = parseHTML(`<!doctype html><html><body>${render(doc)}</body></html>`);
      const anchor = document.getElementById('fx-110-b');
      expect(anchor, name).not.toBeNull();
      expect(anchor?.tagName, name).toBe('A');
      expect(anchor?.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template'), name).toBeNull();
      const heading = [...document.querySelectorAll('h2')].find((h) => h.textContent?.includes('Rule: Second [fx:110:b]'));
      expect(heading, name).toBeDefined();
      expect(heading?.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template'), name).toBeNull();
    }
  });

  it('leaves a later closed textarea unchanged', () => {
    const body = '<!\n\n<textarea\nfoo>\n<div>text</div>\n</textarea>';
    expect(escapeUnterminatedHtml(body)).toBe(body);
    const doc = document6412(body);
    for (const [name, render] of Object.entries(RENDERERS)) {
      const { document } = parseHTML(`<!doctype html><html><body>${render(doc)}</body></html>`);
      const anchor = document.getElementById('fx-110-b');
      expect(anchor, name).not.toBeNull();
      expect(anchor?.closest('textarea'), name).toBeNull();
      const heading = [...document.querySelectorAll('h2')].find((h) => h.textContent?.includes('Rule: Second [fx:110:b]'));
      expect(heading, name).toBeDefined();
      expect(heading?.closest('textarea'), name).toBeNull();
    }
  });

  it.each([
    '<!\n\n<textarea\nfoo>\n<div>a\n\n- b</div>',
    '<!\n\n<textarea\nfoo>\n<p>a\n\n- b</p>',
    '<!\n\n<textarea\nfoo>\n<div>text</div>\n\n- item',
    '<!\n\n<textarea\nfoo>\n<div>text</div>\n\n1. item',
    '<!\r\n\r\n<textarea\r\nfoo>\r\n<div>a\r\n\r\n- b</div>',
  ])('leaves a tail that can start a Markdown block as main left it: %j', (body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });

  it.each([
    ['style tail', '<!\n\n<textarea\nfoo>\n<div><style></div>', '<!\n\n<textarea\nfoo>\n<div>&lt;style></div>'],
    ['pre tail', '<!\n\n<textarea\nfoo>\n<div><pre></div>', '<!\n\n<textarea\nfoo>\n<div><pre></div>'],
    ['bare CR in prefix', 'text\r<!\r\n\r\n<textarea\r\nfoo>\r\n<div>text</div>', 'text\r&lt;!\r\n\r\n&lt;textarea\r\nfoo>\r\n<div>text</div>'],
    ['bare CR before a spaced LF', 'a\r \n<!\n\n<textarea\nfoo>\n<div class="a">text</div>', 'a\r \n<!\n\n<textarea\nfoo>\n<div class="a">text</div>'],
    ['no blank line', '<!\n<textarea\nfoo>\n<div>text</div>', '<!\n<textarea\nfoo>\n<div>text</div>'],
    ['unlisted attribute', '<!\n\n<textarea\nfoo>\n<div title="a">text</div>', '<!\n\n<textarea\nfoo>\n<div title="a">text</div>'],
  ])('preserves the main result outside the new case: %s', (_name, body, expected) => {
    expect(escapeUnterminatedHtml(body)).toBe(expected);
  });
});

/**
 * Re-run against a same-directory copy of main's escaper (so its relative imports resolve):
 * git show 19e2be5d37d50de2756df7654d73ffedeadd5aff:src/modules/specs/lib/specDocument/unterminatedHtml.ts > src/modules/specs/lib/specDocument/.baseline6412.ts
 * H_6412_BASELINE="$PWD/src/modules/specs/lib/specDocument/.baseline6412.ts" pnpm test src/modules/specs/lib/specDocument/unterminatedHtml6148.test.ts -t '#6412 differential'
 * Remove the temporary baseline afterwards. The two-part seeded corpus intentionally joins each changed trigger and raw-like end tag to the other contexts.
 */
it.skipIf(!process.env.H_6412_BASELINE)('#6412 differential: no reader regressions or new over-escapes', async () => {
  const baseline = (await import(/* @vite-ignore */ process.env.H_6412_BASELINE!)) as { escapeUnterminatedHtml: (body: string) => string };
  const names = ['textarea', 'script', 'style', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'template', 'pre'];
  const starts = names.flatMap((n) => [`<!\n\n<${n}\nfoo>`, `<!\n\n<${n} foo>`, `<!\r\n\r\n<${n}\r\nfoo>`, `<!\n\n</${n}>`]);
  const prefixes = ['', 'text\n', 'text\r\n\r\n', 'x\r', '> ', '```\n', '<div>\n', '<!', '    ', '<!-- x -->\n'];
  const tails = ['\n<div>text</div>', '\n<div class="a">text</div>', '\n<div>a-b</div>', '\n<div>café</div>', '\n<p>text</p>',
    '\n<div>a</div>\n<div>b</div>', '\n<div>text</div>\n\nmore', ...names.flatMap((n) => [`\n<${n}>`, `\n</${n}>`]),
    '\n<div>text</div>\n</textarea>', '\n<div>text</div>\n```', '\n<div>text</div>\n\n# head',
    '\n<div>a\n\n- b</div>', '\n<p>a\n\n- b</p>', '\n<div>text</div>\n\n- item', '\n<div>text</div>\n\n1. item'];
  let seed = 6412;
  const pick = <T>(a: readonly T[]): T => a[Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * a.length)]!;
  const bodies = [...corpus(6412, 5000, 8, [...ALPHABET, ...starts, ...tails, ...prefixes])];
  for (let i = 0; i < 5000; i += 1) bodies.push(pick(prefixes) + pick(starts) + pick(tails));
  const regressions: string[] = [], overEscapes: string[] = [];
  let changed = 0;
  for (const body of bodies) {
    const before = baseline.escapeUnterminatedHtml(body), after = escapeUnterminatedHtml(body);
    if (before === after) continue;
    changed += 1;
    for (const reader of READERS) if (differentialLives(before, reader) && !differentialLives(after, reader)) regressions.push(`${reader}: ${JSON.stringify(body)}`);
    if (before === body && READERS.every((reader) => differentialLives(body, reader))) overEscapes.push(JSON.stringify(body));
  }
  console.log(`#6412: ${bodies.length} bodies; ${changed} changed; ${regressions.length} regression pairs; ${overEscapes.length} new over-escapes`);
  expect(regressions).toEqual([]);
  expect(overEscapes).toEqual([]);
}, 3_600_000);
