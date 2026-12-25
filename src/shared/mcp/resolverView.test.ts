import { describe, expect, it } from 'vitest';
import { resolverView } from './resolverView.js';

type Fn = () => string;

describe('resolverView (#6870)', () => {
  it('reads a name from its map when it is used, so a stand-in set on the map later is what runs', () => {
    const queries = { a: () => 'a', b: () => 'b' };
    const view = resolverView<{ a: Fn; b: Fn }>()(queries);
    expect(view.a()).toBe('a');
    const original = queries.a;
    queries.a = () => 'stand-in';
    expect(view.a()).toBe('stand-in');
    queries.a = original;
    expect(view.a()).toBe('a');
  });

  it('holds the names of every map, and a later map wins a shared name, as in a spread', () => {
    const first = { a: () => 'first a', b: () => 'first b' };
    const second = { b: () => 'second b', c: () => 'second c' };
    const view = resolverView<{ a: Fn; b: Fn; c: Fn }>()(first, second);
    expect(Object.keys(view).sort()).toEqual(['a', 'b', 'c']);
    expect([view.a(), view.b(), view.c()]).toEqual(['first a', 'second b', 'second c']);
    expect(view.b).toBe(second.b);
  });

  it('takes its names when it is built: a resolver a map gains later is not on the view', () => {
    const queries: Record<string, Fn> = { a: () => 'a' };
    const view = resolverView<Record<string, Fn>>()(queries);
    queries.late = () => 'late';
    expect('late' in view).toBe(false);
  });

  it('refuses, when the file compiles, a declared name that none of the maps holds', () => {
    const queries = { a: () => 'a' };
    const mutations = { m: () => 'm' };
    // Held by one of the two maps: compiles.
    expect(resolverView<{ a: Fn; m: Fn }>()(queries, mutations).m()).toBe('m');
    // @ts-expect-error `missing` is in neither map, so the call does not type-check (tsc verifies this line fails).
    const view = resolverView<{ a: Fn; missing: Fn }>()(queries, mutations);
    expect(view.missing).toBeUndefined();
  });
});
