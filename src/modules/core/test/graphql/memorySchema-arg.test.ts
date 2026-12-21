/**
 * Schema-surface regression for #725 PR B — Memory.schema read field + the
 * updateMemory(schema:) write arg.
 */
import { describe, it, expect } from 'vitest';
import { parse, validate } from 'graphql';
import { buildCoreSchema } from '../coreSchema.js';

const schema = buildCoreSchema();
const errs = (query: string): string[] => validate(schema, parse(query)).map((e) => e.message);

describe('#725 PR B — Memory.schema surface', () => {
  it('updateMemory accepts a schema arg and Memory.schema is selectable', () => {
    expect(errs(`mutation($s: JSON) { updateMemory(ref: "x", schema: $s) { id schema } }`)).toEqual([]);
  });

  it('Memory.schema is a JSON field on the Memory type', () => {
    expect(errs(`mutation { updateMemory(ref: "x") { schema } }`)).toEqual([]);
  });
});
