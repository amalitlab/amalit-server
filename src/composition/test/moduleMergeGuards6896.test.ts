/**
 * hadron-server#6896 (PR 1 seats: BLIND F1, BLIND F4 / LOCAL F1): a manifest merges its own resolver maps, and the
 * composition merges the manifests' cost entries, without letting a repeated key silently win.
 */
import { describe, expect, it } from 'vitest';
import { mergeResolverMaps } from '../../shared/lib/moduleManifest.js';
import { withModuleEntries } from '../api/graphql/admissionComplexity.js';
import { moduleManifests } from '../modules.js';
import { FIXED_FIELD_COST, FIXED_LIST_SIZE } from '../api/graphql/fullAdmissionTables.js';

describe('#6896 a module merges its resolver maps with no field twice', () => {
  it('keeps every field of maps that do not overlap, in order', () => {
    const a = { one: 1, two: 2 };
    const b = { three: 3 };
    expect(mergeResolverMaps('m.Query', a, b)).toEqual({ one: 1, two: 2, three: 3 });
    expect(Object.keys(mergeResolverMaps('m.Query', a, b))).toEqual(['one', 'two', 'three']);
  });

  it('refuses a field two maps define, naming it', () => {
    expect(() => mergeResolverMaps('specs.Mutation', { retireSpec: 1 }, { retireSpec: 2 })).toThrow(/specs\.Mutation: the field retireSpec/);
  });

  // LOCAL delta F1 on #7476: with Query back to a plain spread every pin above still passed. The manifest merges
  // both roots with the guard.
  it('specs\' manifest merges its Query and Mutation maps with the guard, not a spread', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../modules/specs/module.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/Query:\s*mergeResolverMaps\('specs\.Query'/);
    expect(src).toMatch(/Mutation:\s*mergeResolverMaps\('specs\.Mutation'/);
  });

  it('specs\' manifest loads, so no field repeats among its Query or Mutation maps (the merge would throw)', () => {
    const { Query, Mutation } = moduleManifests.specs.composedResolvers;
    expect(Object.keys(Query).length).toBeGreaterThan(0);
    expect(Object.keys(Mutation).length).toBeGreaterThan(0);
  });
});

describe('#6896 the cost tables take each module entry once', () => {
  it('carries specs\' entries from its manifest', () => {
    // BLIND delta N1 on #7476: both sides undefined would pass the comparison, so each entry must be there.
    expect(FIXED_LIST_SIZE['SpecDocument.entries']).toBeDefined();
    expect(FIXED_FIELD_COST['Query.specDocument']).toBeDefined();
    expect(FIXED_LIST_SIZE['SpecDocument.entries']).toBe(moduleManifests.specs.admission.fixedListSize['SpecDocument.entries']);
    expect(FIXED_FIELD_COST['Query.specDocument']).toBe(moduleManifests.specs.admission.fixedFieldCost['Query.specDocument']);
  });

  it('refuses an entry stated twice, by two modules or by a module and the table', () => {
    const m = (name: string, cost: Record<string, number>) => ({ name, admission: { fixedFieldCost: cost } });
    expect(() => withModuleEntries('fixedFieldCost', {}, [m('a', { 'Query.x': 1 }), m('b', { 'Query.x': 2 })])).toThrow(/Query\.x is stated twice \(module b\)/);
    expect(() => withModuleEntries('fixedFieldCost', { 'Query.x': 1 }, [m('a', { 'Query.x': 2 })])).toThrow(/Query\.x is stated twice \(module a\)/);
    expect(withModuleEntries('fixedFieldCost', { 'Query.y': 1 }, [m('a', { 'Query.x': 2 })])).toEqual({ 'Query.y': 1, 'Query.x': 2 });
  });
});
