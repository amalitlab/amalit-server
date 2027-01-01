/**
 * #6915 item 3: the two collision kinds the preview now lists, served through GraphQL. `MergeEntitlementOutcome.appId`
 * names the App of an `app-memory-link` row (whose `resourceId` is the memory) and is null on every other kind.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { approvedMergeProof } from '../../../../modules/auth/test/mergeConsent.js';
import { typeDefs } from './typeDefs.js';
import { resolvers, type Context } from './resolvers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
beforeEach(() => cleanDb(db));

it('serves reviewer and memory-link collisions, with appId only on the link row', async () => {
  const admin = await db.user.create({ data: { handle: 'gql6915-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'gql6915-source' } });
  const target = await db.user.create({ data: { handle: 'gql6915-target' } });
  const org = await db.organization.create({ data: { name: 'G6915', urn: 'gql6915.example' } });
  for (const [userId, role] of [[admin.id, 'OWNER'], [source.id, 'READER'], [target.id, 'READER']] as const) {
    await db.orgMember.create({ data: { organizationId: org.id, userId, role } });
  }
  const app = await db.app.create({ data: { name: 'App', urn: 'gql6915.example:app', organizationId: org.id } });
  const memory = await db.memory.create({ data: { name: 'k', urn: 'gql6915.example:k', class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id } as never });
  await db.appSecurityReviewer.createMany({ data: [{ appId: app.id, userId: source.id }, { appId: app.id, userId: target.id }] });
  await db.appMemoryLink.createMany({ data: [
    { appId: app.id, memoryId: memory.id, attachedBy: source.id }, { appId: app.id, memoryId: memory.id, attachedBy: target.id },
  ] });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  const res = await server.executeOperation({
    query: `query Preview($input: MergeUsersPreviewInput!) { mergeUsersPreview(input: $input) { entitlements { kind resourceId rule appId } } }`,
    variables: { input: { source: source.id, target: target.id, consentProof: proof } },
  }, { contextValue: { db, userId: admin.id, roles: ['ADMIN'] } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected response');
  expect(res.body.singleResult.errors).toBeUndefined();
  const rows = (res.body.singleResult.data?.mergeUsersPreview as { entitlements: unknown[] }).entitlements;
  expect(rows).toEqual(expect.arrayContaining([
    { kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins', appId: null },
    { kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: app.id },
  ]));
});
