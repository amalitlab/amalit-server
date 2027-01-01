/**
 * hadron-server#6898 (slice 34 of #6864), pull request 2: `core`'s schema text is `core`'s own file. What must hold
 * for that text to be served by itself later, and to stay `core`'s until then:
 *
 * - it stands alone over the modules below it: with the scalars and `auth`'s part it is a valid schema, so it names no
 *   type of a module above;
 * - it is a part of the whole schema, and what the whole schema has beyond it on its types is exactly the fields a
 *   module above answers;
 * - its root fields are the ones `core`'s resolver files answer, none missing and none of another module's.
 */
import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSchema, isInputObjectType, isObjectType, Kind, parse, printType, type GraphQLNamedType } from 'graphql';
import { coreTypeDefs } from '../../modules/core/api/graphql/schema/typeDefs.js';
import { buildCoreSchema } from '../../modules/core/test/coreSchema.js';
import { NODE_FIELDS_FROM_ABOVE } from '../../modules/core/api/graphql/schema/nodeFieldGuards.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const whole = buildSchema(typeDefs);
/** The schema core's text makes over the modules below it: the one `buildCoreSchema()` builds for core's own tests. */
const own = buildCoreSchema();
const definitions = parse(coreTypeDefs).definitions;
/** The types core's text defines: type definitions only, not an extension of any kind and not a directive definition. */
const TYPE_DEFINITIONS: readonly string[] = [Kind.OBJECT_TYPE_DEFINITION, Kind.INTERFACE_TYPE_DEFINITION, Kind.UNION_TYPE_DEFINITION, Kind.ENUM_TYPE_DEFINITION, Kind.INPUT_OBJECT_TYPE_DEFINITION, Kind.SCALAR_TYPE_DEFINITION];
const defined = definitions.flatMap((d) => (TYPE_DEFINITIONS.includes(d.kind) && 'name' in d && d.name ? [d.name.value] : []));
const extended = (type: string) => definitions.flatMap((d) => (d.kind === Kind.OBJECT_TYPE_EXTENSION && d.name.value === type ? (d.fields ?? []).map((f) => f.name.value) : []));

/** One line per field of a type, as the schema states it: name, arguments, type. */
function fieldLines(type: GraphQLNamedType | undefined): Map<string, string> {
  if (isInputObjectType(type)) return new Map(Object.values(type.getFields()).map((f) => [f.name, String(f.type)]));
  if (!isObjectType(type)) return new Map();
  return new Map(Object.values(type.getFields()).map((f) => [f.name, `(${f.args.map((a) => `${a.name}: ${String(a.type)}`).join(', ')}): ${String(f.type)}`]));
}

/** The fields the whole schema has on core's types and core's text has not: a module above core answers each. */
const FROM_ABOVE = { Memory: ['agent', 'app', 'appLinksPage'], Node: [...NODE_FIELDS_FROM_ABOVE].sort() };

describe("core's part of the schema text", () => {
  // No count of types, queries or mutations is pinned here: a pull request that adds one to core would have to edit it, and two that
  // write the same new number merge cleanly and leave main red (#7749). The root-field check below holds the root fields by name.
  it('defines its own types and extends only the root types and Organization', () => {
    expect(defined.length).toBeGreaterThan(0);
    const extensions = definitions.filter((d) => d.kind.endsWith('Extension')).map((d) => ('name' in d && d.name ? d.name.value : d.kind));
    expect(extensions.sort()).toEqual(['Mutation', 'Organization', 'Query']);
    expect(extended('Organization').sort()).toEqual(['memories', 'memoriesPage', 'subscriptions', 'subscriptionsPage']); // #9342: and their pages
  });

  it('reads the same in the whole schema, which adds to its types exactly the fields from above', () => {
    const added: Record<string, string[]> = {};
    for (const name of defined) {
      // A type with nothing added from above prints the same in both schemas: its kind, descriptions, fields, arguments, enum values,
      // union members and interfaces. The two with fields from above are held field by field, below.
      if (!(name in FROM_ABOVE)) expect(printType(whole.getType(name)!), name).toBe(printType(own.getType(name)!));
      const mine = fieldLines(own.getType(name));
      const theirs = fieldLines(whole.getType(name));
      for (const [field, line] of mine) expect(theirs.get(field), `${name}.${field}`).toBe(line);
      const more = [...theirs.keys()].filter((field) => !mine.has(field)).sort();
      if (more.length) added[name] = more;
    }
    expect(added).toEqual(FROM_ABOVE);
  });

  it("its root fields are the ones core's resolver files answer", async () => {
    // A resolver file's maps are found by their export names, which end in `Queries` or `Mutations` (`nodeQueries`, `memoryMutations`);
    // a map exported under another name is not seen, and the non-empty check below fails if none is found at all.
    const dir = new URL('../../modules/core/api/graphql/schema/', import.meta.url);
    const answeredByCore = new Set<unknown>();
    for (const file of readdirSync(dir).filter((f) => /^resolvers\..*\.ts$/.test(f) && !f.endsWith('.test.ts'))) {
      const module = (await import(new URL(file, dir).href)) as Record<string, unknown>;
      for (const [name, map] of Object.entries(module)) if (/(Queries|Mutations)$/.test(name)) Object.values(map as object).forEach((fn) => answeredByCore.add(fn));
    }
    for (const root of ['Query', 'Mutation'] as const) {
      const served = Object.entries(resolvers[root]).filter(([, fn]) => answeredByCore.has(fn)).map(([field]) => field);
      expect(served.length, `${root}: core's resolver maps were found`).toBeGreaterThan(0);
      expect(extended(root).sort(), root).toEqual(served.sort());
    }
  });
});
