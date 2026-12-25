/**
 * #6352: a MemoryShare lets its grantee read, and with `writer` write, the shared personal memory in place. It does not reach
 * the memory's Git sync, which is the owner's to manage: a reader or writer grantee starts no sync on either surface, and the
 * owner still does (control).
 */
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import * as githubApp from '../../tools/gh/integrations/github/githubApp.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createTestableMcpServer } from '../mcp/server.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
let getInstallationToken: MockInstance<typeof githubApp.getInstallationToken>;
let memory: { id: string; urn: string };
let users: { owner: string; writer: string; reader: string };

const signIn = (userId: string): AuthContext =>
  ({ workerCredential: null, userId, clientId: `email:${userId}@example.test`, signInCredential: true, roles: [] });
const snapshot = () => db.memory.findUniqueOrThrow({
  where: { id: memory.id },
  select: { syncStatus: true, syncError: true, lastSyncedAt: true, lastSyncReport: true },
});
const graphQL = async (userId: string) => {
  const res = await server.executeOperation(
    { query: 'mutation($ref:ID!){syncMemory(ref:$ref){id}}', variables: { ref: memory.id } },
    { contextValue: { db, userId, roles: ['READER'] } as Context },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult;
};
const mcp = (userId: string) => createTestableMcpServer(signIn(userId))
  .callToolText('amalit_sync_graph', { memoryUrn: `hrn:mem:${memory.urn}` });

beforeEach(async () => {
  await cleanDb(db);
  vi.restoreAllMocks();
  // The token request is the first thing a started sync does: a failing stub shows that it started, and stops it there.
  getInstallationToken = vi.spyOn(githubApp, 'getInstallationToken').mockRejectedValue(new Error('stubbed token request'));
  const org = await db.organization.create({
    data: { id: generateId(), name: 'sync6352', urn: 'sync6352.example', githubInstallationId: 6352 },
  });
  const user = async (handle: string) => (await db.user.create({ data: { handle: `sync6352-${handle}` } })).id;
  users = { owner: await user('owner'), writer: await user('writer'), reader: await user('reader') };
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: users.owner, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: users.writer, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: users.reader, role: 'READER' },
  ] });
  memory = await db.memory.create({
    data: {
      id: generateId(), urn: 'sync6352.example:mine', name: 'mine', class: 'personal', userId: users.owner,
      organizationId: org.id, source: 'https://github.com/fixture/sync6352',
    },
    select: { id: true, urn: true },
  });
  await db.memoryShare.createMany({ data: [
    { memoryId: memory.id, granteeId: users.writer, grantorId: users.owner, role: 'writer' },
    { memoryId: memory.id, granteeId: users.reader, grantorId: users.owner, role: 'reader' },
  ] });
});

describe('#6352 a share does not reach the shared memory\'s Git sync', () => {
  it.each(['writer', 'reader'] as const)('a %s grantee starts nothing on either surface', async (who) => {
    const before = await snapshot();
    expect((await graphQL(users[who])).errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await mcp(users[who])).toContain('Access denied.');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('the owner still starts a sync on either surface (control)', async () => {
    await graphQL(users.owner);
    expect(getInstallationToken).toHaveBeenCalledTimes(1);
    await mcp(users.owner);
    expect(getInstallationToken).toHaveBeenCalledTimes(2);
  });
});
