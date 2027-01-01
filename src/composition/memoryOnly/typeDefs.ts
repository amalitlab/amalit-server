/**
 * hadron-server#9494 (A4 of #9490): the schema text of the memory-only server (`./server.ts`), for the tests of `auth` and
 * `core` that build a schema or an Apollo server from it. The server serves `auth` and `core` as one endpoint each
 * (`moduleEndpoints(MEMORY_ONLY_MODULES)`); this joins those endpoints' texts into one, so a test that reads a type or a
 * field of either module finds what its endpoint serves. A definition both endpoints carry (core's carries the types of
 * `auth` it names, #6898) must print the same on both, or this throws: two texts for one type would mean the test reads a
 * schema the server does not serve. The `extend type Query` and `extend type Mutation` blocks differ by endpoint and are
 * all kept. Nothing above `core` is imported here, so a test that imports this file and nothing else of the composition has
 * no `test-composition` count (#9491).
 */
import { Kind, parse, print, type DefinitionNode } from 'graphql';
import { moduleEndpoints } from '../api/graphql/schema/moduleEndpointSchema.js';
import { MEMORY_ONLY_MODULES } from './server.js';

/** Joins the schema texts of the endpoints given; throws when one named definition prints two ways. */
export function joinEndpointTypeDefs(endpoints: readonly { path: string; typeDefs: string }[]): string {
  const named = new Map<string, string>();
  const out: string[] = [];
  for (const { path, typeDefs } of endpoints) {
    for (const definition of parse(typeDefs).definitions as readonly DefinitionNode[]) {
      const text = print(definition);
      // An extension adds fields to a type and is not a second definition of it: each endpoint's own blocks stay.
      const name = 'name' in definition && definition.name && definition.kind !== Kind.OBJECT_TYPE_EXTENSION ? `${definition.kind}:${definition.name.value}` : undefined;
      if (name === undefined) { out.push(text); continue; }
      const seen = named.get(name);
      if (seen === undefined) { named.set(name, text); out.push(text); continue; }
      if (seen !== text) throw new Error(`memory-only typeDefs: ${name} is another text at ${path}`);
    }
  }
  return out.join('\n');
}

export const typeDefs = joinEndpointTypeDefs(moduleEndpoints(MEMORY_ONLY_MODULES));
