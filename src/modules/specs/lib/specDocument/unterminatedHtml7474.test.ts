/**
 * #7474 (follow-up of #7289): the raw-text starts behind a bare `<!` and a blank line that #7467 left: a type 6 name right before the start
 * (`<div<style>`), a CRLF blank line, and an unterminated type 1 start at the line head (`<style x<title>`). The start is escaped at the body's
 * end (cor:spc:030:02 (b)) and the other bodies stay byte for byte: a fence opener and a link reference definition are left as written, and a
 * body stored with CRLF line ends keeps them everywhere but at the escape.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

const ALL = ['commonmark.js', 'markdown-it', 'marked'];

describe('#7474 the filed shapes: every reader loses the anchor on main and keeps it now', () => {
  it.each([
    // 1. A type 6 (or type 1: `pre`) name right before the start: the line is a paragraph, `<style>` is inline.
    ['<!\n\n<div<style>', '<!\n\n<div&lt;style>'],
    ['<!\n\n<p<style>', '<!\n\n<p&lt;style>'],
    ['<!\n\n<pre<style>', '<!\n\n<pre&lt;style>'],
    // 2. A CRLF blank line.
    ['<!\r\n\r\n#<a<style>', '<!\r\n\r\n#<a&lt;style>'],
    ['<!\r\n \r\n#<a<style>', '<!\r\n \r\n#<a&lt;style>'],
    // 3. An unterminated type 1 start at the line head, with a `<` in its attributes: no inline tag, but a block.
    ['<!\n\n<style x<title>', '<!\n\n&lt;style x&lt;title>'],
    ['<!\n\n<style x<style>', '<!\n\n&lt;style x&lt;style>'],
    ['<!\n\n   <style x<a>', '<!\n\n   &lt;style x<a>'],
  ])('%j', (body, written) => {
    expect(losers(body)).toEqual(ALL);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#7474 a body with CRLF line ends keeps them: only the start is escaped', () => {
  it('the escape is the only change, and the CRLF body reads as its LF form does', () => {
    const body = 'one\r\n\r\ntwo\r\n\r\n<!\r\n\r\n#<a<style>';
    const out = neutraliseBodyEnd(body);
    expect(out).toBe('one\r\n\r\ntwo\r\n\r\n<!\r\n\r\n#<a&lt;style>');
    expect(out.replace('&lt;', '<')).toBe(body);
    expect(losers(out)).toEqual([]);
    // The LF form of the body is escaped the same way: the CRLF form is that, with its line ends kept.
    expect(out.replace(/\r\n/g, '\n')).toBe(neutraliseBodyEnd(body.replace(/\r\n/g, '\n')));
  });

  it('a bare CR still leaves the start unescaped, as on main (#6022)', () => {
    const body = '<!\r\r#<a<style>';
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#7474 where the anchor already holds, or an escape would move nothing: the body stays as written', () => {
  // A link reference definition (CommonMark 4.7): the start is the destination, or part of it. Every reader keeps the anchor.
  it.each([
    '<!\n\n[a]: <style>',
    '<!\n\n[a]:<style>',
    '<!\n\n [a]: <style>',
    '<!\n\n[a]: x<style>',
    '<!\n\n[a]: <style x>',
    '<!\n\n[a]: <style> "t"',
    '<!\n\n[a]: (x)<style>',
  ])('a definition stays as written and keeps the anchor: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // A fence opener: the start is in the info string and so no markup. The readers lose the anchor to the fence itself, which is #5288's.
  it.each(['<!\n\n```<a<style>', '<!\n\n~~~<a<style>', '<!\n\n   ``` x<a<style>'])('a fence opener stays as written: %j', (body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  // A line that is no definition keeps its escape: the start is live in every reader (#7523 BLIND P2: a blank label, an unbalanced bare destination, a control character).
  it.each([
    ['<!\n\n[a]: <style>x', '<!\n\n[a]: &lt;style>x'],
    ['<!\n\n[a]: /u <style>', '<!\n\n[a]: /u &lt;style>'],
    ['<!\n\n[ ]: <style>', '<!\n\n[ ]: &lt;style>'],
    ['<!\n\n[\t]: <style>', '<!\n\n[\t]: &lt;style>'],
    ['<!\n\n[a]: x(<style>', '<!\n\n[a]: x(&lt;style>'],
    ['<!\n\n[a]: x)<style>', '<!\n\n[a]: x)&lt;style>'],
    ['<!\n\n[a]: x\u0001<style>', '<!\n\n[a]: x\u0001&lt;style>'],
  ])('no definition, so it keeps its escape: %j', (body, written) => {
    expect(losers(body)).not.toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(written);
    expect(losers(written)).toEqual([]);
  });

  it('a line past the read bound is read as no definition: the start keeps its escape (#5369)', () => {
    const body = `<!\n\n[a]: <style>${' '.repeat(5000)}y`;
    expect(losers(body)).not.toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(body.replace('<style>', '&lt;style>'));
    expect(losers(out)).toEqual([]);
  });
});

describe('#7474 a type 6 name followed by `/>` opens a block: the start is raw in it', () => {
  // (`BLOCK6_LINE_CUT` needs a blank or `>` after a name; `/>` is `opensHtmlBlock`'s alone, pinned here through the whole pass.) `opensHtmlBlock` takes `<div/>` for a type 6 opener (CommonMark 4.6); a block head behind a list marker or an indent counts too (#7467 BLIND delta, P3).
  it.each([
    ['<!\n\n<div/><style>', '<!\n\n<div/>&lt;style>'],
    ['<!\n\n * <div/><style>', '<!\n\n * <div/>&lt;style>'],
    ['<!\n\n  <p/><style>', '<!\n\n  <p/>&lt;style>'],
  ])('%j', (body, written) => {
    expect(neutraliseBodyEnd(body)).toBe(written);
    expect(losers(written)).toEqual([]);
  });
});

describe('#7474 the guards of the new readings, each pinned by an exact output (#7523 LOCAL P3)', () => {
  it.each([
    // `type1Head` is for a type 1 name only: another name with a `<` in its attributes is escaped at the inner start, not at the tag.
    ['<!\n\n<b x<title>', '<!\n\n<b x&lt;title>'],
    ['<!\n\n<em x<style>', '<!\n\n<em x&lt;style>'],
    // A backtick fence whose info string holds a backtick is no fence: the start is live.
    ['<!\n\n```a`<style>', '<!\n\n```a`&lt;style>'],
    ['<!\n\n``` a`b<style>', '<!\n\n``` a`b&lt;style>'],
    // Without a bare `<!` the reading behind a blank line is the one main has: a start inside the line is escaped.
    ['a\n\n#<a<style>', 'a\n\n#&lt;a&lt;style>'],
    ['a\n\n[a]: <style>', 'a\n\n[a]: &lt;style>'],
  ])('%j', (body, written) => {
    expect(neutraliseBodyEnd(body)).toBe(written);
    expect(losers(written)).toEqual([]);
  });
});
