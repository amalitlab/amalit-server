/**
 * A module's own schema, as its endpoint serves it (hadron-server#6153, slice Y; decisions D15 and D15a): the schema
 * base (the scalars), the bare root types its part extends, and the module's part of the schema text from its
 * manifest; with the resolvers of that part and the scalar's implementation.
 *
 * The schema names no type of a module above, because the module's part does not (a field that points upward is added
 * to the whole schema by the composition, see ./typeDefs.ts). It may name a type of a module below it (core names auth's
 * User, Organization and Role): then its endpoint also serves that type, as the module below states it, with the module
 * below's field resolvers, and so every type that one names in turn; never a query or mutation of the module below
 * (#6898, QTT = A, Holger 2026-12-21). A field the part adds to such a type (`extend type Organization`) joins it.
 * Building the server fails when the part names a type that neither it nor a module below holds, when two modules
 * below define one type, or when a resolver is given for a field the schema does not have.
 */
import { isTypeExtensionNode, Kind, parse, print, visit, type DefinitionNode, type DocumentNode } from 'graphql';
import { dateTimeScalar } from '../../../../shared/api/graphql/schema/dateTimeScalar.js';
import { baseTypeDefs } from '../../../../shared/api/graphql/schema/typeDefs.js';
import { mergeResolverMaps, type ModuleGraphql } from '../../../../shared/lib/moduleManifest.js';

const ROOT_TYPES = ['Query', 'Mutation'];
const BUILT_IN_SCALARS = ['String', 'Int', 'Float', 'Boolean', 'ID'];

const parsed = (text: string): readonly DefinitionNode[] => (text.trim() ? parse(text).definitions : []);
const nameOf = (definition: DefinitionNode): string | undefined =>
  'name' in definition && definition.name ? definition.name.value : undefined;
const isExtension = (definition: DefinitionNode): boolean => isTypeExtensionNode(definition);

/**
 * The root types the part extends, read from the parsed part and not from its text (#6362): a root type with no field
 * is not a valid schema, so a part that was pruned must be given here already pruned.
 */
export function extendedRootTypes(part: string): string[] {
  const definitions = parsed(part);
  return ROOT_TYPES.filter((root) => definitions.some((definition) => definition.kind === Kind.OBJECT_TYPE_EXTENSION && definition.name.value === root));
}

/** The names of the types a set of definitions names: field, argument and input field types, interfaces, union members. */
function namedTypesIn(definitions: readonly DefinitionNode[]): Set<string> {
  const names = new Set<string>();
  visit({ kind: Kind.DOCUMENT, definitions } as DocumentNode, { NamedType: (node) => { names.add(node.name.value); } });
  return names;
}

/**
 * #6898 (QTT = A): the types of the modules below that `part` names, and every type those name in turn, as the
 * modules below state them (their definitions and their own extensions); with their field resolvers. No root type
 * comes with them.
 */
export function typesFromBelow(part: string, below: readonly ModuleGraphql[]): { typeDefs: string; resolvers: Record<string, unknown> } {
  const own = parsed(part);
  const defined = new Set([
    ...BUILT_IN_SCALARS, ...ROOT_TYPES,
    ...parsed(baseTypeDefs).map(nameOf),
    ...own.filter((d) => !isExtension(d)).map(nameOf),
  ].filter((name): name is string => name !== undefined));
  // Where each type of the modules below is stated: the one module that defines it, every module that states it
  // (the definer and those that extend it, in any order of the list), and the definitions, the definition first.
  const stated = new Map<string, { definer?: ModuleGraphql; modules: ModuleGraphql[]; definitions: DefinitionNode[] }>();
  for (const module of below) {
    for (const definition of parsed(module.typeDefs)) {
      const name = nameOf(definition);
      if (!name || ROOT_TYPES.includes(name)) continue;
      let entry = stated.get(name);
      if (!entry) stated.set(name, entry = { modules: [], definitions: [] });
      if (!isExtension(definition)) {
        if (entry.definer && entry.definer !== module) throw new Error(`Two modules below define the type ${name}.`);
        entry.definer = module;
        entry.definitions.unshift(definition);
      } else {
        entry.definitions.push(definition);
      }
      if (!entry.modules.includes(module)) entry.modules.push(module);
    }
  }
  const taken: DefinitionNode[] = [];
  const resolvers: Record<string, unknown> = {};
  // A type the part only extends (`extend type Organization`) is named by the extension's name, not by a NamedType,
  // so it is queued from the extensions too.
  const queue = [...namedTypesIn(own), ...own.filter(isExtension).map(nameOf).filter((name): name is string => name !== undefined)];
  const seen = new Set<string>();
  while (queue.length) {
    const name = queue.shift()!;
    if (seen.has(name) || defined.has(name)) continue;
    seen.add(name);
    const entry = stated.get(name);
    if (!entry?.definer) throw new Error(`The module's part names the type ${name}, which neither it nor a module below it defines.`);
    taken.push(...entry.definitions);
    // Every module that states the type gives the resolvers of its own fields; a field two of them resolve is refused.
    const maps = entry.modules
      .map((module) => (module.resolvers as Record<string, unknown>)[name])
      .filter((fields) => fields !== undefined);
    if (maps.length === 1) resolvers[name] = maps[0];
    else if (maps.length > 1) resolvers[name] = mergeResolverMaps(name, ...(maps as object[]));
    queue.push(...namedTypesIn(entry.definitions));
  }
  return { typeDefs: taken.length ? print({ kind: Kind.DOCUMENT, definitions: taken } as DocumentNode) : '', resolvers };
}

export function moduleSchemaParts<R extends Readonly<Record<string, unknown>>>(
  graphql: ModuleGraphql<R>,
  below: readonly ModuleGraphql[] = [],
): { typeDefs: string; resolvers: R & { DateTime: typeof dateTimeScalar } } {
  const roots = extendedRootTypes(graphql.typeDefs);
  // A root map that pruning emptied goes with its type. A map that still names a field stays, so a stray resolver is refused.
  const ownResolvers = Object.fromEntries(Object.entries(graphql.resolvers)
    .filter(([name, fields]) => !ROOT_TYPES.includes(name) || roots.includes(name) || Object.keys(fields as object).length > 0));
  const fromBelow = typesFromBelow(graphql.typeDefs, below);
  // A type of a module below that the part extends gets the part's resolvers for its added fields beside its own; a
  // field both define is refused.
  const resolvers: Record<string, unknown> = { ...fromBelow.resolvers };
  for (const [name, fields] of Object.entries(ownResolvers)) {
    resolvers[name] = name in fromBelow.resolvers && fields && typeof fields === 'object'
      ? mergeResolverMaps(name, fromBelow.resolvers[name] as object, fields as object)
      : fields;
  }
  return {
    // A module with nothing from below (auth) keeps the text it had before #6898, line for line.
    typeDefs: [baseTypeDefs, roots.map((root) => `type ${root}`).join('\n'), ...(fromBelow.typeDefs ? [fromBelow.typeDefs] : []), graphql.typeDefs].join('\n'),
    resolvers: { ...(resolvers as R), DateTime: dateTimeScalar },
  };
}
