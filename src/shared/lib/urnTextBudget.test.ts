/**
 * hadron-internal#115 (QGK = A): a per-request budget for URN text. The unit pins, with no server and no database:
 * the setting, the count, the refusal (code, limit, fixed text), the scope's isolation, and WHICH door functions count.
 * The request-level pins (`/graphql`, `/mcp`) are in `composition/api/graphql/urnTextBudget115.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import * as urn from './urn.js';
import {
  chargeUrnText, DEFAULT_URN_TEXT_BUDGET, readUrnTextBudget, URN_TEXT_BUDGET_ENV, UrnTextBudgetError, withUrnTextBudget,
} from './urnTextBudget.js';

const REFUSAL = { code: 'QUERY_TOO_COMPLEX', limit: 'urn-text' };
const refusalOf = (fn: () => unknown): UrnTextBudgetError => {
  try { fn(); } catch (e) { if (e instanceof UrnTextBudgetError) return e; throw e; }
  throw new Error('expected the URN-text refusal');
};

describe('the setting', () => {
  it('is megabytes by default, and an operator raises or lowers it', () => {
    expect(DEFAULT_URN_TEXT_BUDGET).toBe(8 * 1024 * 1024);
    expect(readUrnTextBudget({})).toBe(DEFAULT_URN_TEXT_BUDGET);
    expect(readUrnTextBudget({ [URN_TEXT_BUDGET_ENV]: '1048576' })).toBe(1_048_576);
    expect(readUrnTextBudget({ [URN_TEXT_BUDGET_ENV]: '1' })).toBe(1);
  });

  it('refuses boot on anything but a positive integer, and never echoes the value', () => {
    for (const bad of ['0', '-5', '1.5', '1e6', 'off', '', ' 7', '07', '1000000000000000']) {
      let message = '';
      try { readUrnTextBudget({ [URN_TEXT_BUDGET_ENV]: bad }); } catch (e) { message = (e as Error).message; }
      expect(message, `value ${JSON.stringify(bad)}`).toContain(URN_TEXT_BUDGET_ENV);
      expect(message).toContain('refusing to boot');
      if (bad.length > 1) expect(message).not.toContain(bad);
    }
  });
});

describe('the count', () => {
  it('counts nothing outside a request scope (a script, a job)', () => {
    expect(() => chargeUrnText('x'.repeat(10_000_000))).not.toThrow();
  });

  it('admits reads up to the budget exactly and refuses the read that would pass it', () => {
    withUrnTextBudget(10, () => {
      chargeUrnText('a'.repeat(4));
      chargeUrnText('b'.repeat(6)); // 10 of 10: at the budget, admitted
      const refused = refusalOf(() => chargeUrnText('c'));
      expect(refused.extensions).toMatchObject({ ...REFUSAL, max: 10, http: { status: 400 } });
    });
  });

  it('refuses a single read larger than the whole budget, and every later read of that request, however small', () => {
    withUrnTextBudget(100, () => {
      refusalOf(() => chargeUrnText('x'.repeat(101)));
      refusalOf(() => chargeUrnText('y'));
      refusalOf(() => chargeUrnText(''));
    });
  });

  it('counts a refused read as nothing it can reuse: a request that was refused stays refused', () => {
    withUrnTextBudget(10, () => {
      chargeUrnText('a'.repeat(9));
      refusalOf(() => chargeUrnText('bb'));
      refusalOf(() => chargeUrnText('c')); // would have fitted in the one unit left, but the request is over
    });
  });

  it('leaves what is not a string to the reader that refuses it', () => {
    withUrnTextBudget(1, () => {
      for (const v of [undefined, null, 42, {}, ['aaaa']]) expect(() => chargeUrnText(v)).not.toThrow();
    });
  });

  it('keeps one budget per scope, across awaits and between concurrent scopes', async () => {
    const run = (max: number, reads: number) => withUrnTextBudget(max, async () => {
      for (let i = 0; i < reads; i += 1) {
        await new Promise((r) => setImmediate(r));
        chargeUrnText('x'.repeat(10));
      }
    });
    await expect(Promise.all([run(100, 10), run(100, 10), run(100, 10)])).resolves.toBeDefined();
    await expect(Promise.all([run(100, 10), run(100, 11)])).rejects.toBeInstanceOf(UrnTextBudgetError);
    expect(() => chargeUrnText('x'.repeat(1000))).not.toThrow(); // the scope ended with its request
  });
});

describe('the refusal', () => {
  it('is the existing too-complex code with limit urn-text, in fixed words that quote nothing', () => {
    const secret = 'hrn:memory:acme.example:very-secret-name';
    const refused = withUrnTextBudget(5, () => refusalOf(() => chargeUrnText(secret)));
    expect(refused.message).toBe('The request carries too much URN text.');
    expect(JSON.stringify(refused.toJSON())).not.toContain('secret');
    expect(refused.extensions.code).toBe('QUERY_TOO_COMPLEX');
  });
});

/** What the door counts: every function that reads its first argument as a whole URN. */
const READERS = [
  'parseUrn', 'parseDisplayUrn', 'parseUrnV2', 'parseSecretUrnV2', 'parseNodeRevUrnV2', 'parseUrnInput', 'splitNodeUrn',
  'splitEdgeUrn', 'assertFullyQualifiedUrn', 'isFlatV2', 'isParserCanonical', 'toParserCanonical', 'normalizeScheme',
  'hasSchemePrefix', 'normalizeUrnForLookup', 'legacyMemoryUrnToCanonical', 'agentSlugFromUrn',
] as const;

