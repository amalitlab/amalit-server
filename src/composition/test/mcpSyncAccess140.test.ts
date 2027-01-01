/** hadron-internal#140: the on-demand sync over MCP and `syncMemory` answer each caller the same way. */
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createDbAppWithKey } from '../../modules/platform/test/appWithKey.js';
import * as githubApp from '../../tools/gh/integrations/github/githubApp.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { createTestableMcpServer } from '../mcp/server.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
let getInstallationToken: MockInstance<typeof githubApp.getInstallationToken>;
let groupMemory: { id: string; urn: string };
let users: { writer: string; manager: string; reader: string; outsider: string };

const snapshot = () => db.memory.findUniqueOrThrow({
  where: { id: groupMemory.id },
  select: { syncStatus: true, syncError: true, lastSyncedAt: true, lastSyncReport: true },
});
const graphQLAs = async (contextValue: Context) => {
  const res = await server.executeOperation(
    { query: 'mutation($ref:ID!){syncMemory(ref:$ref){id}}', variables: { ref: groupMemory.id } },
    { contextValue },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult;
};
const graphQL = (userId: string) => graphQLAs({ workerCredential: null, db, userId, roles: ['READER'] });
const mcpAs = (auth: AuthContext) => createTestableMcpServer(auth)
  .callToolText('amalit_sync_graph', { memoryUrn: `hrn:mem:${groupMemory.urn}` });
const mcp = (userId: string) => mcpAs({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}` });

beforeEach(async () => {
  await cleanDb(db);
  vi.restoreAllMocks();
  // The token request is the first thing a started sync does: a failing stub shows that it started, and stops it there.
  getInstallationToken = vi.spyOn(githubApp, 'getInstallationToken').mockRejectedValue(new Error('stubbed token request'));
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
  // The writer row is the one that reaches the manage gate; the reader is refused by the write gate before it.
  it.each(['writer', 'reader'] as const)('a group %s who is an organization READER starts nothing on either surface', async (who) => {
    const before = await snapshot();
    expect((await graphQL(users[who])).errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await mcp(users[who])).toContain('Access denied.');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('a caller who cannot read the memory is told it was not found', async () => {
    const before = await snapshot();
    expect((await graphQL(users.outsider)).errors?.[0]?.message).toContain('MEMORY_NOT_FOUND');
    expect(await mcp(users.outsider)).toContain('Memory not found.');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  // hadron-server#1376: an Agent's item admits no userless App key, so this caller is refused before the gate.
  it('an App key starts nothing on either surface', async () => {
    const { organizationId } = await db.memory.findUniqueOrThrow({ where: { id: groupMemory.id } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId, name: 'sync140', urn: 'sync140:agent' } });
    const { app } = await createDbAppWithKey(db, 'sync140-app', organizationId!);
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    // An Agent's item reaches a knowledge memory, not a group one.
    await db.memory.update({ where: { id: groupMemory.id }, data: { class: 'knowledge' } });
    await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: groupMemory.id, role: 'read-write' } });
    const before = await snapshot();
    expect((await graphQLAs({ workerCredential: null, db, appId: app.id, roles: [] })).errors?.[0]?.message).toContain('MEMORY_NOT_FOUND');
    expect(await mcpAs({ workerCredential: null, appId: app.id, roles: [], clientId: `app:${app.id}` })).toContain('Memory not found.');
    expect(getInstallationToken).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('a manager still starts a sync on either surface', async () => {
    await graphQL(users.manager);
    expect(getInstallationToken).toHaveBeenCalledTimes(1);
    await mcp(users.manager);
    expect(getInstallationToken).toHaveBeenCalledTimes(2);
  });
});
