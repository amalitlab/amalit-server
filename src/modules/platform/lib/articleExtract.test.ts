/**
 * #457 — Readability-over-linkedom extraction (real libraries, no mocks):
 * pins that the approved dependency pair actually works together, that an
 * article page extracts with its title, and that junk input degrades to
 * null (whole-page fallback) instead of throwing.
 */

import { afterEach, beforeEach, describe, it, expect, vi, type MockInstance } from 'vitest';
import { ARTICLE_EXTRACT_MAX_RUNNING, ARTICLE_EXTRACT_MAX_WAITING, extractArticle } from './articleExtract.js';
import { readArticle } from './articleExtractChild.js';

const started = vi.hoisted(() => [] as import('node:child_process').ChildProcess[]);
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    fork: (...args: Parameters<typeof real.fork>) => {
      const child = real.fork(...args);
      started.push(child);
      return child;
    },
  };
});

const PARAGRAPH =
  'The platform message bus carries versioned dot-delimited subjects owned by the server. ' +
  'Delivery is at least once, so every handler claims its work atomically before acting. ';

const ARTICLE_HTML = `<!doctype html>
<html>
  <head><title>Bus Design Notes</title></head>
  <body>
    <nav><a href="/">Home</a><a href="/about">About</a></nav>
    <article>
      <h1>Bus Design Notes</h1>
      <p>${PARAGRAPH.repeat(6)}</p>
      <p>${PARAGRAPH.repeat(6)}</p>
    </article>
    <footer>© 2026 Example</footer>
  </body>
</html>`;

describe('extractArticle', () => {
  it('extracts the main article with its title', async () => {
    const out = await extractArticle(ARTICLE_HTML, 'https://example.com/bus-notes');
    expect(out).not.toBeNull();
    expect(out!.title).toBe('Bus Design Notes');
    expect(out!.contentHtml).toContain('claims its work atomically');
    // Chrome is stripped by Readability.
    expect(out!.contentHtml).not.toContain('About');
  });

  it('returns null for junk input instead of throwing', async () => {
    expect(await extractArticle('', 'https://example.com/')).toBeNull();
    expect(await extractArticle('<div>hi</div>', 'https://example.com/')).toBeNull();
  });
});

// hadron-internal#160: the extraction runs in a child process with a time limit, a heap limit and a cap on how many run.
describe('extractArticle: the child process', () => {
  const page = (body: string, head = '<title>Notes</title>'): string => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
  const URL = 'https://example.com/docs/page';
  /** Not finished within the limits used here. */
  const LARGE_STRUCTURE = page(`${'<div>'.repeat(3_000)}x${'</div>'.repeat(3_000)}`);
  const large = (timeLimitMs: number) => extractArticle(LARGE_STRUCTURE, URL, { timeLimitMs });
  const alive = () => started.filter((child) => child.exitCode === null && child.signalCode === null).length;

  let warn: MockInstance<typeof console.warn>;
  const reasons = () => warn.mock.calls.map(([line]) => String(line).split('whole page: ')[1]);
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('answers what the extraction answers in this process, for ordinary pages', async () => {
    const pages = {
      article: ARTICLE_HTML,
      relativeLinks: page(`<main><h1>Links</h1><p>${PARAGRAPH.repeat(5)}<a href="../a?b=1">next</a> <img src="i.png" alt="i"></p></main>`),
      ownBase: page(`<article><p>${PARAGRAPH.repeat(6)}<a href="x">x</a></p></article>`, '<base href="https://other.example/d/"><title>B</title>'),
      tableAndList: page(`<article><h2>T</h2><p>${PARAGRAPH.repeat(5)}</p><table><tr><th>a</th></tr><tr><td>1</td></tr></table><ul><li>é</li><li>漢字 🚌</li></ul></article>`),
      layoutWrappers: page(`${'<div>'.repeat(40)}<article><p>${PARAGRAPH.repeat(8)}</p></article>${'</div>'.repeat(40)}`),
      unclosed: page(`<div><article><p>${PARAGRAPH.repeat(6)}<p>${PARAGRAPH.repeat(6)}`),
      noArticle: page('<div>hi</div>'),
      notHtml: 'plain text',
    };
    const answers = await Promise.all(Object.entries(pages).map(async ([name, html]) => [name, await extractArticle(html, URL, { timeLimitMs: 60_000 })]));
    expect(Object.fromEntries(answers)).toEqual(Object.fromEntries(Object.entries(pages).map(([name, html]) => [name, readArticle(html, URL)])));
    expect(readArticle(pages.layoutWrappers, URL)?.contentHtml).toContain('claims its work atomically');
    expect(warn).not.toHaveBeenCalled();
  }, 70_000);

  it('answers null at the time limit, and the child has ended by then', async () => {
    started.length = 0;
    expect(await large(1_000)).toBeNull();
    expect(started).toHaveLength(1);
    expect(alive()).toBe(0);
    expect(reasons()).toEqual(['time limit reached']);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('example.com');
  }, 30_000);

  it('answers null when the child runs out of memory, and this process goes on', async () => {
    expect(await extractArticle(page('<b a b c d e f g h></b>'.repeat(60_000)), URL, { timeLimitMs: 60_000, heapLimitMb: 24 })).toBeNull();
    expect(reasons()).toEqual([expect.stringMatching(/^the child ended early \((SIGABRT|SIGTRAP|SIGILL|code 13\d)\)$/)]);
    expect((await extractArticle(ARTICLE_HTML, URL, { timeLimitMs: 60_000 }))?.title).toBe('Bus Design Notes');
  }, 70_000);

  it('runs no more than the cap at once; a waiter that gave up does not keep a slot', async () => {
    const fill = (timeLimitMs: number) => Array.from({ length: ARTICLE_EXTRACT_MAX_RUNNING }, () => large(timeLimitMs));
    for (let round = 0; round < 2; round++) {
      warn.mockClear();
      const busy = fill(1_500);
      expect(await extractArticle(ARTICLE_HTML, URL, { timeLimitMs: 200 })).toBeNull();
      await Promise.all(busy);
      // Had a slot been lost in round 1, one of round 2's long pages would have found none.
      expect(reasons()).toEqual(['no slot came free', ...busy.map(() => 'time limit reached')]);
    }
  }, 30_000);

  it('hands a slot given back to a waiter, and refuses one waiter too many at once', async () => {
    const busy = Array.from({ length: ARTICLE_EXTRACT_MAX_RUNNING }, () => large(1_000));
    const waiters = Array.from({ length: ARTICLE_EXTRACT_MAX_WAITING }, () => extractArticle(ARTICLE_HTML, URL, { timeLimitMs: 60_000 }));
    expect(await extractArticle(ARTICLE_HTML, URL, { timeLimitMs: 60_000 })).toBeNull();
    expect(reasons()).toEqual(['too many imports are waiting']);
    expect((await Promise.all(waiters)).map((article) => article?.title)).toEqual(waiters.map(() => 'Bus Design Notes'));
    await Promise.all(busy);
  }, 70_000);
});
