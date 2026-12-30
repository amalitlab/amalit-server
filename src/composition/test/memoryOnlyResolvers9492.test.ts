/**
 * hadron-server#9492 (A2 of #9490): the memory-only resolver map that the tests of `auth` and `core` take in place of the
 * composed one. It is what the memory-only server's endpoints serve, joined by type name, and nothing of a module above
 * `core`.
 */
import { describe, expect, it } from 'vitest';
import { moduleEndpoints } from '../api/graphql/schema/moduleEndpointSchema.js';
import { resolvers as composed } from '../api/graphql/schema/resolvers.js';
import { MEMORY_ONLY_MODULES } from '../memoryOnly/server.js';
import { joinEndpointResolvers, resolvers } from '../memoryOnly/resolvers.js';

const map = resolvers as unknown as Record<string, Record<string, unknown>>;

describe('#9492 the memory-only resolver map', () => {
  it('serves every root field of both memory-only endpoints, each with the function its endpoint serves', () => {
    const endpoints = moduleEndpoints(MEMORY_ONLY_MODULES);
    expect(endpoints.map((e) => e.path)).toHaveLength(2);
    let fields = 0;
    for (const { resolvers: served } of endpoints) {
      for (const root of ['Query', 'Mutation'] as const) {
        for (const [field, fn] of Object.entries((served as Record<string, Record<string, unknown>>)[root] ?? {})) {
          expect(map[root][field], `${root}.${field}`).toBe(fn);
          fields++;
        }
      }
    }
    expect(fields).toBeGreaterThan(50);
  });

  it('has no field of a module above core, which the composed map has', () => {
    const composedMutation = (composed as unknown as Record<string, Record<string, unknown>>).Mutation;
    for (const field of ['createAgent', 'startAgentSession', 'createChannel']) {
      expect(typeof composedMutation[field], field).toBe('function');
      expect(map.Mutation[field], field).toBeUndefined();
    }
  });

  it('joins a type both endpoints carry when each field has one function, and throws when a field has two', () => {
    const f = () => 1;
    const g = () => 2;
    expect(joinEndpointResolvers([{ path: '/a', resolvers: { User: { id: f } } }, { path: '/b', resolvers: { User: { id: f }, Query: { me: g } } }])).toEqual({ User: { id: f }, Query: { me: g } });
    expect(() => joinEndpointResolvers([{ path: '/a', resolvers: { User: { id: f } } }, { path: '/b', resolvers: { User: { id: g } } }])).toThrow('memory-only resolvers: User.id has another function at /b');
  });
});
