/**
 * hadron-internal#219: the answers of addMemoryToAgent, updateAgentMemoryRole and removeMemoryFromAgent for a memory
 * the caller cannot open (cor:api:140:03, cor:api:140:02). Read off the GraphQL wire.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { backendPid, lockWaitersBehind, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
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

/**
 * `call` while another transaction holds the row: 'WAITED' if the call queues behind that holder, else what it answers.
 * There is no time window: the call is raced against a poll for a backend waiting behind THIS holder (not any waiter in
 * the database), so a slow host cannot turn an answer that does not wait into 'WAITED'. A call that never answers and
 * never queues ends with the test's own timeout.
 */
async function whileHeld(memoryId: string, call: () => Promise<unknown>, table: 'memories' | 'apps' = 'memories'): Promise<unknown> {
  let release!: () => void, locked!: (pid: number) => void;
  const hold = new Promise<void>((r) => { release = r; });
  const ready = new Promise<number>((r) => { locked = r; });
  const holder = db.$transaction(async (tx) => {
    const pid = await backendPid(tx);
    if (table === 'apps') await tx.$queryRaw`SELECT id FROM apps WHERE id = ${memoryId} FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
    locked(pid);
    await hold;
  }, { timeout: 30_000 });
  const holderPid = await ready;
  const pending = call();
  let answered = false;
  const queued = (async () => {
    while (!answered) {
      if ((await lockWaitersBehind(db, holderPid)).size > 0) return 'WAITED';
      await new Promise((r) => setTimeout(r, 10));
    }
    return undefined;
  })();
  try {
    return await Promise.race([pending, queued]);
  } finally {
    answered = true;
    release();
    // Settle all three: a rejected call, or a failed poll, must not leave the others running past the test.
    await Promise.allSettled([holder, pending, queued]);
  }
}

/**
 * A promise that settles only if `p` rejects, with p's own error; it never settles when `p` finishes. Race a wait against it so
 * that a transaction failing before the wait completes names its own error, instead of the test ending in its timeout; a
 * transaction that finishes normally afterwards fails nothing.
 */
const rejectsWith = (p: Promise<unknown>): Promise<never> => new Promise<never>((_, reject) => { p.catch(reject); });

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
  // The second case has an unrelated backend waiting on another row first: it must not stand in for the door.
  // It holds up to five connections at once: the holder transaction, the other holder, the blocked stranger, the door's own
  // transaction and the membership delete (a plain `db` call inside the holder). The pool must allow five (Prisma's default is
  // two per CPU plus one, so a one-CPU host needs `DB_POOL_CONNECTION_LIMIT=5` or more); with fewer, the fifth call queues for
  // a connection and the case looks like a hang until its timeout.
  it.each([false, true])('still decides when the right ends after the first pass (an unrelated waiter present: %s)', async (unrelated) => {
    const other = await db.organization.findFirstOrThrow({ where: { urn: 'other219.example' } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: other.id, userId: admin, role: 'READER' } });
    let releaseOther!: () => void;
    let otherDone: Promise<unknown> = Promise.resolve();
    let strangerDone: Promise<unknown> = Promise.resolve();
    let pending!: ReturnType<typeof ask>;
    try {
      if (unrelated) {
        const gate = new Promise<void>((r) => { releaseOther = r; });
        let held!: (pid: number) => void;
        const heldP = new Promise<number>((r) => { held = r; });
        otherDone = db.$transaction(async (tx) => {
          const pid = await backendPid(tx);
          await tx.$queryRaw`SELECT id FROM memories WHERE id = ${mine} FOR UPDATE`;
          held(pid);
          await gate;
        }, { timeout: 30_000 });
        // Raced against the holder's own promise: a holder that fails before it signals reports its error, not a timeout.
        const otherPid = await Promise.race([heldP, rejectsWith(otherDone)]);
        strangerDone = db.$transaction(async (tx) => { await tx.$queryRaw`SELECT id FROM memories WHERE id = ${mine} FOR UPDATE`; }, { timeout: 30_000 });
        // The stranger is a lock waiter before the door starts, or this case would be the plain one. A stranger that rejects
        // first reports its own error here.
        await Promise.race([waitForLockWaitersBlockedBy(db, otherPid), rejectsWith(strangerDone)]);
      }
      await db.$transaction(async (tx) => {
        const holderPid = await backendPid(tx);
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memories.live} FOR UPDATE`;
        pending = ask(door, memories.live);
        // Wait until THE DOOR is queued behind this holder, so its first pass is over.
        await waitForLockWaitersBlockedBy(db, holderPid);
        // Exactly one waiter: the door, on its one backend, with nothing else queued behind this holder. The stranger waits behind
        // the other holder, not this one, and a door that took a second backend or queued a second statement here would fail this.
        expect((await lockWaitersBehind(db, holderPid)).size).toBe(1);
        await db.orgMember.deleteMany({ where: { organizationId: other.id, userId: admin } });
      }, { timeout: 30_000 });
      expect(await pending).toEqual(MISSING);
    } finally {
      releaseOther?.();
      await Promise.allSettled([otherDone, strangerDone]);
    }
  });
});

describe('#219 what a caller with the right still does', () => {
  it('attaches, re-roles and detaches an own memory', async () => {
    for (const door of NAMES) expect(await ask(door, mine)).toEqual({ code: 'OK', message: '' });
  });

  it('detaching a memory that is not attached is a typed NOT_FOUND', async () => {
    expect(await ask('removeMemoryFromAgent', mine)).toEqual({ code: 'NOT_FOUND', message: 'No grant exists for this agent and memory.' });
  });

  it('an existing link does not name a deleted memory', async () => {
    await db.agentMemoryItem.create({ data: { agentId, memoryId: memories.deleted, role: 'read' } });
    expect(await ask('removeMemoryFromAgent', memories.deleted)).toEqual(MISSING);
    expect(await db.agentMemoryItem.count({ where: { agentId } })).toBe(1);
  });

  it('an existing link does not name a memory in a deleted organization', async () => {
    await db.agentMemoryItem.create({ data: { agentId, memoryId: memories.orgDeleted, role: 'read' } });
    expect(await ask('removeMemoryFromAgent', memories.orgDeleted)).toEqual(MISSING);
    expect(await db.agentMemoryItem.count({ where: { agentId } })).toBe(1);
  });

  it.each([{ deletedAt: null }, { deletedAt: new Date() }])('an existing link to a memory the caller can no longer open is still removable (%o)', async (link) => {
    await db.agentMemoryItem.create({ data: { agentId, memoryId: memories.live, role: 'read', ...link } });
    expect(await ask('removeMemoryFromAgent', memories.live)).toEqual({ code: 'OK', message: '' });
    expect(await db.agentMemoryItem.count({ where: { agentId } })).toBe(0);
  });
});
