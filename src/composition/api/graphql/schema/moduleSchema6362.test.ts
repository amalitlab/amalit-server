/**
 * hadron-server#6362: a module's bare `type Query` / `type Mutation` is decided on its parsed, pruned part. Decided on
 * the raw text, a module whose every field of a root is switched off would be left with an empty root type, and the
 * server would refuse to start.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, validateSchema } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { defineModule } from '../../../../shared/lib/moduleManifest.js';
import { moduleDeploymentSchema, moduleEndpoints } from './deploymentSchema.js';

afterEach(() => vi.unstubAllEnvs());

const switches = (on: 'true' | 'false') => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', on);
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', on);
};

/** `myPasskeys` goes with the registration switch (its type), `createGrant` with the signing switch (its name). */
const switched = {
  version: 'v1',
  typeDefs: 'type PasskeyCredential { id: ID! }\nextend type Query { myPasskeys: [PasskeyCredential!]! }\nextend type Mutation { createGrant: String }',
  resolvers: { Query: { myPasskeys: () => [] }, Mutation: { createGrant: () => null } },
};

async function starts(parts: ReturnType<typeof moduleDeploymentSchema>) {
  const server = new ApolloServer(parts as never);
  await server.start();
  await server.stop();
}

describe('#6362: the bare root types of a module endpoint', () => {
  it('a module whose every root field is switched off builds: it is served no endpoint', () => {
    switches('false');
    expect(moduleEndpoints([defineModule({ name: 'off', graphql: switched })])).toEqual([]);
  });

  it('a part that never declared a root is not taken for a switched-off one', async () => {
    switches('false');
    const [endpoint] = moduleEndpoints([defineModule({ name: 'quiet', graphql: { version: 'v1', typeDefs: 'type Lone { n: Int }', resolvers: {} } })]);
    await expect(starts(endpoint as never)).rejects.toThrow('Query root type must be provided');
  });

  it('a root whose every field is switched off is left out; the other one is served', async () => {
    switches('false');
    const parts = moduleDeploymentSchema({
      version: 'v1',
      typeDefs: 'extend type Query { kept: Int }\nextend type Mutation { createGrant: String }',
      resolvers: { Query: { kept: () => 1 }, Mutation: { createGrant: () => null } },
    });
    await starts(parts);
    const schema = buildSchema(parts.typeDefs);
    expect(validateSchema(schema)).toEqual([]);
    expect(schema.getMutationType()).toBeUndefined();
    expect(Object.keys(parts.resolvers).sort()).toEqual(['DateTime', 'Query']);
  });

  it('control: with the switches on, the endpoint is served with both roots and their resolvers', async () => {
    switches('true');
    const [parts] = moduleEndpoints([defineModule({ name: 'on', graphql: switched })]);
    expect(parts.path).toBe('/on/v1/graphql');
    await starts(parts);
    expect(validateSchema(buildSchema(parts.typeDefs))).toEqual([]);
    expect(Object.keys(parts.resolvers).sort()).toEqual(['DateTime', 'Mutation', 'Query']);
  });

  it('the words `extend type Mutation` in a description declare no Mutation type', async () => {
    switches('true');
    const parts = moduleDeploymentSchema({
      version: 'v1',
      typeDefs: 'extend type Query {\n  """Unlike what you might expect, there is no extend type Mutation here."""\n  kept: Int\n}',
      resolvers: {},
    });
    await starts(parts);
    expect(buildSchema(parts.typeDefs).getMutationType()).toBeUndefined();
  });
});
