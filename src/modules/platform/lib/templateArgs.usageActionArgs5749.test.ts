/**
 * #5749 (cor:dmo:080:02; Holger's ruling QAP A, 2026-12-02): `usageActionArgs` stores an object or array argument as
 * compact JSON, cut at USAGE_ACTION_ARG_MAX code units with a visible marker. A string, number, boolean, null or
 * absent argument records as its text, cut by the same rule (#6258, ruling QBN A, 2026-12-08). Pure formatter
 * pins, no database; the doors are pinned in templateArgs.usageActionArgs5749.doors.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { USAGE_ACTION_ARG_MAX, usageActionArgs } from './templateArgs.js';

const MARK = '…[cut]';

describe('#5749 usageActionArgs: object and array arguments are recorded as compact JSON', () => {
  it('1. an object records its JSON, not [object Object]', () => {
    expect(usageActionArgs({ a: { a: { b: 1 } } })).toEqual({ a: '{"a":{"b":1}}' });
  });

  it('2. an array of objects records its compact JSON, nested values kept', () => {
    expect(usageActionArgs({ l: [{ x: 1 }, { y: [2] }] })).toEqual({ l: '[{"x":1},{"y":[2]}]' });
  });

  it('3. an object with its own toString key records its JSON and does not throw', () => {
    expect(usageActionArgs({ o: { toString: 'x', n: 1 } })).toEqual({ o: '{"toString":"x","n":1}' });
  });

  it('4. a JSON form over the bound is cut with the marker; one exactly at the bound is not', () => {
    const exact = { s: 'x'.repeat(USAGE_ACTION_ARG_MAX - '{"s":""}'.length) };
    const exactJson = JSON.stringify(exact);
    expect(exactJson.length).toBe(USAGE_ACTION_ARG_MAX);
    expect(usageActionArgs({ o: exact })).toEqual({ o: exactJson });
    const over = { s: 'x'.repeat(USAGE_ACTION_ARG_MAX) };
    expect(usageActionArgs({ o: over })).toEqual({ o: JSON.stringify(over).slice(0, USAGE_ACTION_ARG_MAX) + MARK });
    expect(USAGE_ACTION_ARG_MAX).toBe(1000);
  });

  it('keeps recording a scalar, null and absent value as before, and passes no args through', () => {
    expect(usageActionArgs({ s: 'str', n: 3, b: false, nil: null, u: undefined })).toEqual({ s: 'str', n: '3', b: 'false', nil: '', u: '' });
    expect(usageActionArgs(undefined)).toBeUndefined();
  });

  it('a cut never splits a surrogate pair: an emoji across the cutoff is dropped whole, the result is well-formed', () => {
    const value = { s: 'x'.repeat(USAGE_ACTION_ARG_MAX - '{"s":"'.length - 1) + '😀tail' };
    const json = JSON.stringify(value);
    expect(json.charCodeAt(USAGE_ACTION_ARG_MAX - 1)).toBeGreaterThanOrEqual(0xd800); // the high half sits last before the cut
    const out = usageActionArgs({ o: value })!.o!;
    expect(out).toBe(json.slice(0, USAGE_ACTION_ARG_MAX - 1) + MARK);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); // no lone high surrogate
  });

  it('a value with no JSON form records the placeholder and does not throw', () => {
    expect(usageActionArgs({ o: { toJSON: () => { throw new Error('x'); } } })).toEqual({ o: '[object Object]' });
    expect(usageActionArgs({ o: { toJSON: () => undefined } })).toEqual({ o: '[object Object]' });
  });
});

describe('#6258 usageActionArgs: a text argument is cut by the same rule (QBN A)', () => {
  it('cuts a 5,000-character string at 1,000 and marks it', () => {
    expect(usageActionArgs({ s: 'x'.repeat(5000) })).toEqual({ s: 'x'.repeat(1000) + MARK });
  });

  it.each([999, 1000])('keeps a string of %i units whole', (n) => {
    expect(usageActionArgs({ s: 'x'.repeat(n) })).toEqual({ s: 'x'.repeat(n) });
  });

  it('cuts a string of 1,001 units', () => {
    expect(usageActionArgs({ s: 'x'.repeat(1000) + 'y' })).toEqual({ s: 'x'.repeat(1000) + MARK });
  });

  it('a pair across the cut is dropped whole; a pair that ends at the cut is kept', () => {
    const across = 'x'.repeat(999) + '😀';
    expect(across.length).toBe(1001);
    expect(usageActionArgs({ s: across })).toEqual({ s: 'x'.repeat(999) + MARK });
    expect(usageActionArgs({ s: 'x'.repeat(998) + '😀y' })).toEqual({ s: 'x'.repeat(998) + '😀' + MARK });
  });

  it('counts UTF-16 units, not bytes', () => {
    expect(usageActionArgs({ s: '日'.repeat(1000) })).toEqual({ s: '日'.repeat(1000) });
    expect(usageActionArgs({ s: '日'.repeat(1001) })).toEqual({ s: '日'.repeat(1000) + MARK });
  });

  it('cuts an object and a string in one call, each on its own, and never a key', () => {
    const key = 'k'.repeat(1500);
    const o = { v: 'x'.repeat(2000) };
    expect(usageActionArgs({ o, s: 'y'.repeat(2000), [key]: 'short' })).toEqual({
      o: JSON.stringify(o).slice(0, 1000) + MARK,
      s: 'y'.repeat(1000) + MARK,
      [key]: 'short',
    });
  });
});

/**
 * #6533 (cor:dmo:080:02; Vera's FIT, issuecomment-7717993838): Postgres refuses a lone surrogate in the jsonb column and
 * the recorder swallows the failure, so one unpaired surrogate in an argument's text or name lost the whole event. The
 * recorded text replaces each unpaired surrogate with U+FFFD, in values and names, BEFORE the cut.
 */
