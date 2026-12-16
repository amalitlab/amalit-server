/**
 * #6733 (a slice of #5288, cor:spc:030:02 (b); follow-up of #6422/#6727): a type 6 name followed by `/` and a name character with no `>` after
 * it (`<div/x<textarea>`) starts no HTML block for any reader, so the line is a paragraph and a raw-text start on it is a live tag. #6727 un-blocked
 * only the complete `<name/word>` tag; these four bodies stay lost because the walk reads the whole line as a block and stops after one escape.
 * The fix escapes or closes only a construct still open at the body's end, including a start that becomes live once an earlier one is escaped
 * (body 1 needs two escapes, body 3 three). Everything else stays byte for byte.
 *
 * A body with a bare CR keeps main's reading: the walk is CR-blind (#5336), and the three bodies below that every reader keeps hold one. The
 * second lost body holds a bare CR too, and stays lost as a stated limit owned by #5336.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

const ALL = ['commonmark.js', 'markdown-it', 'marked'];

describe('#6733 the four lost <div/x bodies', () => {
  it.each([
    ['<div/x<textarea></style></div>```<b><!<script>', '<div/x&lt;textarea></style></div>```<b><!&lt;script>'],
    ['<div/x<script><p><!<script></<script>', '<div/x&lt;script><p><!&lt;script></&lt;script>'],
    ['<div/x<div>> <!----><!<style>', '<div/x<div>> <!----><!&lt;style>'],
  ])('keeps the anchor in every reader, escaping only what is still open: %j', (body, expected) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });

  it('the body with a bare CR stays lost: a stated limit owned by #5336 (the walk is CR-blind)', () => {
    const body = '<div/x\r<script></b>?><!x';
    expect(losers(body)).toEqual(ALL);
    expect(losers(neutraliseBodyEnd(body))).toEqual(ALL);
  });
});

describe('#6733 bodies every reader keeps are never rewritten', () => {
  it.each(['<div/x<a </textarea>=\r<div>    <!<textarea>', '<div/x\r<?</b><?>', '<div/x<!--](</xmp>\\</div>\r    '])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6733 a construct that is already closed stays byte for byte', () => {
  it.each([
    ['<div/x<textarea>a</textarea> <!<script>', '<div/x<textarea>a</textarea> <!&lt;script>'],
    ['<div/x<script>a</script>\n<!<style>', '<div/x<script>a</script>\n<!&lt;style>'],
  ])('only the start still open at the end is written as a reference: %j', (body, expected) => {
    expect(neutraliseBodyEnd(body)).toBe(expected);
    expect(losers(neutraliseBodyEnd(body))).toEqual([]);
  });
});

describe('#6733 a CRLF body is an ordinary LF body: only a bare CR keeps main\'s reading', () => {
  it('repairs the shape with CRLF line ends', () => {
    const body = '<div/x<textarea>\r\n</style></div>\r\n<!<script>';
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('<div/x&lt;textarea>\r\n</style></div>\r\n<!&lt;script>');
    expect(losers(out)).toEqual([]);
  });
});
