/** hadron-server#4534: the server writes `ama:` and reads `hrn:` and `urn:` forever. */
import { describe, expect, it } from 'vitest';
import {
  ANY_SCHEME, CURRENT_SCHEME, EMITTED_SCHEME, anyUrnPrefixes, currentUrnPrefixes, hasCurrentScheme, hasCurrentUrnPrefix,
  underPreRenameScheme, urnPrefix,
} from './urnScheme.js';
import { normalizeScheme, parseUrnV2 } from './urn.js';
import { emitEntityUrnV2, emitNodeUrnV2 } from './urnEmit.js';

const reads = (pattern: string) => ['ama', 'hrn', 'urn'].filter((scheme) => new RegExp(`^${pattern}$`).test(scheme));

describe('the URN schemes', () => {
  it('writes ama:', () => {
    expect(EMITTED_SCHEME).toBe('ama');
    expect(urnPrefix('node')).toBe('ama:node:');
    expect(emitNodeUrnV2('acme.com:mem1', 'a:b')).toBe('ama:node:acme.com:mem1:a:b');
    expect(emitEntityUrnV2('app', 'acme.com:app1')).toBe('ama:app:acme.com:app1');
  });

  it('reads all three where any scheme is taken, and refuses only urn: at the stricter doors', () => {
    expect(reads(ANY_SCHEME)).toEqual(['ama', 'hrn', 'urn']);
    expect(reads(CURRENT_SCHEME)).toEqual(['ama', 'hrn']);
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

  it('spells a written URN as before the rename, and leaves every other text alone', () => {
    expect(underPreRenameScheme('ama:node:acme.com:mem1:a')).toBe('hrn:node:acme.com:mem1:a');
    expect(normalizeScheme(underPreRenameScheme('ama:node:acme.com:mem1:a'))).toBe('ama:node:acme.com:mem1:a');
    for (const other of ['hrn:node:x', 'urn:node:x', 'ama', 'amano:x', '']) expect(underPreRenameScheme(other)).toBe(other);
  });
});
