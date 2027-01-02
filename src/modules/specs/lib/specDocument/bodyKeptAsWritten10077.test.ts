/**
 * #10077 (cor:spc:030:02 (b); bar: Victor's ruling, #9846 comment 8294230204): the end-of-body pass leaves byte for byte a body whose anchor every reader keeps as written.
 * Bodies 7 and 9 of the seeded set were rewritten by the pass (`<` written as `&lt;`) and every reader lost the anchor after it:
 *
 *  - body 9 (`<div/<!<textarea>…</textarea>`): a raw-text start right behind a bogus `<!` (and a line-head `<div/`) is live to every reader, and its own end tag ends the body.
 *    The pass read the tags inside the element (an `<iframe>`) as a browser reads the raw string, where an unterminated one swallows that end tag, and escaped the textarea and the
 *    iframe: the `<script>` that sat in the textarea's text was live, and nothing closed it.
 *  - body 7 (`\r<?\r<![CDATA[\n<textarea>…<template>`): a processing instruction that opens the body and that no `?>` closes is one block to the end of the text in every reader, and a
 *    browser ends it at its first `>`. The pass escaped the PI, which made the rest text, where the `<template>` the PI had hidden was live.
 *
 * Each construct is pinned as unchanged in the four line-end variants of the seeded set, each reader asserted on its own, with the reference copy agreeing and a second run changing
 * nothing; then each edge of the two rules, with the output main gives.
 */
import { describe, expect, it } from 'vitest';
import { READERS, lives, losers } from '../../test/specDocumentDifferential.js';
import * as reference from '../../test/bodyEndReference.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

/** The four line-end variants of the seeded set: as generated, plus a final `\n`, every line end as CRLF (a bare CR kept), and that plus a final `\r\n`. */
const variants = (b: string): string[] => [b, `${b}\n`, b.replace(/\r?\n/g, '\r\n'), `${b.replace(/\r?\n/g, '\r\n')}\r\n`];

const BODY_9 = '<div/<!<textarea><!<script></pre>```<iframe></pre></textarea>';
const BODY_7 = '\r<?\r<![CDATA[\n<textarea></pre><!-[<template>';

describe('#10077 bodies 7 and 9: kept as written', () => {
  it.each([['9 (2:13245)', BODY_9], ['7 (2:5043)', BODY_7]])('body %s comes out as its own input in every line-end variant', (_label, body) => {
    for (const x of variants(body)) {
      for (const reader of READERS) expect(lives(x, reader), `${reader} loses the anchor as written: ${JSON.stringify(x)}`).toBe(true);
      expect(neutraliseBodyEnd(x)).toBe(x);
      expect(reference.neutraliseBodyEnd(x, () => {})).toBe(x);
      for (const reader of READERS) expect(lives(neutraliseBodyEnd(x), reader), `${reader} loses the anchor after the pass`).toBe(true);
    }
  });
});

