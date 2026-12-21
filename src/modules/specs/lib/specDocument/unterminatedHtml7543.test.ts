/**
 * #7543 (follow-up of #7474 / #7523, cor:spc:030:02 (b)): three raw-text-start shapes behind a bare `<!` and a blank line that still lose the next part's
 * anchor in every Markdown reader. Each is escaped at the body's end, only where a start is live, and every other body stays byte for byte.
 *  1. `<!\n\n<div<style x<title>`: #7474's items 1 and 3 together. The `<style x<title>` is no tag inline (after `<div`), so the live start is `<title>`.
 *  2. `<!\n\n<style\nx<title>`: a type 1 tag name that ends the line still opens a block; the paragraph behind it holds a live `<title>`.
 *  3. `<!\n\n<style x\n<title>`: the escaped `<style x` is a paragraph line, and `<title>` on the next one is inline HTML in it.
 * Also here: the test-only pins #7523's BLIND and LOCAL deltas asked for (the read bound, the definition rows, the backslash skip, DEL).
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

const ALL = ['commonmark.js', 'markdown-it', 'marked'];

describe('#7543 the filed shapes: every reader loses the anchor on main and keeps it now', () => {
  it.each([
    // 1. A type 6 name right before an unterminated type 1 start: only `<title>` is live; escaping `<style` alone would not do.
    ['<!\n\n<div<style x<title>', '<!\n\n<div<style x&lt;title>'],
    ['<!\n\n<p<style x<title>', '<!\n\n<p<style x&lt;title>'],
    ['<!\n\n#<a<style x<title>', '<!\n\n#<a<style x&lt;title>'],
    // 2. A type 1 name that ends the line.
    ['<!\n\n<style\nx<title>', '<!\n\n&lt;style\nx&lt;title>'],
    ['<!\n\n<style\n<title>', '<!\n\n&lt;style\n&lt;title>'],
    ['<!\n\n   <style\nx<title>', '<!\n\n   &lt;style\nx&lt;title>'],
    // 3. A type 1 start with attributes, then a start on the next line.
    ['<!\n\n<style x\n<title>', '<!\n\n&lt;style x\n&lt;title>'],
    ['<!\n\n<style x\n<xmp>', '<!\n\n&lt;style x\n&lt;xmp>'],
  ])('%j', (body, written) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it.each([
    ['<!\r\n\r\n<style\r\nx<title>', '<!\r\n\r\n&lt;style\r\nx&lt;title>'],
    ['<!\r\n\r\n<style x\r\n<title>', '<!\r\n\r\n&lt;style x\r\n&lt;title>'],
  ])('a body stored with CRLF line ends keeps them: %j', (body, written) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(out.replace(/\r\n/g, '\n')).toBe(neutraliseBodyEnd(body.replace(/\r\n/g, '\n')));
  });
});

describe('#7543 every start still live at the body\'s end is escaped, not only the first (#6975)', () => {
  it.each([
    ['<!\n\n<div<style x<title><textarea>', '<!\n\n<div<style x&lt;title>&lt;textarea>'],
    ['<!\n\n<div<style x<title> <xmp>', '<!\n\n<div<style x&lt;title> &lt;xmp>'],
    ['<!\n\n<style\nx<title><xmp>', '<!\n\n&lt;style\nx&lt;title>&lt;xmp>'],
    ['<!\n\n<style x\n<title><xmp>', '<!\n\n&lt;style x\n&lt;title>&lt;xmp>'],
  ])('%j', (body, written) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7543 only the body\'s end changes: what comes before it is as written', () => {
  it.each([
    ['one\n\ntwo\n\n<!\n\n<style\nx<title>', 'one\n\ntwo\n\n<!\n\n&lt;style\nx&lt;title>'],
    ['# h\n\ntext\n\n<!\n\n<div<style x<title>', '# h\n\ntext\n\n<!\n\n<div<style x&lt;title>'],
  ])('%j', (body, written) => {
    expect(neutraliseBodyEnd(body)).toBe(written);
    expect(losers(written)).toEqual([]);
  });
});

describe('#7543 where the anchor already holds, or the reading stops: the body stays as written (limits)', () => {
  // A type 1 name with a `<` in its attributes and no live start after it: the anchor holds, so nothing is escaped.
  it.each(['<!\n\n<div<style x<foo>', '<!\n\n<div<style x<b>', '<!\n\nword\n<foo>', '<!\n\nword\n<b>x</b>'])('no live start: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // The reading is bounded to a paragraph of at most four plain lines behind the blank line, and a line that could open another block (a heading, a list
  // item, a quote, a fence, a backtick) is no plain line. These stay as main leaves them: the anchor is lost there, and that is a stated limit (#5968's way).
  it.each([
    '<!\n\nw1\nw2\nw3\nw4\nw5\n<title>',
    '<!\n\n# h\n<title>',
    '<!\n\n- a\n<title>',
    '<!\n\nword `x\n<title>',
  ])('past the reading: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // Without a bare `<!` the paragraph reading does not apply: a blank line and a start on a line of its own were escaped on main already.
  it.each([
    ['a\n\nword\n<title>', 'a\n\nword\n&lt;title>'],
    ['a\n\n> q\n<title>', 'a\n\n> q\n&lt;title>'],
  ])('no bare `<!`: %j', (body, written) => {
    expect(neutraliseBodyEnd(body)).toBe(written);
  });
});

describe('#7543 a paragraph behind the blank line reads as plain text up to the start', () => {
  it.each([
    ['<!\n\nword\n<title>', '<!\n\nword\n&lt;title>'],
    ['<!\n\nword\nmore\n<title>', '<!\n\nword\nmore\n&lt;title>'],
    ['<!\r\n\r\nword\r\n<title>', '<!\r\n\r\nword\r\n&lt;title>'],
    ['<!\n\nword\n  <xmp>', '<!\n\nword\n  &lt;xmp>'],
    ['<!\n\nword\n<style>', '<!\n\nword\n&lt;style>'],
    // #7613 BLIND P3 2: exactly PARAGRAPH_LINES_MAX (4) plain lines are held; the fifth is past the reading (see 'past the reading').
    ['<!\n\nw1\nw2\nw3\nw4\n<title>', '<!\n\nw1\nw2\nw3\nw4\n&lt;title>'],
    ['<!\r\n\r\nw1\r\nw2\r\nw3\r\nw4\r\n<title>', '<!\r\n\r\nw1\r\nw2\r\nw3\r\nw4\r\n&lt;title>'],
    // #7613 BLIND P3 3: a start inside a plain line (the `head` branch), and a line led by an escaped start (`&lt;`, the other alternative of a plain line).
    ['<!\n\nword\nmore <title>', '<!\n\nword\nmore &lt;title>'],
    ['<!\n\nword\n&lt;b <title>', '<!\n\nword\n&lt;b &lt;title>'],
    ['<!\n\n&lt;a\n<title>', '<!\n\n&lt;a\n&lt;title>'],
    ['<!\n\n&lt;a\n&lt;b\n<title>', '<!\n\n&lt;a\n&lt;b\n&lt;title>'],
  ])('%j', (body, written) => {
    expect(losers(body)).toEqual(ALL);
    expect(neutraliseBodyEnd(body)).toBe(written);
    expect(losers(written)).toEqual([]);
  });
});

describe('#7543 the read bound of a fence opener and a definition, at the line exactly 4096 characters from the start and one past (#7523 BLIND P3 2)', () => {
  // The line is read from the start to its end, at most 4096 characters. A line past that is read as no fence and no definition, so the start keeps its escape.
  it.each(['```', '~~~'])('a %s fence line: 4096 characters held as written, 4097 escaped', (fence) => {
    const at = `<!\n\n${fence}<a<style>${'x'.repeat(4089)}`;
    expect(neutraliseBodyEnd(at)).toBe(at);
    const past = `<!\n\n${fence}<a<style>${'x'.repeat(4090)}`;
    expect(neutraliseBodyEnd(past)).toBe(past.replace('<style>', '&lt;style>'));
  });

  it('a definition line: 4096 characters held as written, 4097 escaped', () => {
    const at = `<!\n\n[a]: <style> "${'x'.repeat(4086)}"`;
    expect(losers(at)).toEqual([]);
    expect(neutraliseBodyEnd(at)).toBe(at);
    const past = `<!\n\n[a]: <style> "${'x'.repeat(4087)}"`;
    expect(neutraliseBodyEnd(past)).toBe(past.replace('<style>', '&lt;style>'));
  });
});

describe('#7543 a line that is no definition, in every reader that reads it so (#7523 BLIND P3 3, LOCAL P3)', () => {
  // The readers that lose the anchor on the unescaped line are named per row: a row the readers differ on says which (a control character is text to some).
  it.each([
    ['<!\n\n[a]: <style>x', '<!\n\n[a]: &lt;style>x', ALL],
    ['<!\n\n[a]: /u <style>', '<!\n\n[a]: /u &lt;style>', ALL],
    ['<!\n\n[ ]: <style>', '<!\n\n[ ]: &lt;style>', ALL],
    ['<!\n\n[\t]: <style>', '<!\n\n[\t]: &lt;style>', ALL],
    ['<!\n\n[a]: x(<style>', '<!\n\n[a]: x(&lt;style>', ['commonmark.js', 'markdown-it']],
    ['<!\n\n[a]: x)<style>', '<!\n\n[a]: x)&lt;style>', ['commonmark.js', 'markdown-it']],
    // A `)` before any `(`: the depth goes below zero at once.
    ['<!\n\n[a]: x)(<style>', '<!\n\n[a]: x)(&lt;style>', ['commonmark.js', 'markdown-it']],
    ['<!\n\n[a]: x\u0001<style>', '<!\n\n[a]: x\u0001&lt;style>', ['markdown-it']],
    // DEL (0x7f) is a control character too, and the first one past the C0 range.
    ['<!\n\n[a]: x\u007f<style>', '<!\n\n[a]: x\u007f&lt;style>', ['markdown-it']],
  ])('%j', (body, written, readers) => {
    expect(losers(body)).toEqual(readers);
    expect(neutraliseBodyEnd(body)).toBe(written);
    expect(losers(written)).toEqual([]);
  });

  // A backslash skips the next character in a bare destination: an escaped parenthesis does not count, so the destination is balanced and the line is a definition.
  it.each(['<!\n\n[a]: x\\(<style>', '<!\n\n[a]: x\\)<style>'])('the backslash skip: %j is a definition and stays as written', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
