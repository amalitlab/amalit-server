/**
 * #3464 slice C (design amendment 3, Q5): `myChats(Y)` lists exactly the chats whose Agent a turn would choose as Y.
 *
 * One table of homes (recorded, shared pointer, personal pointer, legacy-linked, no Agent, a home without an App), and for
 * each chat two answers are compared: the Agent `resolveChatHomeAgent` picks for a turn, and the Agent whose `myChats` /
 * `myChatsPage` lists it. They must be the same, and a chat no Agent would answer is in no list. The list applies the
 * choice only: no licence or install reach check (Q3, history survives a lapse), and no `createdBy` filter.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveChatHomeAgent } from '../../../lib/chatHomeAgent.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const tag = () => generateId().slice(-8).toLowerCase();

let member: string, other: string, orgId: string, appId: string;
let A: string, B: string; // A is created first, so it is first in the legacy order
type Home = { name: string; memoryId: string; root: { id: string; loc: string }; expected: string | null };
let homes: Home[];

async function chat(memoryId: string, loc: string, recorded?: string) {
  const root = await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'record', data: { scope: 'shared' } } });
  await db.node.create({ data: { id: generateId(), memoryId, loc: `${loc}:messages:001-u`, name: 'm', nodeType: 'record', content: `hello ${loc}` } });
  if (recorded) await db.chatRootCounter.create({ data: { chatRootNodeId: root.id, agentId: recorded } });
  return root;
}
const space = (name: string, extra: Record<string, unknown> = {}) =>
  db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-${name}-${tag()}`, name, class: 'app', appId, ...extra } });

beforeEach(async () => {
  await cleanDb(db);
  member = (await db.user.create({ data: { handle: `m3464c-${tag()}` } })).id;
  other = (await db.user.create({ data: { handle: `o3464c-${tag()}` } })).id;
  const org = await db.organization.create({ data: { name: 'c3464', urn: `c3464.${tag()}` } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'ADMIN' } });
  A = (await M.createAgent({}, { orgRef: orgId, name: 'Agent A', visibility: 'ORGANIZATION' }, ctx(member))).id;
  B = (await M.createAgent({}, { orgRef: orgId, name: 'Agent B', visibility: 'ORGANIZATION' }, ctx(member))).id;
  appId = (await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: orgId } })).id;
  for (const a of [A, B]) await db.appAgent.create({ data: { appId, agentId: a } });
  await db.appMember.create({ data: { appId, userId: member, role: 'member' } });

  homes = [];
  const add = async (name: string, mem: { id: string }, expected: string | null, recorded?: string) => {
    const root = await chat(mem.id, `chats:${name}`, recorded);
    homes.push({ name, memoryId: mem.id, root, expected });
  };
  // recorded: the root's own Agent beats a pointer and a link.
  const recordedMem = await space('recorded', { sharedMemoryOfAgentId: A });
  await db.agentMemoryItem.create({ data: { agentId: A, memoryId: recordedMem.id } });
  await add('recorded', recordedMem, B, B);
  // shared pointer, no recorded Agent.
  await add('shared', await space('shared', { sharedMemoryOfAgentId: B }), B);
  // legacy: no recorded Agent, no pointer: the first live Agent with a system memory linked by a live item (createdAt, id).
  const legacyBoth = await space('legacy-both');
  for (const a of [B, A]) await db.agentMemoryItem.create({ data: { agentId: a, memoryId: legacyBoth.id } });
  await add('legacy-both', legacyBoth, A);
  const legacyB = await space('legacy-b');
  await db.agentMemoryItem.create({ data: { agentId: B, memoryId: legacyB.id } });
  await add('legacy-b', legacyB, B);
  // a legacy-linked home whose chat is recorded to ANOTHER Agent: the recorded Agent (B) answers, not the link (A).
  const legacyRecorded = await space('legacy-recorded');
  await db.agentMemoryItem.create({ data: { agentId: A, memoryId: legacyRecorded.id } });
  await add('legacy-recorded', legacyRecorded, B, B);
  // a soft-deleted link does not count: only A's live link decides.
  const legacyDeleted = await space('legacy-deleted');
  await db.agentMemoryItem.create({ data: { agentId: A, memoryId: legacyDeleted.id, deletedAt: new Date() } });
  await db.agentMemoryItem.create({ data: { agentId: B, memoryId: legacyDeleted.id } });
  await add('legacy-deleted', legacyDeleted, B);
  // a second App keeps the one-pointer-per-(App, Agent) rule out of the way.
  const app2 = (await db.app.create({ data: { name: 'App2', urn: `${org.urn}:app2`, organizationId: orgId } })).id;
  await db.appMember.create({ data: { appId: app2, userId: member, role: 'member' } });
  // a recorded Agent that is soft-deleted still owns the chat (the turn answers nobody), so the pointer's Agent B does not list it.
  const gone = await M.createAgent({}, { orgRef: orgId, name: 'Gone', visibility: 'ORGANIZATION' }, ctx(member));
  await db.agent.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
  await add('recorded-deleted', await space('recorded-deleted', { appId: app2, sharedMemoryOfAgentId: B }), null, gone.id);
  // a named home (the caller's own personal memory, no pointer) is chosen by its legacy link like any other home.
  const named = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-named-${tag()}`, name: 'n', class: 'private', userId: member } });
  await db.agentMemoryItem.create({ data: { agentId: B, memoryId: named.id } });
  await add('named-legacy', named, B);
  // a GROUP home the caller is a member of, recorded to B with a legacy link to A: the recorded Agent answers. A group the
  // caller is NOT a member of lists nowhere, whatever its choice.
  const group = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-group-${tag()}`, name: 'g', class: 'group', visibility: 'GROUP', appId } });
  await db.memoryMember.create({ data: { memoryId: group.id, userId: member, role: 'reader' } });
  await db.agentMemoryItem.create({ data: { agentId: A, memoryId: group.id } });
  await add('group-recorded', group, B, B);
  const foreignGroup = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-fgroup-${tag()}`, name: 'fg', class: 'group', visibility: 'GROUP', appId } });
  await db.memoryMember.create({ data: { memoryId: foreignGroup.id, userId: (await db.user.create({ data: { handle: `g3464c-${tag()}` } })).id, role: 'reader' } });
  await chat(foreignGroup.id, 'chats:group-not-member', B); // the turn would answer B, but this caller does not read the home
  // a recorded Agent counts only while the home has an App: a readable App-less named home with one answers nobody.
  const namedRecorded = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-namedrec-${tag()}`, name: 'nr', class: 'private', userId: member } });
  await add('named-recorded-no-app', namedRecorded, null, B);
  // (A shared pointer and a personal pointer cannot share a home: chk_memory_shared_agent_scope keeps a shared pointer to App-class rows.)
  // no Agent at all: nobody answers it, so no list has it.
  await add('no-agent', await space('no-agent'), null);
  // personal pointer (the caller's own per-Agent memory), with no App.
  const personal = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-personal-${tag()}`, name: 'p', class: 'knowledge', visibility: 'ORGANIZATION', userMemoryOfAgentId: B, createdBy: member } });
  await add('personal', personal, B);
  // a home without an App ignores the recorded Agent, exactly as the turn does: the pointer (A) decides.
  const appless = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-appless-${tag()}`, name: 'p2', class: 'knowledge', visibility: 'ORGANIZATION', userMemoryOfAgentId: A, createdBy: member } });
  await add('home-without-app', appless, A, B);
});

async function turnChoice(h: Home) {
  const mem = await db.memory.findUniqueOrThrow({ where: { id: h.memoryId }, select: { id: true, appId: true, sharedMemoryOfAgentId: true, userMemoryOfAgentId: true } });
  return (await resolveChatHomeAgent(db, mem, undefined, h.root.id)).agent?.id ?? null;
}
const listed = async (agent: string, userId = member) => (await Q.myChats(null, { agentRef: agent }, ctx(userId))).map((c: { loc: string }) => c.loc).sort();

describe('#3464 slice C: the list and the turn choose the same Agent', () => {
  it('the table: each chat is in exactly the list of the Agent a turn picks, and a chat nobody answers is in none', async () => {
    for (const h of homes) expect(await turnChoice(h), `turn choice of ${h.name}`).toBe(h.expected);
    const byAgent = (id: string) => homes.filter((h) => h.expected === id).map((h) => `chats:${h.name}`).sort();
    expect(await listed(A)).toEqual(byAgent(A));
    expect(await listed(B)).toEqual(byAgent(B));
    expect(await listed(B)).not.toContain('chats:group-not-member');
    expect(byAgent(A)).toEqual(['chats:home-without-app', 'chats:legacy-both']);
    expect(byAgent(B)).toEqual(['chats:group-recorded', 'chats:legacy-b', 'chats:legacy-deleted', 'chats:legacy-recorded', 'chats:named-legacy', 'chats:personal', 'chats:recorded', 'chats:shared']);
  });

  it('myChatsPage items, total and a count-only page share the same where', async () => {
    for (const a of [A, B]) {
      const page = await Q.myChatsPage(null, { agentRef: a }, ctx(member));
      const count = await Q.myChatsPage(null, { agentRef: a, limit: 0 }, ctx(member));
      expect(page.items.map((c: { loc: string }) => c.loc).sort()).toEqual(await listed(a));
      expect([page.total, count.total]).toEqual([(await listed(a)).length, (await listed(a)).length]);
    }
  });

  it('history survives a lapse: an App that no longer installs the Agent keeps listing the chats it chose', async () => {
    await db.appAgent.deleteMany({ where: { appId, agentId: B } });
    expect((await listed(B)).sort()).toEqual(homes.filter((h) => h.expected === B).map((h) => `chats:${h.name}`).sort());
  });

  it('a non-member sees none of the team-space chats, whatever the choice', async () => {
    const theirs = await listed(B, other);
    expect(theirs).toEqual([]);
  });

  it('no createdBy filter: a chat another member started in the team space lists for a member', async () => {
    const mem = await space('by-other');
    const root = await chat(mem.id, 'chats:by-other', A);
    await db.node.update({ where: { id: root.id }, data: { createdBy: other } });
    expect(await listed(A)).toContain('chats:by-other');
  });
});