describe('#10077 a live raw-text start behind a bogus comment, closed by the end tag that ends the body', () => {
  // [body, the pass's output]. Main escapes the textarea and the iframe in the second to the sixth row, and is the same as this in the first.
  const rows: Array<[string, string]> = [
    ['<div/<!<textarea>x</textarea>', '<div/<!<textarea>x</textarea>'],
    ['<div/<!<textarea><iframe></textarea>', '<div/<!<textarea><iframe></textarea>'],
    ['<!<textarea><iframe></textarea>', '<!<textarea><iframe></textarea>'],
    ['</<textarea><iframe></textarea>', '</<textarea><iframe></textarea>'],
    ['x <!<textarea><iframe></textarea>', 'x <!<textarea><iframe></textarea>'],
    ['x\n\n<div/<!<textarea><iframe></textarea>', 'x\n\n<div/<!<textarea><iframe></textarea>'],
    // Edges: text after the end tag, a line end inside the element, a bare CR, a `<` between the comment and the start (a declaration), a line-head `<div/` behind a CR.
    ['<div/<!<textarea>x</textarea>y', '<div/<!<textarea>x</textarea>y'],
    ['<div/<!<textarea>x\n</textarea>', '<div/<!<textarea>x\n</textarea>'],
    ['<div/<!<textarea>x</textarea>\r', '<div/<!<textarea>x</textarea>\r'],
    ['<div/<!x<textarea><title>/></textarea>', '<div/<!x&lt;textarea>&lt;title>/></textarea>'],
    ['\r<div/<!<textarea><iframe></textarea>', '\r<div/<!&lt;textarea>&lt;iframe></textarea>'],
    ['<div/<!<textarea><iframe>\n</textarea>', '<div/<!&lt;textarea>&lt;iframe>\n</textarea>'],
    ['<div/<!<textarea><iframe>\r\n</textarea>', '<div/<!&lt;textarea>&lt;iframe>\r\n</textarea>'],
  ];
  it.each(rows)('%j', (body, output) => {
    expect(neutraliseBodyEnd(body)).toBe(output);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(output);
    expect(neutraliseBodyEnd(output)).toBe(output); // a second run changes nothing
    expect(losers(output)).toEqual([]);
  });

  it('text after the end tag keeps the reading of the raw string: the iframe is escaped there, as on main', () => {
    // The end tag is not the end of the body, so the raw reading of the tags inside the element still decides what follows it.
    const body = '<div/<!<textarea><iframe></textarea><b>';
    const out = neutraliseBodyEnd(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(out);
  });
});

describe('#10077 a processing instruction no `?>` closes, at the head of the body', () => {
  const rows: Array<[string, string]> = [
    ['<?\n<textarea>', '<?\n<textarea>'],
    ['<?\n<script>\n\n<?\n<textarea>', '<?\n<script>\n\n<?\n<textarea>'],
    ['\r<?\r<![CDATA[\n<textarea></pre><!-[<template>', '\r<?\r<![CDATA[\n<textarea></pre><!-[<template>'],
    // The block hides the `<textarea>`, which a browser reads as part of the PI's bogus comment; the `<template>` after the PI's `>` is the body's own and is escaped.
    ['<?\n<textarea><template>', '<?\n<textarea>&lt;template>'],
    ['  <?\n<textarea><template>', '  <?\n<textarea>&lt;template>'],
    ['<?\n<textarea>\n\n<?\n<textarea><template>', '<?\n<textarea>\n\n<?\n<textarea>&lt;template>'],
    // Not at the head of the body: a paragraph above, a block quote, four spaces of indent (indented code), a later `<!>` or `<!->` (linkedom reads those another way), a PI closed by a `?>` (or with a `>` before its `?>`): main's reading.
    ['a\n<?\n<textarea><template>', 'a\n&lt;?\n&lt;textarea>&lt;template>'],
    ['> <?\n<textarea><template>', '> &lt;?\n&lt;textarea>&lt;template>'],
    ['    <?\n<textarea><template>', '    <?\n&lt;textarea>&lt;template>'],
    ['<?\n<textarea><!>', '&lt;?\n&lt;textarea><!>'],
    ['<?\n<textarea><!->', '&lt;?\n&lt;textarea><!->'],
    ['<? ?>\n<textarea>', '<? ?>\n&lt;textarea>'],
    ['<?a>\n<textarea> ?>', '&lt;?a>\n&lt;textarea> ?>'],
    ['<?a>b?>\n<template>', '&lt;?a>b?>\n&lt;template>'],
    ['<?x>\n<template> ?>', '&lt;?x>\n&lt;template> ?>'],
    // The indent: at most three spaces, none of them a tab, on the PI's line (after a bare CR as after an LF).
    ['\r   <?\n\n<![CDATA[<!<textarea>', '\r   <?\n\n<![CDATA[<!<textarea>'],
    ['\r    <?\n\n<![CDATA[<!<textarea>', '\r    &lt;?\n\n&lt;![CDATA[<!&lt;textarea>'],
    ['\t<?\n\n<![CDATA[<!<textarea>', '\t<?\n\n&lt;![CDATA[<!&lt;textarea>'],
  ];
  it.each(rows)('%j', (body, output) => {
    expect(neutraliseBodyEnd(body)).toBe(output);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(output);
    expect(neutraliseBodyEnd(output)).toBe(output);
    expect(losers(output)).toEqual([]);
  });
});

describe('#10077 a tab before the PI: main\'s reading', () => {
  // A tab is indented code to the readers, so it is no head of the body. The body loses the anchor as written and after the pass on main too (a stated limit, #5336); the pass gives main's output.
  it('\r\t<?\r<![CDATA[\n<textarea></pre><!-[<template>', () => {
    const body = '\r\t<?\r<![CDATA[\n<textarea></pre><!-[<template>';
    const out = '\r\t&lt;?\r&lt;![CDATA[\n&lt;textarea></pre><!-[<template>';
    expect(neutraliseBodyEnd(body)).toBe(out);
    expect(reference.neutraliseBodyEnd(body, () => {})).toBe(out);
  });
});
