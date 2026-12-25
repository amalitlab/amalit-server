/**
 * hadron-internal#219: the answers of addMemoryToAgent, updateAgentMemoryRole and removeMemoryFromAgent for a memory
 * the caller cannot open (cor:api:140:03, cor:api:140:02). Read off the GraphQL wire.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });

const DOORS = {
  addMemoryToAgent: 'mutation($a: ID!, $m: ID!) { addMemoryToAgent(agentRef: $a, memoryRef: $m) { id } }',
  updateAgentMemoryRole: 'mutation($a: ID!, $m: ID!) { updateAgentMemoryRole(agentRef: $a, memoryRef: $m, role: "read") { id } }',
  removeMemoryFromAgent: 'mutation($a: ID!, $m: ID!) { removeMemoryFromAgent(agentRef: $a, memoryRef: $m) { id } }',
} as const;
type Door = keyof typeof DOORS;
const NAMES = Object.keys(DOORS) as Door[];

const MISSING = { code: 'MEMORY_NOT_FOUND', message: 'MEMORY_NOT_FOUND: nothing found for the given ref.' };

let admin: string;
let member: string;
let agentId: string;
let mine: string;
let memories: { live: string; deleted: string; orgDeleted: string; unknown: string };

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

async function ask(door: Door, memoryRef: string, userId = admin, agentRef = agentId) {
  const res = await graphql.executeOperation({ query: DOORS[door], variables: { a: agentRef, m: memoryRef } }, { contextValue: ctx(userId) });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  const e = res.body.singleResult.errors?.[0];
  return e ? { code: e.extensions?.code, message: e.message } : { code: 'OK', message: '' };
}

/** `call` while another transaction holds the row; 'WAITED' if it queues behind it. */
async function whileHeld(memoryId: string, call: () => Promise<unknown>, table: 'memories' | 'apps' = 'memories'): Promise<unknown> {
  let release!: () => void, locked!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { locked = r; });
  const holder = db.$transaction(async (tx) => {
    if (table === 'apps') await tx.$queryRaw`SELECT id FROM apps WHERE id = ${memoryId} FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
    locked();
    await hold;
  }, { timeout: 30_000 });
  await ready;
  const pending = call();
  try {
    return await Promise.race([pending, new Promise((r) => setTimeout(() => r('WAITED'), 2000))]);
  } finally {
    release();
    await holder;
    await pending;
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const user = async (name: string) => (await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
  [admin, member] = [await user('admin219'), await user('member219')];
  const org = (name: string, data: object = {}) => db.organization.create({ data: { id: generateId(), name, urn: `${name}.example`, ...data } });
  const own = await org('own219');
  const foreign = await org('other219');
  const gone = await org('gone219', { deletedAt: new Date() });
  await db.orgMember.create({ data: { id: generateId(), organizationId: own.id, userId: admin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: own.id, userId: member, role: 'READER' } });
  // Soft deletion keeps memberships: the caller's own role in the deleted organization must not open its memory.
  await db.orgMember.create({ data: { id: generateId(), organizationId: gone.id, userId: admin, role: 'ADMIN' } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: own.id, urn: 'own219.example:a', name: 'a', visibility: 'ORGANIZATION' } })).id;
  const memory = async (o: { id: string; urn: string }, name: string, data: object = {}) =>
    (await db.memory.create({ data: { id: generateId(), organizationId: o.id, urn: `${o.urn}:${name}`, name, class: 'knowledge', ...data } })).id;
  mine = await memory(own, 'mine');
  memories = {
    live: await memory(foreign, 'live'),
    deleted: await memory(foreign, 'deleted', { deletedAt: new Date() }),
    orgDeleted: await memory(gone, 'orphan'),
    unknown: generateId(),
  };
});

describe.each(NAMES)('#219 %s', (door) => {
  it.each(['live', 'deleted', 'orgDeleted', 'unknown'] as const)('a %s memory the caller cannot open answers as a missing one', async (state) => {
    expect(await ask(door, memories[state])).toEqual(MISSING);
  });

  it('that answer does not depend on the memory row being free', async () => {
    expect(await whileHeld(memories.live, () => ask(door, memories.live))).toEqual(MISSING);
  });

  it('a caller who may not manage the Agent is answered alike for every memory', async () => {
    const live = await ask(door, memories.live, member);
    expect(live.code).toBe('FORBIDDEN');
    for (const state of ['deleted', 'orgDeleted', 'unknown'] as const) expect(await ask(door, memories[state], member)).toEqual(live);
  });
});

describe.each(['addMemoryToAgent', 'updateAgentMemoryRole'] as const)('#219 %s, another App\'s knowledge', (door) => {
  it('answers as for a missing one, whether or not that App\'s row is free', async () => {
    const other = await db.organization.findFirstOrThrow({ where: { urn: 'other219.example' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: other.id, name: 'x', urn: 'other219.example:x' } });
    await db.memory.update({ where: { id: memories.live }, data: { appId: app.id } });
    expect(await ask(door, memories.live)).toEqual(MISSING);
    expect(await whileHeld(app.id, () => ask(door, memories.live), 'apps')).toEqual(MISSING);
  });
});

describe.each(['addMemoryToAgent', 'updateAgentMemoryRole'] as const)('#219 %s, the gate in the transaction', (door) => {
  it('still decides when the right ends after the first pass', async () => {
    const other = await db.organization.findFirstOrThrow({ where: { urn: 'other219.example' } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: other.id, userId: admin, role: 'READER' } });
    let pending!: ReturnType<typeof ask>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memories.live} FOR UPDATE`;
      pending = ask(door, memories.live);
      // Wait until the door is queued on the held row, so its first pass is over.
      await expect.poll(async () => Number((await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0]!.n), { timeout: 5000 }).toBeGreaterThan(0);
      await db.orgMember.deleteMany({ where: { organizationId: other.id, userId: admin } });
    }, { timeout: 30_000 });
    expect(await pending).toEqual(MISSING);
  });
});

describe('#219 what a caller with the right still does', () => {
  it('attaches, re-roles and detaches an own memory', async () => {
    for (const door of NAMES) expect(await ask(door, mine)).toEqual({ code: 'OK', message: '' });
  });

  it('detaching a memory that is not attached is a typed NOT_FOUND', async () => {
    expect(await ask('removeMemoryFromAgent', mine)).toEqual({ code: 'NOT_FOUND', message: 'No grant exists for this agent and memory.' });
  });

  it('an existing link does not name a memory in a deleted organization', async () => {
    await db.agentMemoryItem.create({ data: { agentId, memoryId: memories.orgDeleted, role: 'read' } });
    expect(await ask('removeMemoryFromAgent', memories.orgDeleted)).toEqual(MISSING);
  });

  it.each([{ deletedAt: null }, { deletedAt: new Date() }])('an existing link to a memory the caller can no longer open is still removable (%o)', async (link) => {
    await db.agentMemoryItem.create({ data: { agentId, memoryId: memories.live, role: 'read', ...link } });
    expect(await ask('removeMemoryFromAgent', memories.live)).toEqual({ code: 'OK', message: '' });
    expect(await db.agentMemoryItem.count({ where: { agentId } })).toBe(0);
  });
});
