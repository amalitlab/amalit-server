/**
 * #6388 — the Agent's option to decline the App's shared memory is gone
 * (cor:dmo:060:14). The GraphQL surface no longer declares the field, its
 * type or its enum.
 */
import { describe, it, expect } from 'vitest';
import { buildSchema } from 'graphql';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';

describe('#6388 memoryProvisioning removed from the SDL', () => {
  const schema = buildSchema(typeDefs as unknown as string);
  it('has no MemoryProvisioning type, AppMemoryKind enum or Agent.memoryProvisioning', () => {
    expect(schema.getType('MemoryProvisioning')).toBeUndefined();
    expect(schema.getType('AppMemoryKind')).toBeUndefined();
    expect((schema.getType('Agent') as any).getFields().memoryProvisioning).toBeUndefined();
  });
  it('keeps installationPolicy', () => {
    expect((schema.getType('Agent') as any).getFields().installationPolicy).toBeDefined();
  });
});
