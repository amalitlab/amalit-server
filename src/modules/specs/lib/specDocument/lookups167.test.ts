/**
 * hadron-internal#167 — `Lookups` on its own: each question gives what a fresh search gives, whatever order it is asked in, and a pattern that
 * is not global is refused. `bodyEndLookups153.test.ts` holds the pass-level comparison.
 */
import { describe, expect, it } from 'vitest';
import { Lookups, type LookupMeter } from './lookups.js';

describe('index', () => {
  it('searches from the found place, from before it, and finds none', () => {
    const look = new Lookups('a>b>c');
    expect(look.index('>', 0)).toBe(1);
    expect(look.index('>', 1)).toBe(1);
    expect(look.index('>', 2)).toBe(3);
    expect(look.index('>', 0)).toBe(1);
    expect(look.index('>', 4)).toBe(-1);
    expect(look.index('>', 5)).toBe(-1);
  });
  it('keeps one answer per caller, so far-apart callers do not drop each other', () => {
    const meter: LookupMeter = { chars: 0 };
    const look = new Lookups(`${'x'.repeat(100)}>${'y'.repeat(100)}>`, meter);
    expect(look.index('>', 0, 'a')).toBe(100);
    expect(look.index('>', 101, 'b')).toBe(201);
    const read = meter.chars;
    expect(look.index('>', 0, 'a')).toBe(100);
    expect(look.index('>', 101, 'b')).toBe(201);
    expect(meter.chars).toBe(read);
  });
});

describe('match and next', () => {
  it('match gives the first match from a place, with its end, and the next one from a later place', () => {
    const meter: LookupMeter = { chars: 0 };
    const look = new Lookups('ab</x>cd</y>', meter);
    expect(look.match('end', /<\/\w>/g, 0)).toMatchObject({ at: 2, end: 6 });
    const read = meter.chars;
    expect(look.match('end', /<\/\w>/g, 3)).toMatchObject({ at: 8, end: 12 });
    expect(meter.chars).toBeGreaterThan(read);
    expect(look.match('end', /<\/\w>/g, 13)).toMatchObject({ at: -1, end: -1 });
  });
  it('next finds every match once, in any order of questions', () => {
    const meter: LookupMeter = { chars: 0 };
    const look = new Lookups('a<b<c<', meter);
    expect(look.next('<', /</g, 4)).toEqual({ at: 5, end: 6 });
    expect(look.next('<', /</g, 0)).toEqual({ at: 1, end: 2 });
    expect(look.next('<', /</g, 6)).toEqual({ at: -1, end: -1 });
    expect(meter.chars).toBe(6);
  });
  it('next finds matches of more than one character, with their ends', () => {
    const look = new Lookups('a</b>c</d>');
    expect(look.next('end', /<\/\w>/g, 0)).toEqual({ at: 1, end: 5 });
    expect(look.next('end', /<\/\w>/g, 2)).toEqual({ at: 6, end: 10 });
    expect(look.next('end', /<\/\w>/g, 7)).toEqual({ at: -1, end: -1 });
  });
  it('next keeps two patterns under one key apart', () => {
    const look = new Lookups('a<b>');
    expect(look.next('k', /</g, 0).at).toBe(1);
    expect(look.next('k', />/g, 0).at).toBe(3);
  });
  it('refuses a pattern that is not global', () => {
    const look = new Lookups('a<b');
    expect(() => look.match('k', /</, 0)).toThrow(TypeError);
    expect(() => look.next('k', /</, 0)).toThrow(TypeError);
  });
});

describe('tagEnd', () => {
  it('ends a tag at its first bracket outside a quoted value', () => {
    expect(new Lookups('<a x=">" y>z').tagEnd(1)).toBe(11);
    expect(new Lookups('<a x=1 y>z').tagEnd(1)).toBe(9);
  });
  it('gives -1 for a tag that never ends, and for an unclosed value', () => {
    expect(new Lookups('<a x=1 y').tagEnd(1)).toBe(-1);
    expect(new Lookups('<a x=">').tagEnd(1)).toBe(-1);
  });
  it('joins a walk that reaches an offset an earlier walk read: both end at one place', () => {
    const look = new Lookups('<a <b c>d');
    expect(look.tagEnd(1)).toBe(8);
    expect(look.tagEnd(4)).toBe(8);
  });
});

