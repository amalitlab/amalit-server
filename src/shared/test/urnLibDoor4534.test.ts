/**
 * hadron-server#4534, PR 2 and #7852: the server reads `ama:` and `hrn:`, and writes `ama:`, the scheme the library writes. It enters
 * `src/` only through `src/shared/lib/urn.ts`, which wraps every export that writes a scheme.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as lib from '@amalit/urn-lib-js';
import { describe, expect, it } from 'vitest';
import * as urn from '../lib/urn.js';

const SRC = join(__dirname, '..', '..');
const DOORS = ['shared/lib/urn.ts', 'shared/lib/urnScheme.ts', 'shared/test/urnLibDoor4534.test.ts'];

const thrown = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected a throw');
};

/**
 * The text of an exported value, as the leak scan reads it. A `RegExp` has no own enumerable properties, so `JSON.stringify` writes it as
 * `{}` and a pattern holding the library's scheme would pass unseen: read its `source` (#7955 F1). A `Set` and a `Map` are read through
 * their entries for the same reason.
 */
const shown = (v: unknown): string => {
  if (v instanceof RegExp) return v.source;
  return JSON.stringify(v instanceof Set || v instanceof Map ? [...v] : v) ?? String(v);
};
const holdsLibraryScheme = (v: unknown): boolean => new RegExp(`\\b${lib.CANONICAL_SCHEME}\\b`).test(shown(v));

