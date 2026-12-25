/**
 * #3464 slice C (design amendment 3, Q5): `myChats(Y)` lists exactly the chats whose Agent a turn would choose as Y.
 *
 * One table of homes (recorded, shared pointer, personal pointer, legacy-linked, no Agent, a home without an App), and for
 * each chat two answers are compared: the Agent `resolveChatHomeAgent` picks for a turn, and the Agent whose `myChats` /
 * `myChatsPage` lists it. They must be the same, and a chat no Agent would answer is in no list. The list applies the
 * choice only: no licence or install reach check (Q3, history survives a lapse), and no `createdBy` filter.
 *
 * #7884 (the optional findings of the #7845 reviews): the legacy arm skips an Agent with no system memory (NULL or '') and a soft-deleted
 * Agent; a soft-deleted home lists nowhere; an App member outside a group, and a member of another App, see only what
 * they read; a page walk over the three arms returns the list in order.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { resolveChatHomeAgent } from '../../../lib/chatHomeAgent.js';

type ChatRow = { loc: string };
type ChatPage = { items: ChatRow[]; total: number; hasMore: boolean };
type Resolver<A, R> = (parent: unknown, args: A, ctx: Context) => Promise<R>;
const Q = resolvers.Query as unknown as {
  myChats: Resolver<{ agentRef: string }, ChatRow[]>;
  myChatsPage: Resolver<{ agentRef: string; limit?: number; offset?: number }, ChatPage>;
};
const M = resolvers.Mutation as unknown as {
  createAgent: Resolver<{ orgRef: string; name: string; visibility: string }, { id: string }>;
};
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const tag = () => generateId().slice(-8).toLowerCase();

let member: string, other: string, orgId: string, orgUrn: string, appId: string;
let A: string, B: string; // A is created first, so it is first in the legacy order
let noSystem: string, emptySystem: string, deletedAgent: string; // dated before A and B, so first in the legacy order
let appOnly: string; // an App member who is in no group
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
  orgUrn = org.urn;
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'ADMIN' } });
  A = (await M.createAgent({}, { orgRef: orgId, name: 'Agent A', visibility: 'ORGANIZATION' }, ctx(member))).id;
  B = (await M.createAgent({}, { orgRef: orgId, name: 'Agent B', visibility: 'ORGANIZATION' }, ctx(member))).id;
  appId = (await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: orgId } })).id;
  for (const a of [A, B]) await db.appAgent.create({ data: { appId, agentId: a } });
  await db.appMember.create({ data: { appId, userId: member, role: 'member' } });
  appOnly = (await db.user.create({ data: { handle: `a3464c-${tag()}` } })).id;
  await db.appMember.create({ data: { appId, userId: appOnly, role: 'member' } });
  // Three Agents the legacy arm must skip, each older than A and B: one with no system memory, one whose system memory id
  // is '', and one soft-deleted. They are installed like A and B, so only the choice rule can skip them.
  const early = (n: number) => new Date(Date.UTC(2020, 0, n));
  const olderAgent = async (name: string, n: number, data: { systemMemoryId?: string | null; deletedAt?: Date }) => {
    const id = (await M.createAgent({}, { orgRef: orgId, name, visibility: 'ORGANIZATION' }, ctx(member))).id;
    await db.agent.update({ where: { id }, data: { createdAt: early(n), ...data } });
    await db.appAgent.create({ data: { appId, agentId: id } });
    return id;
  };
  noSystem = await olderAgent('No system memory', 1, { systemMemoryId: null });
  emptySystem = await olderAgent('Empty system memory id', 2, { systemMemoryId: '' });
  deletedAgent = await olderAgent('Deleted', 3, { deletedAt: new Date() });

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
  // #7884: an Agent with no system memory (NULL or '') and a soft-deleted Agent are skipped, and the next one in the order
  // is chosen; a home linked only to such Agents is chosen by nobody.
  const legacyNoSystem = await space('legacy-no-system');
  for (const a of [noSystem, B]) await db.agentMemoryItem.create({ data: { agentId: a, memoryId: legacyNoSystem.id } });
  await add('legacy-no-system', legacyNoSystem, B);
  const legacyEmptySystem = await space('legacy-empty-system');
  for (const a of [emptySystem, B]) await db.agentMemoryItem.create({ data: { agentId: a, memoryId: legacyEmptySystem.id } });
  await add('legacy-empty-system', legacyEmptySystem, B);
  const legacyDeletedAgent = await space('legacy-deleted-agent');
  for (const a of [deletedAgent, A]) await db.agentMemoryItem.create({ data: { agentId: a, memoryId: legacyDeletedAgent.id } });
  await add('legacy-deleted-agent', legacyDeletedAgent, A);
  const legacyNone = await space('legacy-none');
  for (const a of [noSystem, emptySystem, deletedAgent]) await db.agentMemoryItem.create({ data: { agentId: a, memoryId: legacyNone.id } });
  await add('legacy-none', legacyNone, null);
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
  // The same for A, chosen by its legacy link rather than a record.
  const foreignGroupA = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-fgroupa-${tag()}`, name: 'fga', class: 'group', visibility: 'GROUP', appId } });
  await db.memoryMember.create({ data: { memoryId: foreignGroupA.id, userId: (await db.user.create({ data: { handle: `h3464c-${tag()}` } })).id, role: 'reader' } });
  await db.agentMemoryItem.create({ data: { agentId: A, memoryId: foreignGroupA.id } });
  await chat(foreignGroupA.id, 'chats:group-not-member-a');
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

/**
 * #8192, #8281: the budget of the five cases whose body reads the most: the table (17 turn choices and 4 lists), the nobody case (7 lists),
 * the page walk (four pages, a list and an ordering query), the soft-deleted home (5 lists) and the page-items case (10 calls). Each is a
 * FIXED number of round trips (the table is pinned at 17 homes and the walk at its page count), and the body alone takes 0.17 to 0.39 s on
 * an idle host (measured; the 0.5 s `beforeEach` is no part of it: a test's timeout covers its body only, and a 200 ms timeout on a case with
 * a 50 ms body and that setup passes). On the loaded shards of #8139 and #8274 four of them ran past the 5 s default (the reports, 6125 and
 * 6008 ms, are the 5 s plus the setup): a body at least 19x its idle time, while the setup ran about 2x. That ratio, not a slow case, is the
 * cause shared by the four, and the default leaves 13x headroom to the slowest body (20x to the others). 30 s is about 80x the slowest idle
 * body and 6x the 5 s seen failing: it bounds a fixed amount of work, never a loop that runs away. The five cases with a body of 30 to 90 ms
 * keep the default.
 */