describe('#6533 usageActionArgs: an unpaired surrogate is recorded as U+FFFD', () => {
  // Independent of the implementation's regex: encodeURIComponent throws URIError on a lone surrogate.
  const isWellFormed = (s: string) => {
    try {
      encodeURIComponent(s);
      return true;
    } catch {
      return false;
    }
  };

  it('a lone high or low surrogate in a text value becomes U+FFFD; a whole pair stays', () => {
    expect(usageActionArgs({ hi: '\ud800x', lo: 'a\udc00', end: 'z\udbff', pair: 'a😀b', both: '\udc00\ud800' })).toEqual({
      hi: '�x', lo: 'a�', end: 'z�', pair: 'a😀b', both: '��',
    });
  });

  it('replaces first, then cuts: a lone high surrogate at the last kept unit is kept as U+FFFD, not dropped', () => {
    const text = 'x'.repeat(USAGE_ACTION_ARG_MAX - 1) + '\ud800' + 'y'.repeat(10);
    const recorded = usageActionArgs({ s: text })!.s;
    expect(recorded).toBe('x'.repeat(USAGE_ACTION_ARG_MAX - 1) + '�' + MARK);
    expect(isWellFormed(recorded)).toBe(true);
  });

  it('an argument name with a lone surrogate becomes U+FFFD in the key', () => {
    expect(usageActionArgs({ 'k\ud800': 'v' })).toEqual({ 'k�': 'v' });
  });

  it('two names that differ only in their lone surrogates collide: one key, the last value', () => {
    expect(usageActionArgs({ 'k\ud800': 'first', 'k\udbff': 'last' })).toEqual({ 'k�': 'last' });
  });

  it('guard: an object argument\'s JSON is already well formed (JSON.stringify escapes a lone surrogate)', () => {
    const recorded = usageActionArgs({ o: { a: '\ud800x' } })!.o;
    expect(recorded).toBe('{"a":"\\ud800x"}');
    expect(isWellFormed(recorded)).toBe(true);
  });
});

/**
 * #6533, BLIND P2 at 9be543a7: Postgres refuses NUL (U+0000) in jsonb just as it refuses a lone surrogate, so a NUL in a
 * text argument's value or name lost the whole event the same way. It is recorded as U+FFFD too, before the cut.
 */
describe('#6533 usageActionArgs: a NUL is recorded as U+FFFD', () => {
  it('a NUL in a text value or a name becomes U+FFFD', () => {
    expect(usageActionArgs({ s: 'a\u0000b', 'n\u0000': 'v', both: '\u0000\ud800' })).toEqual({ s: 'a\ufffdb', 'n\ufffd': 'v', both: '\ufffd\ufffd' });
  });

  it('replaces first, then cuts: a NUL at the last kept unit is kept as U+FFFD', () => {
    const text = 'x'.repeat(USAGE_ACTION_ARG_MAX - 1) + '\u0000' + 'y'.repeat(10);
    expect(usageActionArgs({ s: text })!.s).toBe('x'.repeat(USAGE_ACTION_ARG_MAX - 1) + '\ufffd' + MARK);
  });

  it('guard: an object argument\'s JSON already escapes a NUL as the six characters \\u0000', () => {
    expect(usageActionArgs({ o: { a: '\u0000' } })!.o).toBe('{"a":"\\u0000"}');
  });
});

/** #6533, LOCAL F2 at 9be543a7: the record is a copy; the caller's `args`, which the run receives, keeps its names and values. */
describe('#6533 usageActionArgs leaves the caller\'s args untouched', () => {
  it('names and values with a lone surrogate or a NUL are not rewritten in place', () => {
    const args: Record<string, unknown> = { 'k\ud800': 'a\u0000', 'n\u0000': '\udc00' };
    usageActionArgs(args);
    expect(Object.entries(args)).toEqual([['k\ud800', 'a\u0000'], ['n\u0000', '\udc00']]);
  });
});
