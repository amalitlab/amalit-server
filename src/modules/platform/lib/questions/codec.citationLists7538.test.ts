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
