/**
 * amalit-server#6898, pull request 3: the rules of `typesFromBelow` and `moduleEndpoints` that today's modules do not
 * reach (no module above core states a part of the API, and auth's part has no type a deployment switch removes), pinned
 * on modules made up for the test. Each test here kills one mutant the endpoint pins let live.
 */
import { buildSchema } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineModule } from '../../../../shared/lib/moduleManifest.js';
import { moduleEndpoints } from './deploymentSchema.js';
import { typesFromBelow } from './moduleSchema.js';

afterEach(() => vi.unstubAllEnvs());

const userField = () => 'x';
const low = defineModule({
  name: 'low',
  graphql: {
    version: 'v1',
    typeDefs: 'extend type Query { lowRoot: Int }\ntype Person { id: ID! signature: SigningRequest }\ntype SigningRequest { id: ID! }',
    resolvers: { Query: { lowRoot: () => 1 }, Person: { id: userField } },
  },
});
const mid = defineModule({
  name: 'mid',
  graphql: { version: 'v1', typeDefs: 'extend type Query { person: Person }', resolvers: { Query: { person: () => null } } },
});
const high = defineModule({
  name: 'high',
  graphql: { version: 'v1', typeDefs: 'extend type Query { highRoot: Gadget }\ntype Gadget { id: ID! }\nextend type Person { gadget: Gadget }', resolvers: { Query: { highRoot: () => null } } },
});

const endpoint = (path: string) => moduleEndpoints([low, mid, high]).find((e) => e.path === path)!;

describe('the types from below (#6898, QTT = A)', () => {
  it('come only from the modules before it in the list: nothing of a module above reaches a lower endpoint', () => {
    const schema = buildSchema(endpoint('/mid/v1/graphql').typeDefs);
    expect(schema.getType('Person')).toBeDefined();
    expect(schema.getType('Gadget')).toBeUndefined();
    expect(Object.keys((schema.getType('Person') as { getFields(): object }).getFields())).not.toContain('gadget');
    expect(Object.keys(schema.getQueryType()!.getFields())).toEqual(['person']);
    expect(endpoint('/mid/v1/graphql').resolvers).toHaveProperty('Person.id', userField);
  });

  it('are pruned by the deployment switches as the part itself is', () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    expect(buildSchema(endpoint('/mid/v1/graphql').typeDefs).getType('SigningRequest')).toBeDefined();
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    const schema = buildSchema(endpoint('/mid/v1/graphql').typeDefs);
    expect(schema.getType('SigningRequest')).toBeUndefined();
    expect(Object.keys((schema.getType('Person') as { getFields(): object }).getFields())).toEqual(['id']);
  });

  it('refuse a part that names a type neither it nor a module below defines', () => {
    expect(() => typesFromBelow('extend type Query { thing: Nowhere }', [low.graphql!])).toThrow(/names the type Nowhere/);
  });

  it('refuse two modules below that both define one type', () => {
    const twin = defineModule({ name: 'twin', graphql: { version: 'v1', typeDefs: 'type Person { id: ID! }', resolvers: {} } });
    expect(() => typesFromBelow('extend type Query { person: Person }', [low.graphql!, twin.graphql!])).toThrow(/Two modules below define the type Person/);
  });
});
