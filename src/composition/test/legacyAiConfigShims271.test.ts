/**
 * #271 (Holger's answer A to QJB): the legacy AI-config operations `agentAIConfig`, `appAIConfig` and
 * `updateAgentAIConfig` leave the GraphQL schema. `clearAgentAIConfig` (cor:dmo:050:13), the `updateApp`
 * AI arguments and the Agent/App AI fields stay.
 */
import { ApolloServer } from '@apollo/server';
import { buildSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { schemaCoordinates } from './schemaCoordinates6253.js';

const REMOVED_ROOTS = ['Query.agentAIConfig', 'Query.appAIConfig', 'Mutation.updateAgentAIConfig'];

const REMOVED_CALLS = [
  '{ agentAIConfig(agentRef: "x") { apiKey } }',
  '{ appAIConfig(appRef: "x") { apiKey } }',
  'mutation { updateAgentAIConfig(agentRef: "x", provider: "p", model: "m") { id } }',
];

const KEPT_CALLS = [
  '{ agent(ref: "x") { aiProvider aiModel hasAiApiKey aiApiKeyPreview } }',
  '{ app(ref: "x") { aiProvider aiModel hasAiApiKey } }',
  'mutation { clearAgentAIConfig(agentRef: "x") { id } }',
  'mutation { clearAppAIConfig(appRef: "x") }',
  'mutation { updateApp(appRef: "x", aiProvider: "p", aiModel: "m", aiApiKey: "k") { id } }',
  '{ resolveAIConfig(name: "default", appRef: "x") { apiKey provider model } }',
];

describe('#271 the legacy AI-config operations leave the schema', () => {
  it('has none of the three operations or their arguments', () => {
    const left = schemaCoordinates(typeDefs).filter((c) => REMOVED_ROOTS.some((r) => c === r || c.startsWith(`${r}(`)));
    expect(left).toEqual([]);
  });

  it('refuses a client that still sends one, before any resolver runs', async () => {
    let ran = 0;
    const count = () => {
      ran += 1;
      return null;
    };
    const server = new ApolloServer({
      typeDefs,
      resolvers: { Query: { agentAIConfig: count, appAIConfig: count }, Mutation: { updateAgentAIConfig: count } },
      // A resolver for a field the schema lacks is this test's subject, not a startup fault.
      resolverValidationOptions: { requireResolversToMatchSchema: 'ignore' },
    } as ConstructorParameters<typeof ApolloServer>[0]);
    for (const query of REMOVED_CALLS) {
      const response = await server.executeOperation({ query });
      if (response.body.kind !== 'single') throw new Error('expected a single result');
      expect(response.body.singleResult.errors?.[0]?.extensions?.code, query).toBe('GRAPHQL_VALIDATION_FAILED');
      expect(response.http.status, query).toBe(400);
    }
    expect(ran).toBe(0);
  });

  it('keeps the reads and writes the ruling keeps', () => {
    const schema = buildSchema(typeDefs);
    for (const query of KEPT_CALLS) {
      expect(validate(schema, parse(query)).map((e) => e.message), query).toEqual([]);
    }
  });
});
