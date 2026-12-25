import { describe, expect, it } from 'vitest';
import { canonicalJson } from './canonicalJson.js';
import { canonicalizeTeamJson } from './canonicalizeTeamJson.js';

/** #6977: `canonicalJson` is the spelling a size bound and a SHA-256 fingerprint are taken of (task and App properties). */
describe('canonicalJson (#6977)', () => {
  it('sorts object keys in code-unit order at every depth', () => {
    expect(canonicalJson({ b: 1, a: { z: 1, y: { d: 1, c: 2 } }, B: 0 })).toBe('{"B":0,"a":{"y":{"c":2,"d":1},"z":1},"b":1}');
    // Code-unit order, not locale order: uppercase before lowercase, "10" before "2".
    expect(canonicalJson({ b: 1, B: 2, 2: 3, 10: 4 })).toBe('{"10":4,"2":3,"B":2,"b":1}');
  });

  it('is the same text whatever the insertion order', () => {
    expect(canonicalJson({ a: 1, b: { x: 1, y: 2 } })).toBe(canonicalJson({ b: { y: 2, x: 1 }, a: 1 }));
  });

  it('keeps array order and sorts the objects inside arrays', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson([{ b: 1, a: 2 }, [{ d: 1, c: 2 }]])).toBe('[{"a":2,"b":1},[{"c":2,"d":1}]]');
  });

  it('prints null, strings, numbers and booleans as JSON does', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson('a"b\n')).toBe('"a\\"b\\n"');
    expect(canonicalJson(1.5)).toBe('1.5');
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson({ n: null, s: 'x', t: true, f: false, i: 0 })).toBe('{"f":false,"i":0,"n":null,"s":"x","t":true}');
  });

  it('prints an empty object and an empty array compactly, with no spaces', () => {
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
    expect(canonicalJson({ a: {}, b: [] })).toBe('{"a":{},"b":[]}');
  });

  it('is not canonicalizeTeamJson (RFC 8785): it prints what that one refuses', () => {
    // NaN is not JSON. canonicalJson prints JSON.stringify's `null`; canonicalizeTeamJson refuses it.
    expect(canonicalJson({ n: NaN })).toBe('{"n":null}');
    expect(() => canonicalizeTeamJson({ n: NaN })).toThrow(TypeError);
    // A lone surrogate: canonicalJson escapes it; canonicalizeTeamJson refuses it.
    expect(canonicalJson({ s: '\ud800' })).toBe('{"s":"\\ud800"}');
    expect(() => canonicalizeTeamJson({ s: '\ud800' })).toThrow('Invalid Unicode in team JSON');
    // Where both print, they agree: that is why a later merge of the two would look harmless and is not.
    expect(canonicalizeTeamJson({ b: [1, null], a: 'x' })).toBe(canonicalJson({ b: [1, null], a: 'x' }));
  });
});
