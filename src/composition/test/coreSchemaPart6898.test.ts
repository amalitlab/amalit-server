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
import { buildSchema, isInputObjectType, isObjectType, Kind, parse, type GraphQLNamedType } from 'graphql';
import { authTypeDefs } from '../../modules/auth/api/graphql/schema/typeDefs.js';
import { coreTypeDefs } from '../../modules/core/api/graphql/schema/typeDefs.js';
import { NODE_FIELDS_FROM_ABOVE } from '../../modules/core/api/graphql/schema/nodeFieldGuards.js';
import { baseTypeDefs } from '../../shared/api/graphql/schema/typeDefs.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const whole = buildSchema(typeDefs);
const own = buildSchema([baseTypeDefs, 'type Query\ntype Mutation', authTypeDefs, coreTypeDefs].join('\n'));
const definitions = parse(coreTypeDefs).definitions;
/** The types core's text defines, not the ones it extends. */
const defined = definitions.flatMap((d) => (d.kind !== Kind.OBJECT_TYPE_EXTENSION && 'name' in d && d.name ? [d.name.value] : []));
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
  it('defines 207 types and extends only the root types and Organization', () => {
    expect(defined).toHaveLength(207);
    const extensions = definitions.filter((d) => d.kind === Kind.OBJECT_TYPE_EXTENSION).map((d) => d.name.value);
    expect(extensions.sort()).toEqual(['Mutation', 'Organization', 'Query']);
    expect(extended('Organization').sort()).toEqual(['memories', 'subscriptions']);
  });

  it('reads the same in the whole schema, which adds to its types exactly the fields from above', () => {
    const added: Record<string, string[]> = {};
    for (const name of defined) {
      const mine = fieldLines(own.getType(name));
      const theirs = fieldLines(whole.getType(name));
      for (const [field, line] of mine) expect(theirs.get(field), `${name}.${field}`).toBe(line);
      const more = [...theirs.keys()].filter((field) => !mine.has(field)).sort();
      if (more.length) added[name] = more;
    }
    expect(added).toEqual(FROM_ABOVE);
  });

  it("its root fields are the ones core's resolver files answer", async () => {
    const dir = new URL('../../modules/core/api/graphql/schema/', import.meta.url);
    const answeredByCore = new Set<unknown>();
    for (const file of readdirSync(dir).filter((f) => /^resolvers\..*\.ts$/.test(f) && !f.endsWith('.test.ts'))) {
      const module = (await import(new URL(file, dir).href)) as Record<string, unknown>;
      for (const [name, map] of Object.entries(module)) if (/(Queries|Mutations)$/.test(name)) Object.values(map as object).forEach((fn) => answeredByCore.add(fn));
    }
    for (const root of ['Query', 'Mutation'] as const) {
      const served = Object.entries(resolvers[root]).filter(([, fn]) => answeredByCore.has(fn)).map(([field]) => field);
      expect(extended(root).sort(), root).toEqual(served.sort());
    }
    expect([extended('Query').length, extended('Mutation').length]).toEqual([42, 78]);
  });
});
