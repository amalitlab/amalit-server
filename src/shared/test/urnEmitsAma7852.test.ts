/**
 * hadron-server#7852 (URN scheme step 3 of #4534): the server writes `ama:`. Acceptance, from the issue:
 *   - a round trip for each URN kind: the server emits it, reads it back, and gets the same entity;
 *   - the same input in all three schemes (`ama:`, `hrn:`, `urn:`) resolves alike;
 *   - no URN the server emits is `hrn:`. The one exception, an automation pin's `hrn:` inside its hash, is held by
 *     `automationPin1719.test.ts` (block `#4534`), which is not touched.
 * Stored URNs are not rewritten; reading `hrn:` back is the second item.
 */
import { describe, expect, it } from 'vitest';
import {
  emitAppKeyUrnV2, emitAssetUrnV2, emitEdgeUrnV2, emitEntityUrnV2, emitEventCodeUrnV2, emitInstalledAgentUrnV2, emitNodeUrnV2,
  safeCanonicalUrn, safeNodeUrnV2,
} from '../lib/urnEmit.js';
import { EMITTED_SCHEME, urnPrefix } from '../lib/urnScheme.js';
import { composeUrnV2, parseUrn, parseUrnV2 } from '../lib/urn.js';

const MEM = 'acme.com:mem1';
const KINDS: Array<[string, () => string, string]> = [
  ['org', () => emitEntityUrnV2('org', 'acme.com'), 'org'],
  ['memory', () => emitEntityUrnV2('memory', MEM), 'memory'],
  ['agent', () => emitEntityUrnV2('agent', 'acme.com:helper'), 'agent'],
  ['app', () => emitEntityUrnV2('app', 'acme.com:ops'), 'app'],
  ['installed agent', () => emitInstalledAgentUrnV2('acme.com:helper'), 'agent'],
  ['node', () => emitNodeUrnV2(MEM, 'a:b'), 'node'],
  ['node (safe)', () => safeNodeUrnV2(MEM, 'a:b'), 'node'],
  ['edge', () => emitEdgeUrnV2(MEM, 'a:b'), 'edge'],
  ['event code', () => emitEventCodeUrnV2('acme.com:helper', 'task.finish'), 'eventcode'],
  ['app key', () => emitAppKeyUrnV2('acme.com:ops', 'key1'), 'appkey'],
  ['asset', () => emitAssetUrnV2(MEM, 'asset1'), 'asset'],
  ['grammar-checked canonical', () => safeCanonicalUrn('org', 'acme.com'), 'org'],
];

const inScheme = (urn: string, scheme: string) => `${scheme}${urn.slice(urn.indexOf(':'))}`;

describe('#7852: the server writes ama:', () => {
  it('names ama: as the scheme it writes', () => {
    expect(EMITTED_SCHEME).toBe('ama');
    expect(urnPrefix('node')).toBe('ama:node:');
  });

  describe.each(KINDS)('%s', (_label, emit, type) => {
    it('is emitted under ama:', () => {
      expect(emit().startsWith('ama:')).toBe(true);
      expect(emit()).not.toMatch(/(?:^|[^A-Za-z0-9_])hrn:/);
    });

    it('reads back as the same entity, in every scheme the server reads', () => {
      const emitted = emit();
      const viaAma = parseUrnV2(emitted);
      expect(viaAma.type).toBe(emitted.split(':')[1]);
      const viaHrn = parseUrnV2(inScheme(emitted, 'hrn'));
      const viaUrn = parseUrnV2(inScheme(emitted, 'urn'));
      expect(viaHrn).toEqual(viaAma);
      expect(viaUrn).toEqual(viaAma);
    });

    // `parseUrn` is the entity canonicalizer: it knows no address-only type (an event code, an App key).
    it.skipIf(['eventcode', 'appkey'].includes(type))('is read back by the canonicalizer to itself, from any of the three spellings', () => {
      const emitted = emit();
      for (const scheme of ['ama', 'hrn', 'urn']) expect(parseUrn(inScheme(emitted, scheme)).parserCanonical).toBe(emitted);
    });
  });

  it('writes the library\'s scheme through the door: a composed URN is ama:', () => {
    expect(composeUrnV2('node', 'acme.com', 'mem1', 'a')).toBe('ama:node:acme.com:mem1:a');
  });

  it('leaves a stored hrn: URN as written when it is only read', () => {
    const stored = 'hrn:node:acme.com:mem1:a:b';
    expect(parseUrnV2(stored)).toEqual(parseUrnV2(emitNodeUrnV2(MEM, 'a:b')));
    expect(stored.startsWith('hrn:')).toBe(true);
  });
});
