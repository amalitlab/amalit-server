/**
 * hadron-internal#250 items 2 and 4: the door's charged readers are not a hand-kept list, and a refused read never reaches the library.
 *
 * Every function the door exports must charge its text, or stand on `READS_NO_WHOLE_URN` with the reason. A function added to the
 * library (and so to the door by `export *`) without a charge fails here, as does a stale entry.
 */
import { describe, expect, it, vi } from 'vitest';
import * as door from './urn.js';
import { UrnTextBudgetError, withUrnTextBudget } from './urnTextBudget.js';

const lib = vi.hoisted(() => ({ calls: 0 }));
// The library's specifier appears only here, in vi.mock: urnLibDoor4534.test.ts holds `src/` to one import of it (urn.ts).
vi.mock('@amalit/urn-lib-js', async (importOriginal) => {
  const real = await importOriginal<{ parseUrnV2: (...a: unknown[]) => unknown }>();
  return { ...real, parseUrnV2: (...a: unknown[]) => { lib.calls += 1; return real.parseUrnV2(...a); } };
});

/** Functions that take no whole URN as text: composers write what the server decided, slug validators judge one short part, `parseFor` takes a stored row. */
const READS_NO_WHOLE_URN: Record<string, string> = {
  composeUrnV2: 'composer', composeSecretUrnV2: 'composer', composeAppSecretUrnV2: 'composer', composeAppRunUrnV2: 'composer',
  composeWorkerUrnV2: 'composer', composeTickerUrnV2: 'composer', composeAgentTaskUrnV2: 'composer', composeAppEventUrnV2: 'composer',
  composeGrantUrnV2: 'composer', composeAppKeyUrnV2: 'composer', composeEventCodeUrnV2: 'composer', composeNodeRevUrnV2: 'composer',
  composeDataFragmentV2: 'composer', formatCanonicalUrn: 'composer', composeNodeUrn: 'composer', composeEdgeUrn: 'composer',
  composeInstalledAgentUrn: 'composer', formatUrn: 'composer',
  parseFor: 'takes a stored row', validateAtomShape: 'one short part', validateUserSlug: 'one short part', validateOrgSlug: 'one short part',
  validateUserHandle: 'one short part', validateUrnType: 'a type name', isValidSlug: 'one short part', deriveSlugFromName: 'a name, not a URN',
  normalizeStoredUrnForLookup: 'takes a stored row: emission reads its row\'s stored memory urn (#8793)',
  readingCurrentForm: 'takes a function, not text: it wraps the parsers, which charge (#8229)',
};

const fns = Object.entries(door as unknown as Record<string, unknown>).filter(
  ([, v]) => typeof v === 'function' && !/^class /.test(Function.prototype.toString.call(v)),
) as Array<[string, (...a: unknown[]) => unknown]>;

describe('the URN door charges every reader (#250)', () => {
  for (const [name, fn] of fns) {
    if (name in READS_NO_WHOLE_URN) continue;
    it(`${name} charges its first argument`, () => {
      expect(() => withUrnTextBudget(10, () => fn('a'.repeat(50), 'memory'))).toThrow(UrnTextBudgetError);
    });
  }
  it('every entry on the list is a function the door exports (no stale name)', () => {
    const names = new Set(fns.map(([n]) => n));
    for (const n of Object.keys(READS_NO_WHOLE_URN)) expect(names.has(n), n).toBe(true);
  });
  it('the listed functions really do not charge (a name that charges belongs off the list)', () => {
    for (const [name, fn] of fns) {
      if (!(name in READS_NO_WHOLE_URN)) continue;
      let charged = false;
      try { withUrnTextBudget(10, () => fn('a'.repeat(50), 'memory')); } catch (e) { charged = e instanceof UrnTextBudgetError; }
      expect(charged, name).toBe(false);
    }
  });
});

describe('a refused read never reaches the library parser (#250)', () => {
  it('parseUrnV2 past the budget does not call the library, and one inside it does', () => {
    lib.calls = 0;
    expect(() => withUrnTextBudget(10, () => door.parseUrnV2('hrn:node:acme.example:notes:a:b:c:d'))).toThrow(UrnTextBudgetError);
    expect(lib.calls).toBe(0);
    withUrnTextBudget(1000, () => door.parseUrnV2('hrn:node:acme.example:notes:a'));
    expect(lib.calls).toBe(1);
  });
});
