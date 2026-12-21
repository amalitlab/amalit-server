/**
 * hadron-server#4534, PR 2: the server reads `ama:` and still writes `hrn:`. The library writes `ama:`, so it enters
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
    const shown = (v: unknown): string => JSON.stringify(v instanceof Set || v instanceof Map ? [...v] : v) ?? String(v);
    const values = Object.entries(lib).filter(([, v]) => typeof v !== 'function').map(([name]) => name);
    expect(values).toContain('CANONICAL_SCHEME');
    const leaking = values.filter((name) => new RegExp(`\\b${lib.CANONICAL_SCHEME}\\b`).test(shown((urn as Record<string, unknown>)[name])));
    expect(leaking).toEqual([]);
    expect(urn.CANONICAL_SCHEME).toBe('hrn');
  });
});

describe('#4534: what the door hands out is written under hrn:', () => {
  it('composers', () => {
    expect(urn.composeUrnV2('node', 'acme.com', 'mem1', 'a')).toBe('hrn:node:acme.com:mem1:a');
    expect(urn.composeAppSecretUrnV2('acme.com', 'ops', 'key')).toBe('hrn:secret:acme.com:app:ops:key');
    expect(urn.composeGrantUrnV2('acme.com', 'ops', 'g1')).toBe('hrn:grant:acme.com:ops:g1');
    expect(urn.composeDataFragmentV2('ama:node:acme.com:mem1:a')).toBe('hrn:node:acme.com:mem1:a#data');
    expect(urn.formatCanonicalUrn('org', 'acme.com')).toBe('hrn:org:acme.com');
    expect(urn.formatUrn('app', 'acme.com:ops')).toBe('hrn:app:acme.com:ops');
    expect(['ama:x', 'hrn:x', 'urn:x', 'x'].map(urn.normalizeScheme)).toEqual(['hrn:x', 'hrn:x', 'hrn:x', 'x']);
  });

  it('URN fields of a parse', () => {
    expect(urn.parseUrn('ama:org:acme.com').parserCanonical).toBe('hrn:org:acme.com');
    expect(urn.parseDisplayUrn('ama:app:acme.com:ops').fullUrn).toBe('hrn:app:acme.com:ops');
    expect(urn.splitNodeUrn('ama:node:acme.com:mem1:a:b')).toEqual(urn.splitNodeUrn('hrn:node:acme.com:mem1:a:b'));
  });

  it('a library error keeps its class and the caller\'s value, and names the scheme the server writes', () => {
    const notQualified = thrown(() => urn.assertFullyQualifiedUrn('ama:mem:x', 'memory'));
    expect(notQualified).toBeInstanceOf(lib.UrnNotQualifiedError);
    expect(notQualified.message).toContain('"ama:mem:x"');
    expect(notQualified.message).toContain('hrn:mem:acme.com:mmdata');
    expect(notQualified.message.replaceAll('"ama:mem:x"', '')).not.toContain('ama:');

    const madeByLibrary = thrown(() => urn.composeUrnV2('node', 'acme.com', 'mem1'));
    expect(madeByLibrary).toBeInstanceOf(lib.UrnParseError);
    expect(madeByLibrary.message).not.toContain('ama:');
    expect((madeByLibrary as lib.UrnParseError).input).toBe('hrn:node:acme.com:mem1');

    expect(urn.validateUrnType(urn.parseUrnInput('ama:org:x'), 'memory')).toBe('Expected memory URN (hrn:mem:...), got hrn:org:...');
  });

  it('a short value the caller sent cannot hide the library\'s scheme, and a root ending in it is untouched', () => {
    for (const atom of ['a', 'm', 'ma', 'am', 'ama', ':', '"', 'ama:']) {
      const notQualified = thrown(() => urn.assertFullyQualifiedUrn(atom, 'memory'));
      expect(notQualified.message, atom).toContain('"hrn:mem:acme.com:mmdata"');
      expect(notQualified.message.replaceAll(`"${atom}"`, ''), atom).not.toContain('ama:');
      const prefixed = thrown(() => urn.formatCanonicalUrn('memory', `ama:${atom}`));
      expect(prefixed.message, atom).toContain('("hrn:" or "urn:")');
      expect(prefixed.message, atom).toContain('"hrn:<type>:"');
      expect(prefixed.message, atom).not.toContain('ama:');
    }
    for (const input of ['obama:x', 'ama:x']) {
      const notQualified = thrown(() => urn.assertFullyQualifiedUrn(input, 'node'));
      expect(notQualified.message, input).toContain(`"${input}"`);
      expect(notQualified.message, input).toContain('"hrn:node:acme.com:mmdata:review:sort-imports"');
      expect(notQualified.message, input).not.toContain('obhrn:');
    }
  });

  it('a canonical URN is canonical under hrn: and ama:, never under urn:', () => {
    expect(['hrn', 'ama', 'urn'].map((s) => urn.isFlatV2(`${s}:node:acme.com:mem1:a`))).toEqual([true, true, false]);
    expect(['hrn', 'ama', 'urn'].map((s) => urn.isParserCanonical(`${s}:org:acme.com`))).toEqual([true, true, false]);
  });
});
