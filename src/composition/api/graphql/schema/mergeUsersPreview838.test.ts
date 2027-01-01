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

it('includes readable memory membership and share collisions without exposing another owner’s memory', async () => {
  const admin = await db.user.create({ data: { handle: 'gql-memory-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'gql-memory-source' } });
  const target = await db.user.create({ data: { handle: 'gql-memory-target' } });
  const other = await db.user.create({ data: { handle: 'gql-memory-other' } });
  const group = await db.memory.create({ data: { ownerUserId: admin.id, class: 'group', name: 'Group', urn: 'gql-memory-admin:group' } });
  const secret = await db.memory.create({ data: { ownerUserId: other.id, class: 'group', name: 'Hidden', urn: 'gql-memory-other:hidden' } });
  const personal = await db.memory.create({ data: { ownerUserId: admin.id, userId: admin.id, class: 'personal', name: 'Personal', urn: 'gql-memory-admin:personal' } });
  const shared = await db.memory.create({ data: { ownerUserId: other.id, userId: other.id, class: 'personal', name: 'Shared', urn: 'gql-memory-other:shared' } });
  for (const memoryId of [group.id, secret.id]) await db.memoryMember.createMany({ data: [
    { memoryId, userId: source.id, role: 'reader' }, { memoryId, userId: target.id, role: 'writer' },
  ] });
  await db.memoryShare.createMany({ data: [
    { memoryId: personal.id, granteeId: source.id, grantorId: admin.id, role: 'reader' },
    { memoryId: personal.id, granteeId: target.id, grantorId: admin.id, role: 'writer' },
  ] });
  await db.memoryShare.createMany({ data: [
    { memoryId: shared.id, granteeId: source.id, grantorId: other.id, role: 'reader' },
    { memoryId: shared.id, granteeId: target.id, grantorId: other.id, role: 'writer' },
    { memoryId: shared.id, granteeId: admin.id, grantorId: other.id, role: 'reader' },
  ] });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  const res = await server.executeOperation({
    query: `query Preview($input: MergeUsersPreviewInput!) { mergeUsersPreview(input: $input) { entitlements { kind resourceId rule } } }`,
    variables: { input: { source: source.id, target: target.id, consentProof: proof } },
  }, { contextValue: { db, userId: admin.id, roles: ['ADMIN'] } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected response');
  expect(res.body.singleResult.errors).toBeUndefined();
  const rows = (res.body.singleResult.data?.mergeUsersPreview as { entitlements: { resourceId: string; kind: string; rule: string }[] }).entitlements;
  expect(rows).toEqual(expect.arrayContaining([
    { kind: 'memory-member', resourceId: group.id, rule: 'strongest-memory-role' },
    { kind: 'memory-share', resourceId: personal.id, rule: 'longest-lasting-share' },
  ]));
  expect(rows.some(row => row.resourceId === secret.id)).toBe(false);
  // A grantee can read this record, but not the owner's co-grantee list.
  expect(rows.some(row => row.resourceId === shared.id)).toBe(false);
});

it('#8246: the preview served over GraphQL names, for the external group and the profile group, what the GraphQL merge then writes', async () => {
  const admin = await db.user.create({ data: { handle: 'gql-grid-admin', roles: ['ADMIN'] } });
  const source = await db.user.create({ data: { handle: 'gql-grid-source' } });
  const target = await db.user.create({ data: { handle: 'gql-grid-target' } });
  const app = await db.app.create({ data: { ownerUserId: source.id, name: 'Grid', urn: 'gql-grid-source:grid' } });
  await db.user.update({ where: { id: source.id }, data: {
    externalAppId: app.id, externalId: 'gql-ext', linkedAt: new Date('2026-01-02T03:04:05.000Z'),
    identityProvider: 'GITHUB', name: 'Source Name', avatarUrl: 'https://example.test/source.png',
  } });
  // The target keeps its own name only: identityProvider and avatarUrl come from the source, name stays the target's.
  await db.user.update({ where: { id: target.id }, data: { name: 'Target Name' } });
  const sourceRow = await db.user.findUniqueOrThrow({ where: { id: source.id } });
  const targetRow = await db.user.findUniqueOrThrow({ where: { id: target.id } });
  const proof = await approvedMergeProof(db, source.id, target.id, admin.id);
  const contextValue = { db, userId: admin.id, roles: ['ADMIN'] } as Context;
  const input = { source: source.id, target: target.id, consentProof: proof };
  const previewRes = await server.executeOperation({
    query: `query Preview($input: MergeUsersPreviewInput!) { mergeUsersPreview(input: $input) { fields { field winner } } }`,
    variables: { input },
  }, { contextValue });
  if (previewRes.body.kind !== 'single') throw new Error('unexpected response');
  expect(previewRes.body.singleResult.errors).toBeUndefined();
  const fields = (previewRes.body.singleResult.data?.mergeUsersPreview as { fields: { field: string; winner: string }[] }).fields;
  const winners = Object.fromEntries(fields.map(x => [x.field, x.winner]));
  expect(winners).toMatchObject({
    externalAppId: 'SOURCE', externalId: 'SOURCE', linkedAt: 'SOURCE', identityProvider: 'SOURCE', name: 'TARGET', avatarUrl: 'SOURCE',
  });
  const mergeRes = await server.executeOperation({
    query: `mutation Merge($input: MergeUsersInput!) { mergeUsers(input: $input) { id } }`,
    variables: { input },
  }, { contextValue });
  if (mergeRes.body.kind !== 'single') throw new Error('unexpected response');
  expect(mergeRes.body.singleResult.errors).toBeUndefined();
  const merged = await db.user.findUniqueOrThrow({ where: { id: target.id } });
  for (const field of ['externalAppId', 'externalId', 'linkedAt', 'identityProvider', 'name', 'avatarUrl'] as const) {
    expect(merged[field], field).toEqual(winners[field] === 'SOURCE' ? sourceRow[field] : targetRow[field]);
  }
});
