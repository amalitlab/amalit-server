/**
 * #8736 (ruling QAFI = b, hrn:node:hadronmemory.com:specs:cor:dmo:010:05, hrn:node:hadronmemory.com:specs:cor:dmo:010:04):
 * a memory's soft delete and an organization's soft delete remove the Agent-memory links they leave dangling, in their own
 * transaction; and the Agent's memory list (`Agent.memoryItems`) names no deleted memory, and no memory of a deleted
 * organization, to anyone, whatever link rows exist (cor:api:140:03). Read off the GraphQL wire.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { countDanglingAgentLinks } from '../../../lib/agentMemoryLinkCascade.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });

let admin: string;
let outsider: string;
let ownOrg: string;
let foreignOrg: string;
let agentId: string;

const ctx = (userId: string | null, roles: string[] = ['READER']): Context => ({ workerCredential: null, db, userId, roles } as Context);

/** `roles: ['ADMIN']` is the platform role `deleteOrganization` requires; it is re-read from the user's row inside its transaction. */
async function run(query: string, userId: string | null, variables: Record<string, unknown> = {}, roles?: string[]) {
  const res = await graphql.executeOperation({ query, variables }, { contextValue: ctx(userId, roles) });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult;
}

/** What the Agent's memory list shows `userId`: the ids and names of the memories, and any error. */
async function listed(userId: string | null): Promise<{ ids: string[]; names: string[]; errors: string[] }> {
  const r = await run('query($a: ID!) { agent(ref: $a) { memoryItems { memory { id name } } } }', userId, { a: agentId });
  const items = (r.data as { agent: { memoryItems: Array<{ memory: { id: string; name: string } }> } | null } | null)?.agent?.memoryItems ?? [];
  return { ids: items.map((i) => i.memory.id), names: items.map((i) => i.memory.name), errors: (r.errors ?? []).map((e) => e.message) };
}

/** The callers the Agent's list is read as. */
const CALLERS: Array<[string, () => string | null]> = [['admin', () => admin], ['outsider', () => outsider], ['anonymous', () => null]];

const newMemory = async (organizationId: string, name: string, data: object = {}) =>
  (await db.memory.create({
    data: { id: generateId(), organizationId, urn: `${name}.example:m`, name, class: 'knowledge', visibility: 'PUBLIC', ...data },
  })).id;
const link = (memoryId: string, role = 'read') => db.agentMemoryItem.create({ data: { agentId, memoryId, role } });
const linkCount = (memoryId: string) => db.agentMemoryItem.count({ where: { memoryId } });

beforeEach(async () => {
  await cleanDb(db);
  const user = async (name: string) => (await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
  [admin, outsider] = [await user('admin8736'), await user('outsider8736')];
  const org = async (name: string) => (await db.organization.create({ data: { id: generateId(), name, urn: `${name}.example` } })).id;
  ownOrg = await org('own8736');
  foreignOrg = await org('foreign8736');
  await db.orgMember.create({ data: { id: generateId(), organizationId: ownOrg, userId: admin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: foreignOrg, userId: admin, role: 'ADMIN' } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: ownOrg, urn: 'own8736.example:a', name: 'a', visibility: 'PUBLIC' } })).id;
});

