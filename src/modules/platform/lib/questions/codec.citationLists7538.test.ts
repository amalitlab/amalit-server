/**
 * #7538 (follow-up to #7478): the citation guard names its reference lists by hand. These pins find the lists in
 * `askInputSchema` and `amendInputSchema` by what their items accept, so a list a schema gains and the guard does not check
 * fails here.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { amendInputSchema, askInputSchema, refuseMalformedCitations } from './codec.js';

/** Whether a field is, under its optional / nullable wrappers, an array whose items accept `{ spec }`. */
function takesCitations(field: z.core.$ZodType): boolean {
  let s = field;
  while (s instanceof z.ZodOptional || s instanceof z.ZodNullable) s = s.unwrap();
  return s instanceof z.ZodArray && z.safeParse(s.element, { spec: 'cor:api:260' }).success;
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
