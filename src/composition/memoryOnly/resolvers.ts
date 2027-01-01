/**
 * hadron-server#9492 (A2 of #9490): the resolver map of the memory-only server (`./server.ts`), for the tests of `auth`
 * and `core` that call resolvers directly. The server serves `auth` and `core` as one endpoint each
 * (`moduleEndpoints(MEMORY_ONLY_MODULES)`); this joins those endpoints' maps by type name, so a test that calls a field
 * of either module gets the function that endpoint serves. A type both endpoints carry (core's carries the types of
 * `auth` it names, #6898) must give each field the same function, or this throws: two answers for one field would mean
 * the test runs code the server does not. Nothing above `core` is imported here, so a test that imports this file and
 * nothing else of the composition has no `test-composition` count (#9491).
 */
import { GraphQLScalarType } from 'graphql';
import { moduleEndpoints } from '../api/graphql/schema/moduleEndpointSchema.js';
import { MEMORY_ONLY_MODULES } from './server.js';
import type { authResolvers } from '../../modules/auth/api/graphql/schema/resolvers.js';
import type { coreResolvers } from '../../modules/core/api/graphql/schema/resolvers.js';

export type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';

type FieldMap = Record<string, unknown>;

/** Joins the resolver maps of the endpoints given, by type name; throws when one field has two functions. */
export function joinEndpointResolvers(endpoints: readonly { path: string; resolvers: unknown }[]): Record<string, FieldMap> {
  const joined: Record<string, FieldMap> = {};
  for (const { path, resolvers } of endpoints) {
    for (const [type, fields] of Object.entries(resolvers as Record<string, unknown>)) {
      // A scalar (DateTime) is one object, not a field map: the same instance on every endpoint.
      if (fields instanceof GraphQLScalarType) {
        if (type in joined && !((joined[type] as unknown) instanceof GraphQLScalarType)) throw new Error(`memory-only resolvers: ${type} is a scalar and a field map at ${path}`);
        if (type in joined && (joined[type] as unknown) !== fields) throw new Error(`memory-only resolvers: the scalar ${type} is another instance at ${path}`);
        joined[type] = fields as unknown as FieldMap;
        continue;
      }
      // Anything else must be a plain field map; a shape this join does not know is refused, not guessed at.
      if (!fields || typeof fields !== 'object' || Object.getPrototypeOf(fields) !== Object.prototype) {
        throw new Error(`memory-only resolvers: ${type} at ${path} is neither a scalar nor a plain field map`);
      }
      if (type in joined && (joined[type] as unknown) instanceof GraphQLScalarType) throw new Error(`memory-only resolvers: ${type} is a scalar and a field map at ${path}`);
      const into = (joined[type] ??= {});
      for (const [field, fn] of Object.entries(fields as FieldMap)) {
        if (field in into && into[field] !== fn) throw new Error(`memory-only resolvers: ${type}.${field} has another function at ${path}`);
        into[field] = fn;
      }
    }
  }
  return joined;
}

/**
 * Typed as the two modules' own maps joined, as the composed map is typed from the modules' slices, so a test's
 * `resolvers.Query.x(...)` infers what it did. The value is what the endpoints serve (`joinEndpointResolvers`). The cast
 * is held by `src/composition/test/memoryOnlyResolvers9492.test.ts`: the value is the two maps with each field's own
 * function, less only the fields a deployment switch takes off the endpoints (`pruneForDeployment`: the passkey and signing
 * fields while `PASSKEY_SIGNING_ENABLED` is off), and holds nothing else. Those are the only fields the type names that
 * the value lacks; calling one throws a TypeError.
 */
export type MemoryOnlyResolvers = typeof authResolvers & typeof coreResolvers;
export const resolvers = joinEndpointResolvers(moduleEndpoints(MEMORY_ONLY_MODULES)) as unknown as MemoryOnlyResolvers;
