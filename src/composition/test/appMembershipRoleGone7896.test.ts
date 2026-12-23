/**
 * #7896 (follow-up of #4574): the `AppMembershipRole` enum leaves the GraphQL SDL and `composition/index.d.ts`. No field, argument or return
 * type used it after #7791 (`App.role` and the `role` argument) and #7895 (the column and its database enum), so no operation could name it.
 *
 * 1. The schema has no type of that name, and nothing in the SDL text still mentions it (a doc comment included).
 * 2. A client that still declares a variable of that type gets a validation error, as for any unknown type; a query that selects `App` fields
 *    is untouched.
 * 3. The TypeScript declaration is gone too.
 *
 * The exact set of names that left (the enum and its four values, nothing else) is held by `mintFieldsLeaveSchema6253.test.ts` (LATER_REMOVALS).
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('#7896 the AppMembershipRole enum is gone', () => {
  it('the schema has no such type, and the SDL text does not name it', () => {
    expect(buildSchema(typeDefs).getType('AppMembershipRole')).toBeUndefined();
    expect(typeDefs).not.toContain('AppMembershipRole');
  });

  it('a client that declares a variable of the type gets a validation error; a plain App selection is valid', () => {
    const schema = buildSchema(typeDefs);
    const old = validate(schema, parse('query ($r: AppMembershipRole) { __typename }'));
    // graphql-js may append "Did you mean ..." to this message when a similarly named type exists: match the start only.
    expect(old.map((e) => e.message).some((m) => m.startsWith('Unknown type "AppMembershipRole".'))).toBe(true);
    expect(validate(schema, parse('{ __typename }'))).toEqual([]);
    // A selection of real `App` fields stays valid.
    expect(validate(schema, parse('{ app(ref: "x") { id name } }'))).toEqual([]);
  });

  it('composition/index.d.ts no longer declares it', async () => {
    const dts = await readFile(resolve(here, '../index.d.ts'), 'utf8');
    expect(dts).not.toContain('AppMembershipRole');
  });
});