describe('#8736 deleteMemory removes the links to the memory, in its own transaction', () => {
  it('removes every Agent link to the deleted memory and none to another memory', async () => {
    const doomed = await newMemory(ownOrg, 'doomed');
    const kept = await newMemory(ownOrg, 'kept');
    const otherAgent = (await db.agent.create({ data: { id: generateId(), organizationId: ownOrg, urn: 'own8736.example:b', name: 'b' } })).id;
    await link(doomed, 'read-write');
    await link(kept);
    await db.agentMemoryItem.create({ data: { agentId: otherAgent, memoryId: doomed, role: 'read' } });
    const r = await run('mutation($m: ID!) { deleteMemory(ref: $m) }', admin, { m: doomed });
    expect(r.errors).toBeUndefined();
    expect(await linkCount(doomed)).toBe(0);
    expect(await linkCount(kept)).toBe(1);
  });

  it('removes a soft-deleted link row too, and a repeat delete is a no-op', async () => {
    const doomed = await newMemory(ownOrg, 'doomed');
    await db.agentMemoryItem.create({ data: { agentId, memoryId: doomed, role: 'read', deletedAt: new Date() } });
    expect((await run('mutation($m: ID!) { deleteMemory(ref: $m) }', admin, { m: doomed })).errors).toBeUndefined();
    expect((await run('mutation($m: ID!) { deleteMemory(ref: $m) }', admin, { m: doomed })).errors).toBeUndefined();
    expect(await linkCount(doomed)).toBe(0);
  });

  it('a refused delete (the memory hosts a Channel) removes no link', async () => {
    const hosted = await newMemory(ownOrg, 'hosted');
    const root = await db.node.create({ data: { memoryId: hosted, loc: 'chats:c', name: 'c', nodeType: 'chat' } });
    await db.channel.create({ data: { memoryId: hosted, loc: 'chats:c', name: 'c', chatRootNodeId: root.id } });
    await link(hosted);
    const r = await run('mutation($m: ID!) { deleteMemory(ref: $m) }', admin, { m: hosted });
    expect(r.errors?.[0]?.extensions?.code).toBe('MEMORY_HOSTS_CHANNEL');
    expect(await linkCount(hosted)).toBe(1);
  });

  it('restoring a soft-deleted memory does not bring its links back', async () => {
    const doomed = await newMemory(ownOrg, 'doomed');
    await link(doomed);
    await run('mutation($m: ID!) { deleteMemory(ref: $m) }', admin, { m: doomed });
    await db.memory.update({ where: { id: doomed }, data: { deletedAt: null } });
    expect(await linkCount(doomed)).toBe(0);
    expect((await listed(admin)).ids).toEqual([]);
  });
});

describe('#8736 the other two doors that tombstone a memory remove its links too', () => {
  it('mergeMemories with deleteSourceMem removes the links to the source, and keeps those to the target', async () => {
    const source = await newMemory(ownOrg, 'source');
    const target = await newMemory(ownOrg, 'target');
    await link(source);
    await link(target);
    const r = await run('mutation($i: MergeMemoriesInput!) { mergeMemories(input: $i) { id } }', admin, { i: { source, target, deleteSourceMem: true } });
    expect(r.errors).toBeUndefined();
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).deletedAt).not.toBeNull();
    expect(await linkCount(source)).toBe(0);
    expect(await linkCount(target)).toBe(1);
  });

  it('deleteAgent removes the links other Agents keep to its system memory', async () => {
    const system = await newMemory(ownOrg, 'system8736', { class: 'system', visibility: null });
    const doomed = (await db.agent.create({ data: { id: generateId(), organizationId: ownOrg, urn: 'own8736.example:doomed', name: 'doomed', systemMemoryId: system } })).id;
    await link(system);
    const r = await run('mutation($a: ID!) { deleteAgent(ref: $a) }', admin, { a: doomed });
    expect(r.errors).toBeUndefined();
    expect((await db.memory.findUniqueOrThrow({ where: { id: system } })).deletedAt).not.toBeNull();
    expect(await linkCount(system)).toBe(0);
  });
});

describe('#8736 deleteOrganization removes the links to the organization\'s memories, in its own transaction', () => {
  it('removes the links to every memory of the organization, deleted or not, and none to another organization\'s', async () => {
    const live = await newMemory(foreignOrg, 'live');
    const tomb = await newMemory(foreignOrg, 'tomb', { deletedAt: new Date() });
    const elsewhere = await newMemory(ownOrg, 'elsewhere');
    await link(live);
    await link(tomb);
    await link(elsewhere);
    const root = (await db.user.create({ data: { id: generateId(), name: 'root8736', handle: `root-${generateId().slice(-8)}`, roles: ['ADMIN'] } })).id;
    const r = await run('mutation($o: ID!) { deleteOrganization(ref: $o) }', root, { o: foreignOrg }, ['ADMIN']);
    expect(r.errors).toBeUndefined();
    expect(await linkCount(live)).toBe(0);
    expect(await linkCount(tomb)).toBe(0);
    expect(await linkCount(elsewhere)).toBe(1);
    expect((await db.organization.findUniqueOrThrow({ where: { id: foreignOrg } })).deletedAt).not.toBeNull();
  });
});

