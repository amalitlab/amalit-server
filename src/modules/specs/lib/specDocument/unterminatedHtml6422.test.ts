/** #6422: `<div/e>` is no HTML block start for any reader (a type 6 start needs a blank, `>`, `/>` or the line's end after the name), so a `<!<script>` after it is a live tag. */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

const ALL = ['commonmark.js', 'markdown-it', 'marked'];

describe('#6422', () => {
  it.each(['<div/e><!<script>', '<div/e></<script>', '<div/x><!<script>', '<div/e><x><!<script>', '<div/e>\n<!<script>'])('keeps the anchor in every reader: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it.each(['<p/e><!<script>', '<table/e><!<script>', '<DIV/E><!<script>', '<div/1><!<script>', 'x\n<div/e><!<script>', '<div/e>\n\n<!<script>'])('the same for another block name, case, digit or paragraph above: %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
  it('only the raw-text start\'s `<` is written as a character reference', () => {
    expect(neutraliseBodyEnd('<div/e><!<script>')).toBe('<div/e><!&lt;script>');
  });
});

describe('#6422 where a block does start, or main already keeps the anchor: nothing moves', () => {
  it.each(['<div/>x<!<script>', '<div /e><!<script>', '<div><!<script>', '    <div/e><!<script>'])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
  it.each(['<div/ e><!<script>', '</div/e><!<script>', '<div/e>\r<!<script>'])('a shape outside this class is left as main has it (still lost): %j', (body) => {
    expect(losers(body)).toEqual(ALL);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6422 blind seat (#6727): a body every reader keeps is never rewritten', () => {
  // The tag does not end with a `>` on its line (a bare CR, a `<`, a comment opener), so no reader reads `<div/e>` as text: main's reading holds, byte for byte.
  it.each(['<div/x<a </textarea>=\r<div>    <!<textarea>', '<div/x\r<?</b><?>', '<div/x<!--](</xmp>\\</div>\r    '])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#6422 blind and local seats (#6727, third head): main\'s output is kept where it already holds the anchor', () => {
  it.each([
    ['<div/x>\r<div>\\<title', '<div/x>\r<div>\\&lt;title'],
    ['<div/x>\r<p>\\<noscript', '<div/x>\r<p>\\&lt;noscript'],
    ['<div/word><?></<style><?>', '<div/word><?></<style><?>'],
  ])('exactly main\'s output, anchor kept in every reader: %j', (body, mainOut) => {
    expect(neutraliseBodyEnd(body)).toBe(mainOut);
    expect(losers(mainOut)).toEqual([]);
  });
});

describe('#6422 local and blind seats (#6727, fourth head): a second hidden start or a hiding element means main\'s reading', () => {
  it.each([
    ['<div/x><!<title><!<script><plaintext></title>', '<div/x><!<title><!<script>&lt;plaintext></title>'],
    ['<div/x><!<script><!<title><textarea </script>', '<div/x><!<script><!<title>&lt;textarea </script>'],
    ['<DIV/1><!<style><!<script></style>', '<DIV/1><!<style><!<script></style>'],
    ['<div/x></<style>](</style>', '<div/x></<style>](</style>'],
  ])('exactly main\'s output, anchor kept in every reader: %j', (body, mainOut) => {
    expect(neutraliseBodyEnd(body)).toBe(mainOut);
    expect(losers(mainOut)).toEqual([]);
  });
  it('a trailing text after the one hidden start is still repaired', () => {
    expect(neutraliseBodyEnd('<div/e><!<script>x\ny')).toBe('<div/e><!&lt;script>x\ny');
  });
});
