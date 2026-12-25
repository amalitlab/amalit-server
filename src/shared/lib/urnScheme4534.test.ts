/** hadron-server#4534, PR 2: the server reads `ama:`, `hrn:` and `urn:` and still writes `hrn:`. */
import { describe, expect, it } from 'vitest';
import {
  ANY_SCHEME_PATTERN, CURRENT_SCHEME_PATTERN, EMITTED_SCHEME, anyUrnPrefixes, currentUrnPrefixes, hasCurrentScheme, hasCurrentUrnPrefix,
  inEmittedScheme, urnPrefix,
} from './urnScheme.js';
import { normalizeScheme, parseUrnV2 } from './urn.js';
import { emitEntityUrnV2, emitNodeUrnV2 } from './urnEmit.js';

const reads = (pattern: string) => ['ama', 'hrn', 'urn'].filter((scheme) => new RegExp(`^${pattern}$`).test(scheme));

describe('the URN schemes', () => {
  it('still writes hrn:', () => {
    expect(EMITTED_SCHEME).toBe('hrn');
    expect(urnPrefix('node')).toBe('hrn:node:');
    expect(emitNodeUrnV2('acme.com:mem1', 'a:b')).toBe('hrn:node:acme.com:mem1:a:b');
    expect(emitEntityUrnV2('app', 'acme.com:app1')).toBe('hrn:app:acme.com:app1');
  });

  it('reads all three where any scheme is taken, and refuses only urn: at the stricter doors', () => {
    expect(reads(ANY_SCHEME_PATTERN)).toEqual(['ama', 'hrn', 'urn']);
    expect(reads(CURRENT_SCHEME_PATTERN)).toEqual(['ama', 'hrn']);
    expect(anyUrnPrefixes('app')).toEqual(['ama:app:', 'hrn:app:', 'urn:app:']);
    expect(currentUrnPrefixes('app')).toEqual(['ama:app:', 'hrn:app:']);
    expect(['ama:x', 'hrn:x', 'urn:x'].map(hasCurrentScheme)).toEqual([true, true, false]);
    expect(['ama:node:x', 'hrn:node:x', 'urn:node:x', 'hrn:app:x'].map((v) => hasCurrentUrnPrefix(v, 'node')))
      .toEqual([true, true, false, false]);
  });

  it('reads one entity from the three spellings', () => {
    const [a, h, u] = ['ama', 'hrn', 'urn'].map((s) => parseUrnV2(`${s}:node:acme.com:mem1:a:b`));
    expect(h).toEqual(a);
    expect(u).toEqual(a);
  });

  it('spells an ama: URN under the written scheme, and leaves every other text alone', () => {
    expect(inEmittedScheme('ama:node:acme.com:mem1:a')).toBe('hrn:node:acme.com:mem1:a');
    expect(normalizeScheme('ama:node:acme.com:mem1:a')).toBe('hrn:node:acme.com:mem1:a');
    for (const other of ['hrn:node:x', 'urn:node:x', 'ama', 'amano:x', 'AMA:node:x', '']) expect(inEmittedScheme(other)).toBe(other);
  });
});
