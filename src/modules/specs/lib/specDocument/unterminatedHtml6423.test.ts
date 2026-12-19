/**
 * #6423: `<div/` with a `<` straight after the slash (`<div/<pre>`, `<div/<![CDATA[>`) is no HTML block start for any reader (a type 6 start needs a
 * blank, `>`, `/>` or the line's end after the name), so the line is a paragraph and a `<!<style>` after it is text plus a live raw-text start.
 * The fix is #6733's rule for exactly these two openers: no block starts, and the walk escapes each raw-text start that is live. Only a body that also holds a hidden `<!<name>` or `</<name>` start is touched (a fuzz of 12 seeds x 12,000 bodies changes 3, all lost on main).
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#6423 the four bodies of the issue', () => {
  it.each([
    ['<div/<pre><!<style>', ['commonmark.js', 'markdown-it'], '<div/<pre><!&lt;style>'],
    ['<div/<pre></<style>', ['commonmark.js', 'markdown-it'], '<div/<pre></&lt;style>'],
    ['<div/<pre><!<title>', ['commonmark.js', 'markdown-it'], '<div/<pre><!&lt;title>'],
    ['<div/<![CDATA[><!x<!<script>', ['markdown-it', 'marked'], '<div/&lt;![CDATA[><!x<!&lt;script>'],
  ])('loses the anchor on main, keeps it in every reader now: %j', (body, lost, written) => {
    expect(losers(body)).toEqual(lost);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6423 the same shape with another element, case, text, a line break, a CDATA opener with an end start, or the `&lt;` form: exact output, anchor kept', () => {
  it.each([
    ['<div/<pre><!<script>', '<div/<pre><!&lt;script>'],
    ['<div/<pre>x<!<style>', '<div/<pre>x<!&lt;style>'],
    ['<div/<pre>\n<!<style>', '<div/<pre>\n<!&lt;style>'],
    ['<div/<pre>\n\n<!<style>', '<div/<pre>\n\n<!&lt;style>'],
    ['x\n<div/<pre><!<style>', 'x\n<div/<pre><!&lt;style>'],
    ['<DIV/<PRE><!<style>', '<DIV/<PRE><!&lt;style>'],
    ['<p/<pre><!<style>', '<p/<pre><!&lt;style>'],
    ['<div/<![CDATA[></<style>', '<div/&lt;![CDATA[></&lt;style>'],
    ['<div/<![CDATA[><!<style>', '<div/&lt;![CDATA[><!&lt;style>'],
    ['<div/<pre>\r\n<!<style>', null],
  ])('%j', (body, written) => {
    expect(losers(body)).not.toEqual([]);
    const out = neutraliseBodyEnd(body);
    if (written !== null) expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it('the `&lt;` form an earlier pass wrote is read as the same shape and kept', () => {
    for (const out of ['<div/&lt;![CDATA[><!x<!&lt;script>', '<div/<pre><!&lt;style>']) {
      expect(losers(out)).toEqual([]);
      expect(neutraliseBodyEnd(out)).toBe(out);
    }
  });
});

describe('#6423 stated limits: main\'s reading is kept byte for byte', () => {
  it.each([
    ['a bare CR in the body (the walk is CR-blind, #5336, as for #6733)', '<div/<pre><!<style>\r'],
    ['an end tag, which starts no hiding here', '</div/<pre><!<style>'],
    ['a lower-case CDATA opener, which CommonMark does not read as one', '<div/<![cdata[><!x<!<script>'],
  ])('%s', (_why, body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6423 a body without a hidden start after the opener is never rewritten, and costs one scan', () => {
  it.each(['<div/<pre><!x>', '<div/<![CDATA[>x', '<div/<pre>\n<div/<![CDATA[>'])('stays as written: %j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it('many such lines take no quadratic time', () => {
    const body = '<div/<pre>\n'.repeat(60000);
    const t0 = Date.now();
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe('#6423 where a block does start, or the anchor already holds: nothing moves', () => {
  it.each(['<div/>x<!<style>', '<div /<pre><!<style>', '<div><pre><!<style>', '<div/<pre>', '<div/<pre>x', '<div/<![CDATA[>', '<div/<![CDATA[>x', '<div/<pre>x</pre>'])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