describe('#8736 the Agent\'s memory list names no deleted memory and no memory of a deleted organization', () => {
  // The rows below are the ones that dangle today (written under the old behaviour), made directly.
  it.each(CALLERS)(
    'a PUBLIC memory in a deleted organization is not listed to %s, and its name appears nowhere in the answer',
    async (_who, who) => {
      const live = await newMemory(ownOrg, 'visible8736');
      const orphan = await newMemory(foreignOrg, 'orphan8736');
      await link(live);
      await link(orphan);
      await db.organization.update({ where: { id: foreignOrg }, data: { deletedAt: new Date() } });
      const seen = await listed(who());
      expect(seen.errors).toEqual([]);
      expect(seen.ids).toEqual([live]);
      expect(JSON.stringify(seen)).not.toContain('orphan8736');
    },
  );

  it.each(CALLERS)(
    'a soft-deleted memory is not listed to %s',
    async (_who, who) => {
      const live = await newMemory(ownOrg, 'visible8736');
      const gone = await newMemory(ownOrg, 'gone8736', { deletedAt: new Date() });
      await link(live);
      await link(gone);
      const seen = await listed(who());
      expect(seen.errors).toEqual([]);
      expect(seen.ids).toEqual([live]);
    },
  );

  it.each(CALLERS)('the lazy load (an Agent row without its items) leaves a deleted organization\'s memory out for %s', async (_who, who) => {
    const live = await newMemory(ownOrg, 'visible8736');
    const orphan = await newMemory(foreignOrg, 'orphan8736');
    await link(live);
    await link(orphan);
    await db.organization.update({ where: { id: foreignOrg }, data: { deletedAt: new Date() } });
    const items = await (resolvers as unknown as { Agent: { memoryItems: (a: { id: string }, args: object, c: Context) => Promise<Array<{ memory: { id: string } }>> } })
      .Agent.memoryItems({ id: agentId }, {}, ctx(who()));
    expect(items.map((i) => i.memory.id)).toEqual([live]);
  });

  it('the same holds when the list is reached through the organization\'s own agents field (the eager path)', async () => {
    const orphan = await newMemory(foreignOrg, 'orphan8736');
    await link(orphan);
    await db.organization.update({ where: { id: foreignOrg }, data: { deletedAt: new Date() } });
    const r = await run('query($o: ID!) { organization(ref: $o) { agents { memoryItems { memory { id name } } } } }', admin, { o: ownOrg });
    expect(r.errors).toBeUndefined();
    expect(JSON.stringify(r.data)).not.toContain('orphan8736');
  });
});

describe('#8847 item 2: a memory with no organization (owned by a user) takes the organizationId: null branch', () => {
  const ownMemory = async (name: string) =>
    (await db.memory.create({
      data: { id: generateId(), ownerUserId: admin, urn: `${name}.example:m`, name, class: 'knowledge', visibility: 'PUBLIC' },
    })).id;

  it('a live one is listed and does not dangle (AGENT_LINK_MEMORY_LIVE, DANGLING_AGENT_LINK)', async () => {
    const mine = await ownMemory('mine8847');
    await link(mine);
    const seen = await listed(admin);
    expect(seen.errors).toEqual([]);
    expect(seen.ids).toEqual([mine]);
    expect(await countDanglingAgentLinks(db)).toEqual({ total: 0, live: 0 });
  });

  it('a deleted one is not listed and dangles', async () => {
    const mine = await ownMemory('mine8847');
    await link(mine);
    await db.memory.update({ where: { id: mine }, data: { deletedAt: new Date() } });
    expect((await listed(admin)).ids).toEqual([]);
    expect(await countDanglingAgentLinks(db)).toEqual({ total: 1, live: 1 });
  });
});
