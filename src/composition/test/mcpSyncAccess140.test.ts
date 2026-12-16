/** hadron-internal#140: the on-demand sync over MCP and `syncMemory` answer each caller the same way. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { getInstallationToken } from '../../tools/gh/integrations/github/githubApp.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createTestableMcpServer } from '../mcp/server.js';

// The token request is the first thing a started sync does: a failing stub shows that it started, and stops it there.
vi.mock('../../tools/gh/integrations/github/githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => { throw new Error('stubbed token request'); }),
  toHttpsUrl: vi.fn((s: string) => s),
}));

const server = new ApolloServer<Context>({ typeDefs, resolvers });
let groupMemory: { id: string; urn: string };
let users: { writer: string; manager: string; reader: string; outsider: string };

const snapshot = () => db.memory.findUniqueOrThrow({
  where: { id: groupMemory.id },
  select: { syncStatus: true, syncError: true, lastSyncedAt: true, lastSyncReport: true },
});
const graphQL = async (userId: string) => {
  const res = await server.executeOperation(
    { query: 'mutation($ref:ID!){syncMemory(ref:$ref){id}}', variables: { ref: groupMemory.id } },
    { contextValue: { db, userId, roles: ['READER'] } },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult;
};
const mcp = (userId: string) => createTestableMcpServer({ userId, roles: ['READER'], clientId: `user:${userId}` })
  .callToolText('hadron_sync_graph', { memoryUrn: `hrn:mem:${groupMemory.urn}` });

beforeEach(async () => {
  await cleanDb(db);
  vi.mocked(getInstallationToken).mockClear();
  const { org } = await createDbOrgAndGraph(db, { orgName: 'sync140', graphName: 'fixture' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 140 } });
  const user = async (handle: string) => (await db.user.create({ data: { handle: `sync140-${handle}` } })).id;
  users = { writer: await user('writer'), manager: await user('manager'), reader: await user('reader'), outsider: await user('outsider') };
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: users.writer, role: 'READER' },
    { organizationId: org.id, userId: users.manager, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: users.reader, role: 'READER' },
  ] });
  groupMemory = await db.memory.create({ data: {
    id: generateId(), urn: `${org.urn}:team`, name: 'team', class: 'group', organizationId: org.id,
    source: 'https://github.com/fixture/sync140',
  } });
  await db.memoryMember.createMany({ data: [
    { memoryId: groupMemory.id, userId: users.writer, role: 'writer' },
    { memoryId: groupMemory.id, userId: users.manager, role: 'writer' },
    { memoryId: groupMemory.id, userId: users.reader, role: 'reader' },
  ] });
});

describe('#140 on-demand sync, MCP beside GraphQL', () => {
  it.each(['writer', 'reader'] as const)('a group %s who is an organization READER starts nothing on either surface', async (who) => {
    const before = await snapshot();
    expect((await graphQL(users[who])).errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await mcp(users[who])).toContain('Access denied.');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('a caller who cannot read the memory is told it was not found', async () => {
    const before = await snapshot();
    expect(await mcp(users.outsider)).toContain('Memory not found.');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('a manager still starts a sync over MCP', async () => {
    await mcp(users.manager);
    expect(getInstallationToken).toHaveBeenCalledTimes(1);
  });
});
