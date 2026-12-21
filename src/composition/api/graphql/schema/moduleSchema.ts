/**
 * A module's own schema, as its endpoint serves it (amalit-server#6153, slice Y; decisions D15 and D15a): the schema
 * base (the scalars), the bare root types its part extends, and the module's part of the schema text from its
 * manifest; with the resolvers of that part and the scalar's implementation.
 *
 * The schema stands alone: it names no type of a module above, because the module's part does not (a field that
 * points upward is added to the whole schema by the composition, see ./typeDefs.ts). Building the server fails when
 * the part names a type it does not hold, or when a resolver is given for a field the part does not have.
 */
import { Kind, parse } from 'graphql';
import { dateTimeScalar } from '../../../../shared/api/graphql/schema/dateTimeScalar.js';
import { baseTypeDefs } from '../../../../shared/api/graphql/schema/typeDefs.js';
import type { ModuleGraphql } from '../../../../shared/lib/moduleManifest.js';

const ROOT_TYPES = ['Query', 'Mutation'];

/**
 * The root types the part extends, read from the parsed part and not from its text (#6362): a root type with no field
 * is not a valid schema, so a part that was pruned must be given here already pruned.
 */
export function extendedRootTypes(part: string): string[] {
  const definitions = part.trim() ? parse(part).definitions : [];
  return ROOT_TYPES.filter((root) => definitions.some((definition) => definition.kind === Kind.OBJECT_TYPE_EXTENSION && definition.name.value === root));
}

export function moduleSchemaParts<R extends Readonly<Record<string, unknown>>>(graphql: ModuleGraphql<R>): { typeDefs: string; resolvers: R & { DateTime: typeof dateTimeScalar } } {
  const roots = extendedRootTypes(graphql.typeDefs);
  // A root map that pruning emptied goes with its type. A map that still names a field stays, so a stray resolver is refused.
  const resolvers = Object.fromEntries(Object.entries(graphql.resolvers)
    .filter(([name, fields]) => !ROOT_TYPES.includes(name) || roots.includes(name) || Object.keys(fields as object).length > 0)) as R;
  return {
    typeDefs: [baseTypeDefs, roots.map((root) => `type ${root}`).join('\n'), graphql.typeDefs].join('\n'),
    resolvers: { ...resolvers, DateTime: dateTimeScalar },
  };
}