describe('#4534: the URN library has one door', () => {
  it('no file in src/ but urn.ts and urnScheme.ts imports the library', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts') && !f.startsWith('generated/'));
    expect(files.length).toBeGreaterThan(500);
    const direct = files.filter((f) => !DOORS.includes(f) && /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"`]@(?:amalit|hadron-memory)\/urn-lib-js['"`]/.test(readFileSync(join(SRC, f), 'utf8')));
    expect(direct).toEqual([]);
  }, 60_000);

  it('every function the library exports is wrapped or listed as writing no scheme', () => {
    const functions = Object.entries(lib).filter(([, v]) => typeof v === 'function').map(([name]) => name);
    expect(functions.length).toBeGreaterThan(30);
    const bare = functions.filter((name) => !urn.WRITES_NO_SCHEME.has(name) && !urn.WRAPPED.has((urn as Record<string, unknown>)[name]));
    expect(bare).toEqual([]);
    for (const name of urn.WRITES_NO_SCHEME) expect(functions).toContain(name);
  });

  it('no value the library exports hands out its own scheme through the door', () => {
    const values = Object.entries(lib).filter(([, v]) => typeof v !== 'function').map(([name]) => name);
    expect(values).toContain('CANONICAL_SCHEME');
    // Since #7852 the server writes the library's scheme, so the door's CANONICAL_SCHEME is the library's by design; the
    // door still names it through `urnScheme.ts`. Every other exported value must stay free of the library's scheme.
    const leaking = values.filter((name) => holdsLibraryScheme((urn as Record<string, unknown>)[name]));
    expect(leaking).toEqual(['CANONICAL_SCHEME']);
    expect(urn.CANONICAL_SCHEME).toBe(lib.CANONICAL_SCHEME);
  });

  // #7955 F1: the library exports no RegExp today, so the scan above cannot show that it would see one; this does.
  it('the leak scan sees the library scheme inside a RegExp, a Set, a Map and an object, and not in a value without it', () => {
    expect(holdsLibraryScheme(/^ama:node:/)).toBe(true);
    expect(holdsLibraryScheme(new Set(['x', 'ama:y']))).toBe(true);
    expect(holdsLibraryScheme(new Map([['k', 'ama:v']]))).toBe(true);
    expect(holdsLibraryScheme({ a: ['ama:b'] })).toBe(true);
    expect(holdsLibraryScheme(/^hrn:node:/)).toBe(false);
    expect(holdsLibraryScheme(new Set(['hrn:y']))).toBe(false);
  });
});

describe('#4534: what the door hands out is written under ama:', () => {
  it('composers', () => {
    expect(urn.composeUrnV2('node', 'acme.com', 'mem1', 'a')).toBe('ama:node:acme.com:mem1:a');
    expect(urn.composeAppSecretUrnV2('acme.com', 'ops', 'key')).toBe('ama:secret:acme.com:app:ops:key');
    expect(urn.composeGrantUrnV2('acme.com', 'ops', 'g1')).toBe('ama:grant:acme.com:ops:g1');
    expect(urn.composeDataFragmentV2('hrn:node:acme.com:mem1:a')).toBe('ama:node:acme.com:mem1:a#data');
    expect(urn.composeDataFragmentV2('ama:node:acme.com:mem1:a')).toBe('ama:node:acme.com:mem1:a#data');
    expect(urn.formatCanonicalUrn('org', 'acme.com')).toBe('ama:org:acme.com');
    expect(urn.formatUrn('app', 'acme.com:ops')).toBe('ama:app:acme.com:ops');
    expect(['ama:x', 'hrn:x', 'urn:x', 'x'].map(urn.normalizeScheme)).toEqual(['ama:x', 'ama:x', 'ama:x', 'x']);
  });

  it('URN fields of a parse', () => {
    expect(urn.parseUrn('ama:org:acme.com').parserCanonical).toBe('ama:org:acme.com');
    expect(urn.parseUrn('hrn:org:acme.com').parserCanonical).toBe('ama:org:acme.com');
    expect(urn.parseDisplayUrn('hrn:app:acme.com:ops').fullUrn).toBe('ama:app:acme.com:ops');
    expect(urn.splitNodeUrn('ama:node:acme.com:mem1:a:b')).toEqual(urn.splitNodeUrn('hrn:node:acme.com:mem1:a:b'));
  });

  it('a library error keeps its class and the caller\'s value, and names the scheme the server writes', () => {
    const notQualified = thrown(() => urn.assertFullyQualifiedUrn('ama:mem:x', 'memory'));
    expect(notQualified).toBeInstanceOf(lib.UrnNotQualifiedError);
    expect(notQualified.message).toContain('"ama:mem:x"');
    expect(notQualified.message).toContain('ama:mem:acme.com:mmdata');
    expect(notQualified.message.replaceAll('"ama:mem:x"', '')).not.toContain('hrn:');

    const madeByLibrary = thrown(() => urn.composeUrnV2('node', 'acme.com', 'mem1'));
    expect(madeByLibrary).toBeInstanceOf(lib.UrnParseError);
    expect(madeByLibrary.message).not.toContain('hrn:');
    expect((madeByLibrary as lib.UrnParseError).input).toBe('ama:node:acme.com:mem1');

    expect(urn.validateUrnType(urn.parseUrnInput('hrn:org:x'), 'memory')).toBe('Expected memory URN (ama:mem:...), got ama:org:...');
  });

  it('an hrn: value the caller sent keeps its own spelling where the message echoes it (#7852)', () => {
    const echoed = thrown(() => urn.assertFullyQualifiedUrn('hrn:mem:x', 'memory'));
    expect(echoed).toBeInstanceOf(lib.UrnNotQualifiedError);
    expect(echoed.message).toContain('"hrn:mem:x"');
    expect(echoed.message.replaceAll('"hrn:mem:x"', '')).not.toContain('hrn:');
  });

  it('a short value the caller sent cannot hide the library\'s scheme, and a root ending in it is untouched', () => {
    for (const atom of ['a', 'm', 'ma', 'am', 'ama', ':', '"', 'ama:']) {
      const notQualified = thrown(() => urn.assertFullyQualifiedUrn(atom, 'memory'));
      expect(notQualified.message, atom).toContain('"ama:mem:acme.com:mmdata"');
      expect(notQualified.message.replaceAll(`"${atom}"`, ''), atom).not.toContain('hrn:');
      const prefixed = thrown(() => urn.formatCanonicalUrn('memory', `ama:${atom}`));
      expect(prefixed.message, atom).toContain('"ama:<type>:"');
      expect(prefixed.message, atom).not.toContain('hrn:');
    }
    for (const input of ['obama:x', 'ama:x']) {
      const notQualified = thrown(() => urn.assertFullyQualifiedUrn(input, 'node'));
      expect(notQualified.message, input).toContain(`"${input}"`);
      expect(notQualified.message, input).toContain('"ama:node:acme.com:mmdata:review:sort-imports"');
      expect(notQualified.message, input).not.toContain('obhrn:');
    }
  });

  it('a canonical URN is canonical under hrn: and ama:, never under urn:', () => {
    expect(['hrn', 'ama', 'urn'].map((s) => urn.isFlatV2(`${s}:node:acme.com:mem1:a`))).toEqual([true, true, false]);
    expect(['hrn', 'ama', 'urn'].map((s) => urn.isParserCanonical(`${s}:org:acme.com`))).toEqual([true, true, false]);
  });
});

// #7955 F2: `parseUrn` here counts only `urn:` as a legacy scheme; the library also counts `hrn:` (the scheme the server still writes).
describe('#4534: parseUrn reports a legacy scheme only for urn:', () => {
  const rewrites = (input: string) => urn.parseUrn(input).parserRewrites;

  it('ama: and hrn: are current schemes: no legacy-urn-scheme rewrite', () => {
    expect(rewrites('ama:org:acme.com')).not.toContain('legacy-urn-scheme');
    expect(rewrites('hrn:org:acme.com')).not.toContain('legacy-urn-scheme');
  });

  it('urn: is the legacy scheme, and the rewrite is reported', () => {
    expect(rewrites('urn:org:acme.com')).toContain('legacy-urn-scheme');
  });

  it('CONTROL: the library itself reports hrn: as legacy, so it is the door\'s filter that clears it', () => {
    expect(lib.parseUrn('hrn:org:acme.com').parserRewrites).toContain('legacy-urn-scheme');
    expect(lib.parseUrn('ama:org:acme.com').parserRewrites).not.toContain('legacy-urn-scheme');
  });

  it('the filter removes only that rewrite and leaves the rest of the parse alone', () => {
    const viaDoor = urn.parseUrn('hrn:org:acme.com');
    const viaLib = lib.parseUrn('hrn:org:acme.com');
    expect(viaDoor.parserRewrites).toEqual(viaLib.parserRewrites.filter((r) => r !== 'legacy-urn-scheme'));
    expect(viaDoor.parserCanonical).toBe('ama:org:acme.com');
  });
});

// #7955 F4: the door's error classes answer `instanceof` for the library's errors (and the reverse), so a catch written for either catches both.
describe('#4534: the door\'s error classes and the library\'s match each other under instanceof', () => {
  it('an error the library threw is an instance of the local class', () => {
    const parse = new lib.UrnParseError('x', 'malformed-grammar');
    const notQualified = new lib.UrnNotQualifiedError('x', undefined, 'memory');
    expect(parse instanceof urn.UrnParseError).toBe(true);
    expect(notQualified instanceof urn.UrnNotQualifiedError).toBe(true);
  });

  it('an error the door raises is an instance of both', () => {
    const parse = new urn.UrnParseError('x', 'malformed-grammar');
    const notQualified = new urn.UrnNotQualifiedError('x', undefined, 'memory');
    expect(parse instanceof urn.UrnParseError && parse instanceof lib.UrnParseError).toBe(true);
    expect(notQualified instanceof urn.UrnNotQualifiedError && notQualified instanceof lib.UrnNotQualifiedError).toBe(true);
  });

  it('the two classes are not confused with each other, nor with an ordinary error', () => {
    expect(new lib.UrnParseError('x', 'malformed-grammar') instanceof urn.UrnNotQualifiedError).toBe(false);
    expect(new lib.UrnNotQualifiedError('x', undefined, 'memory') instanceof urn.UrnParseError).toBe(false);
    expect(new Error('x') instanceof urn.UrnParseError).toBe(false);
    expect(new Error('x') instanceof urn.UrnNotQualifiedError).toBe(false);
    expect({} instanceof urn.UrnParseError).toBe(false);
  });
});