describe('fenceClosedAfter', () => {
  it('sees a closer after a line, one as long as the run, and not a shorter one', () => {
    const look = new Lookups('```\na\n```\nb\n');
    expect(look.fenceClosedAfter(0, '```')).toBe(true);
    expect(look.fenceClosedAfter(4, '```')).toBe(true);
    expect(look.fenceClosedAfter(4, '````')).toBe(false);
  });
  it('sees a CRLF closer', () => {
    expect(new Lookups('```\r\na\r\n```\r\n').fenceClosedAfter(0, '```')).toBe(true);
  });
  it('sees a closer on the last line, with or without a line feed after it', () => {
    expect(new Lookups('```\na\n```').fenceClosedAfter(0, '```')).toBe(true);
    expect(new Lookups('```\na\n```\n').fenceClosedAfter(0, '```')).toBe(true);
  });
  it('sees no closer once the last one is behind the line', () => {
    expect(new Lookups('```\na\n```\nb').fenceClosedAfter(8, '```')).toBe(false);
  });
});

describe('the line lookups', () => {
  it('lineEndFrom takes LF, CRLF and a bare CR as line ends', () => {
    const look = new Lookups('a\nb\r\nc\rd');
    expect(look.lineEndFrom(0)).toEqual({ end: 1, next: 2 });
    expect(look.lineEndFrom(2)).toEqual({ end: 3, next: 5 });
    expect(look.lineEndFrom(5)).toEqual({ end: 6, next: 7 });
    expect(look.lineEndFrom(7)).toEqual({ end: 8, next: -1 });
  });
  it('lineBreakBefore gives the last line feed before a place', () => {
    const look = new Lookups('a\nb\nc');
    expect(look.lineBreakBefore(1)).toBe(-1);
    expect(look.lineBreakBefore(3)).toBe(1);
    expect(look.lineBreakBefore(5)).toBe(3);
  });
  it('blankLineAfterBareCr finds the first bare CR that only blanks part from a line feed', () => {
    expect(new Lookups('a\r \nb').blankLineAfterBareCr(0)).toBe(1);
    expect(new Lookups('a\rb\n').blankLineAfterBareCr(0)).toBe(-1);
    expect(new Lookups('a\r\r \nb').blankLineAfterBareCr(0)).toBe(1);
    expect(new Lookups('a\r \nb\r \n').blankLineAfterBareCr(2)).toBe(5);
  });
});

describe('a kept answer of -1', () => {
  it('holds for every later place: a search that found nothing is not run again', () => {
    const meter: LookupMeter = { chars: 0 };
    const look = new Lookups('abcabc', meter);
    expect(look.index('z', 1)).toBe(-1);
    const read = meter.chars;
    expect(look.index('z', 4)).toBe(-1);
    expect(look.match('p', /z/g, 1).at).toBe(-1);
    const afterMatch = meter.chars;
    expect(look.match('p', /z/g, 5)).toMatchObject({ at: -1, end: -1 });
    expect(meter.chars).toBe(afterMatch);
    expect(read).toBeGreaterThan(0);
  });
  it('does not hold for an earlier place than the one it was found from', () => {
    const look = new Lookups('zabc');
    expect(look.index('z', 1)).toBe(-1);
    expect(look.index('z', 0)).toBe(0);
  });
  it('blankLineAfterBareCr keeps -1 for later places only', () => {
    const meter: LookupMeter = { chars: 0 };
    const look = new Lookups('a\rb\r\r \nc\rd', meter);
    expect(look.blankLineAfterBareCr(5)).toBe(-1);
    const read = meter.chars;
    expect(look.blankLineAfterBareCr(8)).toBe(-1);
    expect(meter.chars).toBe(read);
    // From an earlier place the answer is another one: the blank line is found again.
    expect(look.blankLineAfterBareCr(0)).toBe(3);
  });
});
