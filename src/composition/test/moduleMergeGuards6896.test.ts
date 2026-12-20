/**
 * hadron-server#6896 (PR 1 seats: BLIND F1, BLIND F4 / LOCAL F1): a manifest merges its own resolver maps, and the
 * composition merges the manifests' cost entries, without letting a repeated key silently win.
 */
import { describe, expect, it } from 'vitest';
import { mergeResolverMaps } from '../../shared/lib/moduleManifest.js';
import { FIXED_FIELD_COST, FIXED_LIST_SIZE, withModuleEntries } from '../api/graphql/admissionComplexity.js';
import { moduleManifests } from '../modules.js';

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

  it('specs\' manifest loads, so no field repeats among its Query or Mutation maps (the merge would throw)', () => {
    const { Query, Mutation } = moduleManifests.specs.schema;
    expect(Object.keys(Query).length).toBeGreaterThan(0);
    expect(Object.keys(Mutation).length).toBeGreaterThan(0);
  });
});

describe('#6896 the cost tables take each module entry once', () => {
  it('carries specs\' entries from its manifest', () => {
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
