/** hadron-server#9494 (A4 of #9490): the schema text of the memory-only server is the join of its two endpoints' texts. */
import { buildSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import { moduleEndpoints } from '../api/graphql/schema/moduleEndpointSchema.js';
import { MEMORY_ONLY_MODULES } from '../memoryOnly/server.js';
import { joinEndpointTypeDefs, typeDefs } from '../memoryOnly/typeDefs.js';
import { typeDefs as composedTypeDefs } from '../api/graphql/schema/typeDefs.js';

describe('memory-only typeDefs (#9494)', () => {
  const schema = buildSchema(typeDefs);

  it('builds, and carries the root fields of both endpoints', () => {
    const roots = new Set([...Object.keys(schema.getQueryType()!.getFields()), ...Object.keys(schema.getMutationType()!.getFields())]);
    const expected = moduleEndpoints(MEMORY_ONLY_MODULES).flatMap(({ typeDefs: text }) => {
      const own = buildSchema(text);
      return [...Object.keys(own.getQueryType()?.getFields() ?? {}), ...Object.keys(own.getMutationType()?.getFields() ?? {})];
    });
    expect(expected.length).toBeGreaterThan(0);
    for (const field of expected) expect(roots.has(field), field).toBe(true);
  });

  it('has no field of a module above core, which the composed text has', () => {
    for (const field of ['createAgent', 'startAgentSession', 'createChannel']) {
      expect(schema.getMutationType()!.getFields()[field], field).toBeUndefined();
      expect(composedTypeDefs).toContain(field);
    }
  });

  it('refuses a definition that prints two ways on two endpoints', () => {
    const a = { path: '/a', typeDefs: 'extend type Query { x: Int }\nenum E { A }' };
    const b = { path: '/b', typeDefs: 'extend type Query { y: Int }\nenum E { A B }' };
    expect(() => joinEndpointTypeDefs([a, b])).toThrow(/enum|EnumTypeDefinition:E/);
    expect(joinEndpointTypeDefs([a, { path: '/c', typeDefs: 'enum E { A }' }])).toContain('enum E');
  });
});
