/**
 * #7538 (follow-up to #7478): the citation guard names its reference lists by hand. These pins find the lists in
 * `askInputSchema` and `amendInputSchema` by what their items accept, so a list a schema gains and the guard does not check
 * fails here.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { amendInputSchema, askInputSchema, refuseMalformedCitations } from './codec.js';

/** Wrappers that hold one inner schema and change nothing about the shape of what they accept. */
const WRAPPERS = new Set(['optional', 'nullable', 'default', 'prefault', 'nonoptional', 'readonly', 'catch']);

/** The schema under its wrappers: a pipe by its input side, a lazy by what it yields. */
function unwrapped(schema: z.core.$ZodType): z.core.$ZodType {
  let s = schema;
  for (let depth = 0; depth < 32; depth++) {
    const def = s._zod.def as z.core.$ZodTypeDef & { innerType?: z.core.$ZodType; in?: z.core.$ZodType; getter?: () => z.core.$ZodType };
    if (WRAPPERS.has(def.type) && def.innerType) s = def.innerType;
    else if (def.type === 'pipe' && def.in) s = def.in;
    else if (def.type === 'lazy' && def.getter) s = def.getter();
    else return s;
  }
  throw new Error('takesCitations: schema wrappers nest too deep');
}

/**
 * #7648: whether some variant of an item schema is an object that declares a `spec` key. Judged by the shape, not by parsing
 * a bare `{ spec }`, so an item that also needs other fields is still found (the guard reads `item.spec` whatever else the item
 * holds).
 */
function itemDeclaresSpec(item: z.core.$ZodType): boolean {
  const s = unwrapped(item);
  const def = s._zod.def as z.core.$ZodTypeDef & {
    shape?: Record<string, unknown>;
    options?: readonly z.core.$ZodType[];
    left?: z.core.$ZodType;
    right?: z.core.$ZodType;
  };
  switch (def.type) {
    case 'object':
      return Object.hasOwn(def.shape ?? {}, 'spec');
    case 'union':
      return (def.options ?? []).some(itemDeclaresSpec);
    case 'intersection':
      return (def.left !== undefined && itemDeclaresSpec(def.left)) || (def.right !== undefined && itemDeclaresSpec(def.right));
    default:
      return false;
  }
}

/** Whether a field is, under its wrappers, an array whose items carry a `spec` (#7538; by the items' shape since #7648). */
function takesCitations(field: z.core.$ZodType): boolean {
  const s = unwrapped(field);
  const def = s._zod.def as z.core.$ZodTypeDef & { element?: z.core.$ZodType };
  return def.type === 'array' && def.element !== undefined && itemDeclaresSpec(def.element);
}

/**
 * #7648: the finder must not depend on a bare `{ spec }` parsing. A list whose items also need another field still carries a
 * `spec` the guard has to check, so the walk above has to find it; otherwise the `is checked` pins below never run for it.
 */
describe('#7648 takesCitations finds a reference list by its items, not by a bare { spec } parse', () => {
  const spec = z.string();
  it.each([
    ['items that need a field besides spec', z.array(z.strictObject({ spec, note: z.string() }))],
    ['a union variant that needs a field besides spec', z.array(z.union([z.strictObject({ ref: spec }), z.strictObject({ spec, at: z.number() })]))],
    ['a discriminated union variant', z.array(z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('spec'), spec }), z.strictObject({ kind: z.literal('ref'), ref: spec })]))],
    ['items that need a field besides spec, under nullish()', z.array(z.strictObject({ spec, note: z.string() })).max(3).nullish()],
    // Anne's LOCAL P2 at 558ef0cb: one case per branch of the finder that no case reached.
    ['an intersection whose right side declares spec', z.array(z.intersection(z.object({ note: z.string() }), z.object({ spec })))],
    ['an item behind a pipe', z.array(z.object({ spec, note: z.string() }).pipe(z.object({ spec, note: z.string() })))],
    ['an item behind a lazy', z.array(z.lazy(() => z.object({ spec, note: z.string() })))],
  ])('finds %s', (_name, field) => {
    expect(takesCitations(field)).toBe(true);
  });

  it.each([
    ['a list of strings', z.array(z.string()).nullish()],
    ['a list of objects with no spec key', z.array(z.strictObject({ key: z.string(), label: z.string() })).nullish()],
    ['an object (not a list) with a spec key', z.strictObject({ spec }).nullish()],
  ])('does not take %s for a reference list', (_name, field) => {
    expect(takesCitations(field)).toBe(false);
  });
});

describe.each([
  ['askInputSchema', askInputSchema],
  ['amendInputSchema', amendInputSchema],
])('#7538 the citation guard checks every reference list of %s', (_name, schema) => {
  const lists = Object.entries(schema.shape).filter(([, field]) => takesCitations(field)).map(([key]) => key);

  it('finds the reference lists (not an empty walk)', () => {
    expect(lists).toEqual(expect.arrayContaining(['blocks', 'sources', 'specsTouched', 'specsMustChange']));
  });

  it.each(lists)('%s is checked', (list) => {
    expect(() => refuseMalformedCitations({ [list]: [{ spec: 'cor:a\u0000b' }] })).toThrowError(
      expect.objectContaining({ extensions: expect.objectContaining({ code: 'QUESTION_INVALID' }) }),
    );
  });
});