describe('which door functions count', () => {
  const door = urn as unknown as Record<string, (...a: unknown[]) => unknown>;
  const argsFor = (name: string, text: string): unknown[] => (name === 'assertFullyQualifiedUrn' ? [text, 'memory'] : name === 'parseDisplayUrn' ? [text] : [text]);

  for (const name of READERS) {
    it(`${name} charges its text BEFORE the library reads it`, () => {
      // Garbage the library would refuse with its own error: the budget's refusal arriving instead shows the text was not read.
      const garbage = '::::'.repeat(20);
      withUrnTextBudget(10, () => {
        const refused = refusalOf(() => door[name]!(...argsFor(name, garbage)));
        expect(refused.extensions).toMatchObject(REFUSAL);
      });
      // And inside the budget it answers as it always did (a value or the library's own refusal, never the budget's).
      withUrnTextBudget(1000, () => {
        try { door[name]!(...argsFor(name, garbage)); } catch (e) { expect(e).not.toBeInstanceOf(UrnTextBudgetError); }
      });
    });
  }

  it('lists only functions the door exports', () => {
    for (const name of READERS) expect(typeof door[name], name).toBe('function');
  });

  it('does not count what the server composes or one short part it judges', () => {
    withUrnTextBudget(1, () => {
      expect(() => urn.composeUrnV2('node', 'acme.example', 'mem', 'a-long-loc-segment')).not.toThrow();
      expect(() => urn.composeNodeUrn('acme.example:mem', 'a-long-loc-segment')).not.toThrow();
      expect(() => urn.validateUserSlug('alice')).not.toThrow();
      expect(() => urn.validateOrgSlug('acme')).not.toThrow();
    });
  });

  it('refuses no URN for its own length while the request is within its budget (cor:urn:010:02)', () => {
    // The longest valid URN on record: ~20 KB, 5,000 loc segments.
    const loc = Array.from({ length: 5000 }, (_, i) => `s${i}`).join(':');
    const node = urn.composeNodeUrn('acme.example:notes', loc);
    expect(node.length).toBeGreaterThan(20_000);
    withUrnTextBudget(DEFAULT_URN_TEXT_BUDGET, () => {
      expect(urn.splitNodeUrn(node).loc).toBe(loc);
      expect(urn.parseUrnInput(node)).toBeTruthy();
    });
    // and a request may carry two hundred of them
    withUrnTextBudget(DEFAULT_URN_TEXT_BUDGET, () => {
      for (let i = 0; i < 200; i += 1) urn.splitNodeUrn(node); // ~6 MB of URN text, inside the 8 MiB default
    });
  });
});
