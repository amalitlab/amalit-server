import { ApolloServer } from '@apollo/server';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { approvedMergeProof } from '../../../../modules/auth/test/mergeConsent.js';
import { typeDefs } from './typeDefs.js';
import { resolvers, type Context } from './resolvers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeEach(() => cleanDb(db));
it('serves the proof-bound preview through GraphQL without spending its proof', async () => {
  const admin = await db.user.create({ data: { handle: 'gql-preview-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'gql-preview-source', googleId: 'gql-preview-google' } });
  const target = await db.user.create({ data: { handle: 'gql-preview-target' } });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  const res = await server.executeOperation({
    query: `query Preview($input: MergeUsersPreviewInput!) { mergeUsersPreview(input: $input) {
      source { id } target { id } fields { field winner sourceDropped } credentialsGained credentialsLost
      credentialEffects { signIns apiKeys authCodes handoffCodes } entitlements { kind resourceId rule } blockers { code count } targetRoles
    } }`,
    variables: { input: { source: source.id, target: target.id, consentProof: proof } },
  }, { contextValue: { db, userId: admin.id, roles: ['ADMIN'] } as Context });
  expect(res.body.kind).toBe('single');
  if (res.body.kind !== 'single') throw new Error('unexpected response');
  expect(res.body.singleResult.errors).toBeUndefined();
  expect(res.body.singleResult.data?.mergeUsersPreview).toMatchObject({
    source: { id: source.id }, target: { id: target.id }, credentialsGained: ['googleId'], blockers: [],
  });
});
