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

describe('#6423 the same shape with another element, text or a line break after the `<pre>`', () => {
  it.each(['<div/<pre><!<script>', '<div/<pre>x<!<style>', '<div/<pre>\n<!<style>', '<DIV/<pre><!<style>', '<p/<pre><!<style>'])('keeps the anchor in every reader: %j', (body) => {
    expect(losers(body)).not.toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6423 where a block does start, or the anchor already holds: nothing moves', () => {
  it.each(['<div/>x<!<style>', '<div /<pre><!<style>', '<div><pre><!<style>', '<div/<pre>', '<div/<pre>x', '<div/<![CDATA[>', '<div/<![CDATA[>x', '<div/<pre>x</pre>'])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