const LIST_CASE_BUDGET_MS = 30_000;

describe('#3464 slice C: the list and the turn choose the same Agent', () => {
  it('the table: each chat is in exactly the list of the Agent a turn picks, and a chat nobody answers is in none', async () => {
    expect(homes).toHaveLength(17); // the work the budget above bounds: a longer table is a reason to size it again
    for (const h of homes) expect(await turnChoice(h), `turn choice of ${h.name}`).toBe(h.expected);
    const byAgent = (id: string) => homes.filter((h) => h.expected === id).map((h) => `chats:${h.name}`).sort();
    expect(await listed(A)).toEqual(byAgent(A));
    expect(await listed(B)).toEqual(byAgent(B));
    expect(await listed(B)).not.toContain('chats:group-not-member');
    expect(await listed(A)).not.toContain('chats:group-not-member-a');
    expect(byAgent(A)).toEqual(['chats:home-without-app', 'chats:legacy-both', 'chats:legacy-deleted-agent']);
    expect(byAgent(B)).toEqual([
      'chats:group-recorded', 'chats:legacy-b', 'chats:legacy-deleted', 'chats:legacy-empty-system', 'chats:legacy-no-system',
      'chats:legacy-recorded', 'chats:named-legacy', 'chats:personal', 'chats:recorded', 'chats:shared',
    ]);
  }, LIST_CASE_BUDGET_MS);

  it('a chat no Agent would answer is listed under no Agent, the skipped ones included', async () => {
    const nobody = homes.filter((h) => h.expected === null).map((h) => `chats:${h.name}`).sort();
    expect(nobody).toEqual(['chats:legacy-none', 'chats:named-recorded-no-app', 'chats:no-agent', 'chats:recorded-deleted']);
    for (const agent of [A, B, noSystem, emptySystem, deletedAgent]) {
      const list = await listed(agent);
      for (const loc of nobody) expect(list, `${loc} under ${agent}`).not.toContain(loc);
    }
    // The skipped Agents list nothing of this table: each is linked, never chosen.
    for (const agent of [noSystem, emptySystem]) expect(await listed(agent)).toEqual([]);
  }, LIST_CASE_BUDGET_MS);

  it('a page walk over the three arms (recorded, pointer, legacy) returns the list, in order, once each', async () => {
    const expected = homes.filter((h) => h.expected === B).length;
    const step = 3; // smaller than the list, and not a divisor of it, so the last page is short
    expect([expected > step, expected % step !== 0]).toEqual([true, true]);
    const walked: string[] = [];
    let pages = 0;
    for (let offset = 0; ; offset += step) {
      const page = await Q.myChatsPage(null, { agentRef: B, limit: step, offset }, ctx(member));
      pages += 1;
      expect(page.total).toBe(expected);
      walked.push(...page.items.map((c) => c.loc));
      expect(page.hasMore).toBe(offset + step < expected);
      if (!page.hasMore) break;
    }
    // The walk's work is fixed: one call per page and then one full list below (#8192). Pinned, so the explicit budget at the end of
    // this case bounds a known number of round trips and never a loop that runs away.
    expect(pages).toBe(Math.ceil(expected / step));
    expect(new Set(walked).size).toBe(walked.length);
    expect([...walked].sort()).toEqual(await listed(B));
    // The documented order: newest first by last update, then by id.
    const roots = await db.node.findMany({ where: { loc: { in: walked }, memoryId: { in: homes.map((h) => h.memoryId) } }, select: { loc: true, updatedAt: true, id: true } });
    const byLoc = new Map(roots.map((r) => [r.loc, r]));
    const ordered = [...walked].sort((x, y) => {
      const a = byLoc.get(x)!, b = byLoc.get(y)!;
      return b.updatedAt.getTime() - a.updatedAt.getTime() || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0);
    });
    expect(walked).toEqual(ordered);
    // The walk crossed every arm: a recorded Agent, a shared pointer, a personal pointer and a legacy link.
    expect(walked).toEqual(expect.arrayContaining(['chats:recorded', 'chats:shared', 'chats:personal', 'chats:legacy-b']));
  }, LIST_CASE_BUDGET_MS);

  it('a chat in a soft-deleted home lists nowhere, whichever arm chose it', async () => {
    // A fresh App: this App and App2 already hold B's one shared pointer each.
    const app4 = (await db.app.create({ data: { name: 'App4', urn: `${orgUrn}:app4`, organizationId: orgId } })).id;
    await db.appMember.create({ data: { appId: app4, userId: member, role: 'member' } });
    const pointer = await space('deleted-home-pointer', { appId: app4, sharedMemoryOfAgentId: B });
    await chat(pointer.id, 'chats:deleted-home-pointer');
    const legacy = await space('deleted-home-legacy');
    await db.agentMemoryItem.create({ data: { agentId: A, memoryId: legacy.id } });
    await chat(legacy.id, 'chats:deleted-home-legacy');
    const named = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `m3464c-delgroup-${tag()}`, name: 'dg', class: 'group', visibility: 'GROUP', appId } });
    await db.memoryMember.create({ data: { memoryId: named.id, userId: member, role: 'reader' } });
    await chat(named.id, 'chats:deleted-home-named', B);
    // Positive control: live, each lists under its Agent.
    expect(await listed(B)).toEqual(expect.arrayContaining(['chats:deleted-home-pointer', 'chats:deleted-home-named']));
    expect(await listed(A)).toContain('chats:deleted-home-legacy');
    await db.memory.updateMany({ where: { id: { in: [pointer.id, legacy.id, named.id] } }, data: { deletedAt: new Date() } });
    expect(await listed(A)).not.toContain('chats:deleted-home-legacy');
    expect(await listed(B)).not.toContain('chats:deleted-home-pointer');
    expect(await listed(B)).not.toContain('chats:deleted-home-named');
  }, LIST_CASE_BUDGET_MS);

  it('an App member outside the group sees the App\'s team-space chats and none of the group\'s', async () => {
    // Exactly the team-space rows of the App: not the groups, and not the member's own personal or private homes.
    expect(await listed(B, appOnly)).toEqual([
      'chats:legacy-b', 'chats:legacy-deleted', 'chats:legacy-empty-system', 'chats:legacy-no-system', 'chats:legacy-recorded',
      'chats:recorded', 'chats:shared',
    ]);
    expect(await listed(A, appOnly)).toEqual(['chats:legacy-both', 'chats:legacy-deleted-agent']);
  });

  it('myChatsPage items, total and a count-only page share the same where', async () => {
    for (const a of [A, B]) {
      const page = await Q.myChatsPage(null, { agentRef: a }, ctx(member));
      const count = await Q.myChatsPage(null, { agentRef: a, limit: 0 }, ctx(member));
      expect(page.items.map((c: { loc: string }) => c.loc).sort()).toEqual(await listed(a));
      expect([page.total, count.total]).toEqual([(await listed(a)).length, (await listed(a)).length]);
    }
  }, LIST_CASE_BUDGET_MS);

  it('history survives a lapse: an App that no longer installs the Agent keeps listing the chats it chose', async () => {
    await db.appAgent.deleteMany({ where: { appId, agentId: B } });
    expect(await listed(B)).toEqual(homes.filter((h) => h.expected === B).map((h) => `chats:${h.name}`).sort());
  });

  it('a non-member sees none of the team-space chats, whatever the choice', async () => {
    expect(await listed(B, other)).toEqual([]);
    expect(await listed(A, other)).toEqual([]);
  });

  it('a member of another App sees that App\'s chats and none of this App\'s, whatever the choice', async () => {
    const elsewhere = (await db.user.create({ data: { handle: `e3464c-${tag()}` } })).id;
    const app3 = (await db.app.create({ data: { name: 'App3', urn: `${orgUrn}:app3`, organizationId: orgId } })).id;
    await db.appAgent.create({ data: { appId: app3, agentId: B } });
    await db.appMember.create({ data: { appId: app3, userId: elsewhere, role: 'member' } });
    await chat((await space('other-app', { appId: app3, sharedMemoryOfAgentId: B })).id, 'chats:other-app');
    expect(await listed(B, elsewhere)).toEqual(['chats:other-app']);
    expect(await listed(A, elsewhere)).toEqual([]);
    expect(await listed(B)).not.toContain('chats:other-app');
  });

  it('no createdBy filter: a chat another member started in the team space lists for a member', async () => {
    const mem = await space('by-other');
    const root = await chat(mem.id, 'chats:by-other', A);
    await db.node.update({ where: { id: root.id }, data: { createdBy: other } });
    expect(await listed(A)).toContain('chats:by-other');
  });
});
