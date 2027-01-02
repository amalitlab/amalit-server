/**
 * amalit-server#10127 item 1 (Xenophon's ruling on #10134): the refusal for a registry that applied a suspension change but answered a state word outside the
 * three reaches the administrator through the real endpoint's formatter. A plain Error would read "Internal server error." there (cor:api:260:01), which is why
 * the pin runs through `formatGraphQLError`: it lives in the composition's tests because a fed test may not import core's formatter.
 */
import { ApolloServer } from '@apollo/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { formatGraphQLError } from '../../modules/core/api/graphql/formatError.js';
import { provisionEmailUser } from '../../modules/auth/auth/userProvision.js';
import { joinFake, leaveFake } from '../../modules/fed/test/registryFixture.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
let admin: string;
let person: string;
let identityId: string;

const ctxOf = (userId: string): Context =>
  ({ workerCredential: null, db, userId, roles: ['ADMIN'], portalHumanUserId: userId, login: { method: 'email', at: Date.now() } }) as unknown as Context;

async function runWithWord(field: 'suspendIdentity' | 'unsuspendIdentity', word: string) {
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const real = await inner(input, init);
    if (!/\/v1\/identities\/(un)?suspend$/.test(String(input instanceof Request ? input.url : input))) return real;
    return new Response(JSON.stringify({ state: word }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const response = await server.executeOperation({ query: `mutation ($u: String!) { ${field}(userRef: $u) { state } }`, variables: { u: person } }, { contextValue: ctxOf(admin) });
    if (response.body.kind !== 'single') throw new Error('Expected a single GraphQL result');
    return response.body.singleResult;
  } finally { globalThis.fetch = inner; }
}

beforeEach(async () => {
  await joinFake(undefined, { canSuspend: true });
  admin = (await db.user.create({ data: { email: 'admin@example.test', handle: 'adm', roles: ['ADMIN'] } })).id;
  person = (await provisionEmailUser(db, 'person@example.test')).id;
  identityId = (await db.user.findUniqueOrThrow({ where: { id: person }, select: { identityId: true } })).identityId!;
});
afterEach(() => { leaveFake(); });

describe('#10127 the unknown-state refusal through formatGraphQLError', () => {
  describe.each(['suspendIdentity', 'unsuspendIdentity'] as const)('%s', (field) => {
    it.each(['frozen', 'Suspended'])('the word %j reaches the administrator as REGISTRY_CHANGE_APPLIED_UNKNOWN_STATE, saying the registry applied it, without the word, id or user', async (word) => {
      const result = await runWithWord(field, word);
      expect(result.errors).toHaveLength(1);
      const error = result.errors![0]!;
      expect(error.extensions?.code).toBe('REGISTRY_CHANGE_APPLIED_UNKNOWN_STATE');
      expect(error.message).toMatch(/registry applied the change/);
      expect(error.message).not.toMatch(/Internal server error/);
      for (const secret of [word, identityId, person, admin]) expect(error.message).not.toContain(secret);
    });
  });
});
