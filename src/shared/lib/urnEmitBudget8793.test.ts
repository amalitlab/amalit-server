/**
 * #8793: emitting a URN from a stored row charges nothing to the request's URN-text budget, and a budget refusal is never
 * logged as a stored row to repair.
 *
 * A long list read emits one node URN per row from the row's stored memory urn. When that read was counted, the read ran
 * the budget out, and from then on `safeEmit` caught every refusal and logged "The STORED value needs repair" for a valid
 * row (about a thousand lines per read on the team server).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { chargeUrnText, UrnTextBudgetError, urnTextUsed, withUrnTextBudget } from './urnTextBudget.js';
import { normalizeUrnForLookup } from './urn.js';
import { safeEdgeUrnV2, safeNodeUrnV2Result, nodeUrnRoundTrips } from './urnEmit.js';

const inject = vi.hoisted(() => ({ budgetError: null as null | (() => Error) }));
// Only to reach (b) once (a) holds: with emission uncounted, nothing on the emit path charges the budget, so the one way to
// see what `safeEmit` does with the refusal is to have the composer throw it.
vi.mock('./urn.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./urn.js')>();
  return {
    ...real,
    composeUrnV2: (...a: Parameters<typeof real.composeUrnV2>) => {
      if (inject.budgetError) throw inject.budgetError();
      return real.composeUrnV2(...a);
    },
  };
});

const MEM = 'hadronmemory.com:hadron-dev-team-shared';
const loc = (i: number): string => `chats:team:messages:${String(i).padStart(6, '0')}`;
const NEEDS_REPAIR = /needs repair/;

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  inject.budgetError = null;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

const warned = (): string[] => warn.mock.calls.map((c) => c.map(String).join(' '));

describe('#8793 (a): emission from stored rows is not counted', () => {
  it('a loop that would have spent a small budget serves every URN strictly, with no refusal and no log line', () => {
    // 100 units: on main one emit of this memory charged 39, so the third row already fell back.
    withUrnTextBudget(100, () => {
      for (let i = 0; i < 2000; i += 1) {
        const node = safeNodeUrnV2Result(MEM, loc(i));
        expect(node).toEqual({ urn: `hrn:node:${MEM}:${loc(i)}`, fellBack: false });
        // The edge door has no Result form; a fallback is the same string, so the no-log assertion below carries it.
        expect(safeEdgeUrnV2(MEM, `e${i}`)).toBe(`hrn:edge:${MEM}:e${i}`);
      }
      expect(urnTextUsed()).toBe(0);
    });
    expect(warned()).toEqual([]);
  });

  it('nodeUrnRoundTrips reads the stored memory urn without a charge too', () => {
    withUrnTextBudget(10, () => {
      for (let i = 0; i < 50; i += 1) expect(nodeUrnRoundTrips(MEM, loc(i))).toBe(true);
      expect(urnTextUsed()).toBe(0);
    });
    expect(warned()).toEqual([]);
  });

  it('client text is still counted where it is read: the door reader charges, and past the budget it refuses', () => {
    withUrnTextBudget(100, () => {
      normalizeUrnForLookup(MEM);
      expect(urnTextUsed()).toBe(MEM.length);
      expect(() => normalizeUrnForLookup('x'.repeat(100))).toThrow(UrnTextBudgetError);
    });
  });

  it('once client text has spent the budget, an emit still serves its row strictly and logs nothing; the next client read refuses', () => {
    withUrnTextBudget(50, () => {
      expect(() => chargeUrnText('c'.repeat(51))).toThrow(UrnTextBudgetError);
      expect(safeNodeUrnV2Result(MEM, loc(1))).toEqual({ urn: `hrn:node:${MEM}:${loc(1)}`, fellBack: false });
      expect(() => normalizeUrnForLookup('a:b')).toThrow(UrnTextBudgetError);
    });
    expect(warned()).toEqual([]);
  });
});

describe('#8793 (b): safeEmit lets a budget refusal through and never logs it as a row to repair', () => {
  it('node and edge: the refusal is rethrown as itself, with no log line', () => {
    inject.budgetError = () => new UrnTextBudgetError(100);
    for (const emit of [() => safeNodeUrnV2Result(MEM, loc(1)), () => safeEdgeUrnV2(MEM, 'e1')]) {
      let thrown: unknown;
      try { emit(); } catch (e) { thrown = e; }
      expect(thrown).toBeInstanceOf(UrnTextBudgetError);
      expect((thrown as UrnTextBudgetError).extensions.code).toBe('QUERY_TOO_COMPLEX');
    }
    expect(warned()).toEqual([]);
  });

  it('any other throw from the composer still falls back and warns once (the control for the injection)', () => {
    inject.budgetError = () => new Error('not the budget');
    expect(safeNodeUrnV2Result(MEM, loc(1))).toEqual({ urn: `hrn:node:${MEM}:${loc(1)}`, fellBack: true });
    expect(warned()).toHaveLength(1);
    expect(warned()[0]).toMatch(NEEDS_REPAIR);
  });
});

describe('#8793: a real bad stored row still warns once and falls back, as before', () => {
  it('an empty edge loc', () => {
    expect(withUrnTextBudget(1_000_000, () => safeEdgeUrnV2(MEM, ''))).toBe(`hrn:edge:${MEM}:`);
    expect(warned()).toHaveLength(1);
    expect(warned()[0]).toMatch(NEEDS_REPAIR);
  });

  it('a doubled colon in a node loc', () => {
    expect(withUrnTextBudget(1_000_000, () => safeNodeUrnV2Result(MEM, 'a::b'))).toEqual({ urn: `hrn:node:${MEM}:a::b`, fellBack: true });
    expect(warned()).toHaveLength(1);
    expect(warned()[0]).toMatch(NEEDS_REPAIR);
  });
});
