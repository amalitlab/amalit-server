/**
 * hadron-internal#249 (cor:acl:100:03): a session scoped to one shared organization reads, through the MCP memory gate,
 * exactly what the GraphQL access list gives it: that organization's memories and PUBLIC ones, and nothing of the
 * person's other organizations. The MCP gate is also what two GraphQL doors ask (`gatedAgent` for the Agent task,
 * process and instruction lists, and `renderRunNode`'s full-URN include reader), so they are pinned here too.
 *
 * The person is an ADMIN of two organizations, A and B, and manages an Agent in each. The scoped session carries A.
 * Each refusal is pinned against the answer for something that does not exist, so the refusal is no oracle.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { canReadMemory, canWriteToMemory, getMemoryAccess } from '../../modules/core/mcp/access-control.js';
import { memoryAccessRules } from '../../modules/core/lib/auth/memoryAccessRules.js';
import { getOrgReadableMemoryIds } from '../../modules/core/lib/auth/orgReadableMemory.js';
import { getAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const NOTICE = '[Include unavailable]';

let personId: string;
let actorId: string;
let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let agentA: { id: string; memoryId: string };
let agentB: { id: string; memoryId: string };
/** Memories by name: knowledge in A and in B, a group in B the person is a member of, PUBLIC knowledge in B. */
const mem: Record<'knowA' | 'knowB' | 'groupB' | 'publicB', { id: string; urn: string }> = {} as never;
let runMemUrn: string;

const own = (): AuthContext => ({ workerCredential: null, userId: personId, roles: ['READER'], clientId: `user:${personId}` });
/** The person's request scoped to org A (the shape the auth middleware builds from a scoped JWT). */
const scoped = (): AuthContext => ({
  ...own(),
  impersonation: { sessionId: `sess-${personId}`, actorUserId: actorId, orgId: orgA.id, expiresAt: new Date('2099-01-01') },
});
const gql = (auth: AuthContext): Context => ({ db, ...auth } as Context);

const mkKnowledge = async (orgId: string, name: string, extra: Record<string, unknown> = {}) => {
  const n = generateId().slice(-8).toLowerCase();
  const org = orgId === orgA.id ? orgA : orgB;
  return db.memory.create({
    data: { id: generateId(), name, urn: `${org.urn}:${name.toLowerCase()}-${n}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: orgId, ...extra } as never,
    select: { id: true, urn: true },
  });
};
const mkNode = (memoryId: string, loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content, tags: [], ...extra } as never });
const mkAgent = async (orgId: string, name: string) => {
  const created = await M.createAgent({}, { orgRef: orgId, name }, gql(own()));
  const row = await db.agent.findUniqueOrThrow({ where: { id: created.id }, select: { id: true, systemMemoryId: true } });
  // createAgent seeds the `tasks` index; add it only where it did not.
  if (!(await db.node.findUnique({ where: { loc_memoryId: { loc: 'tasks', memoryId: row.systemMemoryId! } } }))) {
    await mkNode(row.systemMemoryId!, 'tasks', 'tasks index');
  }
  await mkNode(row.systemMemoryId!, 'tasks:do-it', `${name} task`, { isRunnable: true });
  const [index, task] = await Promise.all(['tasks', 'tasks:do-it'].map((loc) =>
    db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId: row.systemMemoryId! } } })));
  await db.edge.create({ data: { memoryId: row.systemMemoryId!, sourceId: task.id, targetId: index.id, name: 'when asked', loc: `e-${generateId()}` } });
  return { id: row.id, memoryId: row.systemMemoryId! };
};

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8).toLowerCase();
  orgA = await db.organization.create({ data: { id: generateId(), name: 'scope-a', urn: `scope249a-${n}.test` }, select: { id: true, urn: true } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'scope-b', urn: `scope249b-${n}.test` }, select: { id: true, urn: true } });
  personId = (await db.user.create({ data: { handle: `scope-person-${n}`, roles: ['READER'] } })).id;
  actorId = (await db.user.create({ data: { handle: `scope-actor-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: orgA.id, userId: personId, role: 'ADMIN' },
    { organizationId: orgB.id, userId: personId, role: 'ADMIN' },
    { organizationId: orgA.id, userId: actorId, role: 'ADMIN' },
  ] });
  agentA = await mkAgent(orgA.id, 'Agent A');
  agentB = await mkAgent(orgB.id, 'Agent B');

  mem.knowA = await mkKnowledge(orgA.id, 'KnowA');
  mem.knowB = await mkKnowledge(orgB.id, 'KnowB');
  mem.publicB = await mkKnowledge(orgB.id, 'PublicB', { visibility: 'PUBLIC' });
  mem.groupB = await db.memory.create({
    data: { id: generateId(), name: 'GroupB', urn: `${orgB.urn}:groupb-${n}`, class: 'group', visibility: 'GROUP', organizationId: orgB.id } as never,
    select: { id: true, urn: true },
  });
  await db.memoryMember.create({ data: { memoryId: mem.groupB.id, userId: personId, role: 'reader' } });
  for (const [name, m] of Object.entries(mem)) await mkNode(m.id, 'snippet', `${name.toUpperCase()}-TEXT`);

  // The run nodes live in A's knowledge memory, which the scoped session reads: one runnable node per include target.
  runMemUrn = mem.knowA.urn;
  for (const name of Object.keys(mem)) {
    await mkNode(mem.knowA.id, `tasks:${name}`, `${name}[{{> hrn:node:${(mem as any)[name].urn}:snippet}}] end`, { isRunnable: true });
  }
  await mkNode(mem.knowA.id, 'tasks:missing', `missing[{{> hrn:node:${mem.knowB.urn}:no-such-node}}] end`, { isRunnable: true });
});

describe('#249 the MCP access map under a scoped session holds only the shared organization', () => {
  it('without a scope the person reads both organizations (the baseline the scope narrows)', async () => {
    const access = await getMemoryAccess(db, own());
    for (const id of [mem.knowA.id, mem.knowB.id, mem.groupB.id, mem.publicB.id, agentA.memoryId, agentB.memoryId]) {
      expect(access.has(id), id).toBe(true);
    }
  });

  it('scoped to A: A\'s memories and PUBLIC ones stay; B\'s knowledge, B\'s group and B\'s Agent instructions leave', async () => {
    const access = await getMemoryAccess(db, scoped());
    expect({
      knowA: access.has(mem.knowA.id), publicB: access.has(mem.publicB.id), agentA: access.has(agentA.memoryId),
      knowB: access.has(mem.knowB.id), groupB: access.has(mem.groupB.id), agentB: access.has(agentB.memoryId),
    }).toEqual({ knowA: true, publicB: true, agentA: true, knowB: false, groupB: false, agentB: false });
  });

  it('scoped to A: the point read gate answers as the map does', async () => {
    const reads = Object.fromEntries(await Promise.all(([
      ['knowA', mem.knowA.id], ['publicB', mem.publicB.id], ['agentA', agentA.memoryId],
      ['knowB', mem.knowB.id], ['groupB', mem.groupB.id], ['agentB', agentB.memoryId],
    ] as const).map(async ([k, id]) => [k, await canReadMemory(db, scoped(), id)])));
    expect(reads).toEqual({ knowA: true, publicB: true, agentA: true, knowB: false, groupB: false, agentB: false });
  });

  it('scoped to A: amalit_get_node on a node in B answers as a node in a memory that does not exist', async () => {
    const mcp = createTestableMcpServer(scoped());
    const inB = await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${mem.knowB.urn}:snippet` });
    const nowhere = await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${orgB.urn}:no-such-memory:snippet` });
    expect(inB).not.toContain('KNOWB-TEXT');
    expect(inB).toBe(nowhere);
    expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${mem.knowA.urn}:snippet` })).toContain('KNOWA-TEXT');
  });
});

describe('#249 GraphQL Agent lists (gatedAgent) under a scoped session', () => {
  const unknownAgent = async (auth: AuthContext) => {
    try {
      await Q.agentTaskList({}, { ref: generateId() }, gql(auth));
    } catch (e: any) {
      return e.extensions?.code ?? e.code;
    }
    throw new Error('an unknown Agent was listed');
  };

  it('scoped to A: agentTaskList for the Agent the person manages in B answers as an unknown Agent does', async () => {
    const code = await unknownAgent(scoped());
    expect(code).toBe('AGENT_NOT_FOUND');
    await expect(Q.agentTaskList({}, { ref: agentB.id }, gql(scoped()))).rejects.toMatchObject({ code });
  });

  it('scoped to A: agentProcessList for B\'s Agent is refused the same way', async () => {
    await expect(Q.agentProcessList({}, { ref: agentB.id }, gql(scoped()))).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' });
  });

  it('scoped to A: agentInstructions for B\'s Agent is refused the same way', async () => {
    await expect(Q.agentInstructions({}, { agentRef: agentB.id, phrase: 'do it' }, gql(scoped()))).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' });
  });

  it('stays: the scoped session lists A\'s Agent; the person without a scope lists both', async () => {
    const titles = async (auth: AuthContext, ref: string) =>
      ((await Q.agentTaskList({}, { ref }, gql(auth))) as Array<{ node: { content: string } }>).map((t) => t.node.content);
    expect(await titles(scoped(), agentA.id)).toEqual(['Agent A task']);
    expect(await titles(own(), agentA.id)).toEqual(['Agent A task']);
    expect(await titles(own(), agentB.id)).toEqual(['Agent B task']);
  });
});

describe('#249 GraphQL renderRunNode includes under a scoped session', () => {
  const render = async (auth: AuthContext, name: string) => {
    const text = (await Q.renderRunNode({}, { nodeRef: `hrn:node:${runMemUrn}:tasks:${name}` }, gql(auth))) as string;
    const m = text.match(new RegExp(`${name}\\[(.*?)\\] end`, 's'));
    if (!m) throw new Error(`no ${name} segment in: ${text}`);
    return m[1];
  };

  it('scoped to A: an include of a node in B gives the notice a missing include gives', async () => {
    expect(await render(scoped(), 'missing')).toBe(NOTICE);
    expect(await render(scoped(), 'knowB')).toBe(NOTICE);
    expect(await render(scoped(), 'groupB')).toBe(NOTICE);
  });

  it('stays: A\'s and PUBLIC includes splice in under the scope; without a scope B\'s splice in too', async () => {
    expect(await render(scoped(), 'knowA')).toBe('KNOWA-TEXT');
    expect(await render(scoped(), 'publicB')).toBe('PUBLICB-TEXT');
    expect(await render(own(), 'knowB')).toBe('KNOWB-TEXT');
    expect(await render(own(), 'groupB')).toBe('GROUPB-TEXT');
  });
});

describe('#249 the App fold under a scoped session holds only the shared organization\'s Apps', () => {
  let appA: { id: string }, appB: { id: string };
  let teamA: { id: string; urn: string }, teamB: { id: string; urn: string };

  beforeEach(async () => {
    appA = await db.app.create({ data: { organizationId: orgA.id, name: 'App A', urn: `${orgA.urn}:app-a` }, select: { id: true } });
    appB = await db.app.create({ data: { organizationId: orgB.id, name: 'App B', urn: `${orgB.urn}:app-b` }, select: { id: true } });
    await db.appMember.createMany({ data: [{ appId: appA.id, userId: personId, role: 'member' }, { appId: appB.id, userId: personId, role: 'member' }] });
    teamA = await db.memory.create({ data: { id: generateId(), name: 'TeamA', urn: `${orgA.urn}:team-a`, class: 'app', appId: appA.id, organizationId: orgA.id } as never, select: { id: true, urn: true } });
    teamB = await db.memory.create({ data: { id: generateId(), name: 'TeamB', urn: `${orgB.urn}:team-b`, class: 'app', appId: appB.id, organizationId: orgB.id } as never, select: { id: true, urn: true } });
    await mkNode(teamA.id, 'snippet', 'TEAMA-TEXT');
    await mkNode(teamB.id, 'snippet', 'TEAMB-TEXT');
    await mkNode(mem.knowA.id, 'tasks:teamA', `teamA[{{> hrn:node:${teamA.urn}:snippet}}] end`, { isRunnable: true });
    await mkNode(mem.knowA.id, 'tasks:teamB', `teamB[{{> hrn:node:${teamB.urn}:snippet}}] end`, { isRunnable: true });
  });

  it('without a scope the person reads both Apps\' team spaces (the baseline)', async () => {
    const access = await getMemoryAccess(db, own());
    expect([access.has(teamA.id), access.has(teamB.id)]).toEqual([true, true]);
  });

  it('scoped to A: B\'s App team space leaves the map, with no App selected and with App B selected; A\'s stays', async () => {
    const unselected = await getMemoryAccess(db, scoped());
    const selectedB = await getMemoryAccess(db, { ...scoped(), appId: appB.id });
    const selectedA = await getMemoryAccess(db, { ...scoped(), appId: appA.id });
    expect({
      unselected: [unselected.has(teamA.id), unselected.has(teamB.id)],
      selectedB: selectedB.has(teamB.id),
      selectedA: selectedA.has(teamA.id),
    }).toEqual({ unselected: [true, false], selectedB: false, selectedA: true });
  });

  it('scoped to A: renderRunNode\'s include of a node in B\'s App team space gives the missing-include notice', async () => {
    const segment = async (auth: AuthContext, name: string) => {
      const text = (await Q.renderRunNode({}, { nodeRef: `hrn:node:${runMemUrn}:tasks:${name}` }, gql(auth))) as string;
      return text.match(new RegExp(`${name}\\[(.*?)\\] end`, 's'))?.[1];
    };
    expect(await segment(scoped(), 'teamB')).toBe(NOTICE);
    expect(await segment(scoped(), 'teamA')).toBe('TEAMA-TEXT');
    expect(await segment(own(), 'teamB')).toBe('TEAMB-TEXT');
  });
});

describe('#249 a scoped session reaches none of what the person owns themselves, and the list and search doors hold to the shared organization', () => {
  let ownApp: { id: string };
  let ownTeam: { id: string; urn: string };
  let ownMemory: { id: string; urn: string };

  beforeEach(async () => {
    const n = generateId().slice(-8).toLowerCase();
    // A person's own App has no organization (cor:acl:100:03: "Agents and apps the target owns personally").
    ownApp = await db.app.create({ data: { ownerUserId: personId, name: 'Own App', urn: `scope249own-${n}.test:own-app` } as never, select: { id: true } });
    await db.appMember.create({ data: { appId: ownApp.id, userId: personId, role: 'owner' } as never });
    ownTeam = await db.memory.create({
      data: { id: generateId(), name: 'OwnTeam', urn: `scope249own-${n}.test:own-team`, class: 'app', appId: ownApp.id, ownerUserId: personId } as never,
      select: { id: true, urn: true },
    });
    ownMemory = await db.memory.create({
      data: { id: generateId(), name: 'OwnKnow', urn: `scope249own-${n}.test:own-know`, class: 'knowledge', visibility: 'ORGANIZATION', ownerUserId: personId } as never,
      select: { id: true, urn: true },
    });
    await mkNode(ownTeam.id, 'snippet', 'OWNTEAM-TEXT');
    await mkNode(ownMemory.id, 'snippet', 'OWNKNOW-TEXT');
  });

  it('without a scope the person reads their own App\'s team space and their own memory (the baseline)', async () => {
    const access = await getMemoryAccess(db, own());
    expect([access.has(ownTeam.id), access.has(ownMemory.id)]).toEqual([true, true]);
    expect([await canReadMemory(db, own(), ownTeam.id), await canReadMemory(db, own(), ownMemory.id)]).toEqual([true, true]);
  });

  it('scoped to A: the person\'s own App (no organization) does not fold, unselected or selected, and their own memory is out of the map and the point gate', async () => {
    const unselected = await getMemoryAccess(db, scoped());
    const selected = await getMemoryAccess(db, { ...scoped(), appId: ownApp.id });
    expect({
      unselectedTeam: unselected.has(ownTeam.id), selectedTeam: selected.has(ownTeam.id), ownMemory: unselected.has(ownMemory.id),
      readTeam: await canReadMemory(db, scoped(), ownTeam.id), readOwn: await canReadMemory(db, scoped(), ownMemory.id),
    }).toEqual({ unselectedTeam: false, selectedTeam: false, ownMemory: false, readTeam: false, readOwn: false });
  });

  it('scoped to A: the App fold itself holds no row of the person\'s own App, unselected or selected (judged before the owner filter that follows every arm)', async () => {
    const fold = (caller: AuthContext) => memoryAccessRules().appIdReach.reach({ db, caller });
    const [unscoped, unselected, selected] = await Promise.all([fold(own()), fold(scoped()), fold({ ...scoped(), appId: ownApp.id })]);
    expect({ unscoped: unscoped.has(ownTeam.id), unselected: unselected.has(ownTeam.id), selected: selected.has(ownTeam.id) })
      .toEqual({ unscoped: true, unselected: false, selected: false });
  });

  it('scoped to A: amalit_list_memories lists A\'s and PUBLIC memories and none of B\'s or the person\'s own', async () => {
    const listed = await createTestableMcpServer(scoped()).callToolText('amalit_list_memories', {});
    expect(listed).toContain(mem.knowA.urn);
    expect(listed).toContain(mem.publicB.urn);
    for (const m of [mem.knowB, mem.groupB, ownTeam, ownMemory]) expect(listed, m.urn).not.toContain(m.urn);
    const unscoped = await createTestableMcpServer(own()).callToolText('amalit_list_memories', {});
    for (const m of [mem.knowB, mem.groupB, ownMemory]) expect(unscoped, m.urn).toContain(m.urn);
  });

  it('scoped to A: amalit_find_nodes in a memory of B answers as in a memory that does not exist; in A it finds', async () => {
    const mcp = createTestableMcpServer(scoped());
    const inB = await mcp.callToolText('amalit_find_nodes', { query: '*', memoryUrn: mem.knowB.urn });
    const nowhere = await mcp.callToolText('amalit_find_nodes', { query: '*', memoryUrn: `${orgB.urn}:no-such-memory` });
    expect(inB).not.toContain('snippet');
    expect(inB.replaceAll(mem.knowB.urn, '<urn>')).toBe(nowhere.replaceAll(`${orgB.urn}:no-such-memory`, '<urn>'));
    expect(await mcp.callToolText('amalit_find_nodes', { query: '*', memoryUrn: mem.knowA.urn })).toContain('snippet');
  });
});

describe('#8669 a scoped session reads and writes none of the person\'s personal and private memories', () => {
  let personal: { id: string };
  let privateMem: { id: string };

  beforeEach(async () => {
    const n = generateId().slice(-8).toLowerCase();
    // Free-standing (no App, no Agent): for the owner acting as themselves the strict-owner check is the whole gate.
    personal = await db.memory.create({
      data: { id: generateId(), name: 'Personal', urn: `scope8669-${n}.test:personal`, class: 'personal', userId: personId, ownerUserId: personId } as never,
      select: { id: true },
    });
    privateMem = await db.memory.create({
      data: { id: generateId(), name: 'Private', urn: `scope8669-${n}.test:private`, class: 'private', userId: personId, ownerUserId: personId } as never,
      select: { id: true },
    });
  });

  const gates = async (auth: AuthContext) => ({
    readPersonal: await canReadMemory(db, auth, personal.id), writePersonal: await canWriteToMemory(db, auth, personal.id),
    readPrivate: await canReadMemory(db, auth, privateMem.id), writePrivate: await canWriteToMemory(db, auth, privateMem.id),
  });

  it('without a scope the owner reads and writes both (the baseline)', async () => {
    expect(await gates(own())).toEqual({ readPersonal: true, writePersonal: true, readPrivate: true, writePrivate: true });
  });

  it('scoped to A: the strict-owner path refuses all four, and the access map, which never holds such a row, cannot admit one', async () => {
    const access = await getMemoryAccess(db, scoped());
    expect([access.has(personal.id), access.has(privateMem.id)]).toEqual([false, false]);
    expect(await gates(scoped())).toEqual({ readPersonal: false, writePersonal: false, readPrivate: false, writePrivate: false });
  });
});

describe('#8669 a scoped session folds the team space only of the shared organization\'s Apps the person is a member of', () => {
  let readerId: string;
  let memberApp: { id: string }, otherApp: { id: string };
  let memberTeam: { id: string }, otherTeam: { id: string };

  /** A READER of org A: below CONTRIBUTOR, so only an AppMember row makes them a participant of one of A's Apps. */
  const readerScoped = (appId?: string): AuthContext => ({
    workerCredential: null, userId: readerId, roles: ['READER'], clientId: `user:${readerId}`,
    impersonation: { sessionId: `sess-${readerId}`, actorUserId: actorId, orgId: orgA.id, expiresAt: new Date('2099-01-01') },
    ...(appId ? { appId } : {}),
  });

  beforeEach(async () => {
    const n = generateId().slice(-8).toLowerCase();
    readerId = (await db.user.create({ data: { handle: `scope-reader-${n}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgA.id, userId: readerId, role: 'READER' } });
    memberApp = await db.app.create({ data: { organizationId: orgA.id, name: 'Member App', urn: `${orgA.urn}:member-app` }, select: { id: true } });
    otherApp = await db.app.create({ data: { organizationId: orgA.id, name: 'Other App', urn: `${orgA.urn}:other-app` }, select: { id: true } });
    await db.appMember.create({ data: { appId: memberApp.id, userId: readerId, role: 'member' } });
    memberTeam = await db.memory.create({ data: { id: generateId(), name: 'MemberTeam', urn: `${orgA.urn}:member-team`, class: 'app', appId: memberApp.id, organizationId: orgA.id } as never, select: { id: true } });
    otherTeam = await db.memory.create({ data: { id: generateId(), name: 'OtherTeam', urn: `${orgA.urn}:other-team`, class: 'app', appId: otherApp.id, organizationId: orgA.id } as never, select: { id: true } });
  });

  it('scoped to A: the App the reader is a member of folds its team space; the App they are not a member of does not, unselected', async () => {
    const access = await getMemoryAccess(db, readerScoped());
    expect({ member: access.has(memberTeam.id), other: access.has(otherTeam.id) }).toEqual({ member: true, other: false });
    expect({ member: await canReadMemory(db, readerScoped(), memberTeam.id), other: await canReadMemory(db, readerScoped(), otherTeam.id) })
      .toEqual({ member: true, other: false });
  });
});

describe('#8669 getOrgReadableMemoryIds: the id narrowing and the organization bound are two named options, each doing its own job', () => {
  it('a point read held to A answers A\'s memory and refuses B\'s; without the bound B\'s is read; a list narrows the same way', async () => {
    const read = (memoryId: string | string[], restrictToOrgId?: string) =>
      getOrgReadableMemoryIds(db, personId, { onlyMemoryId: memoryId, ...(restrictToOrgId ? { restrictToOrgId } : {}) });
    expect({
      knowAinA: await read(mem.knowA.id, orgA.id),
      knowBinA: await read(mem.knowB.id, orgA.id),
      publicBinA: await read(mem.publicB.id, orgA.id),
      knowBunbound: await read(mem.knowB.id),
      listInA: (await read([mem.knowA.id, mem.knowB.id, mem.groupB.id], orgA.id)).sort(),
    }).toEqual({
      knowAinA: [mem.knowA.id], knowBinA: [], publicBinA: [mem.publicB.id], knowBunbound: [mem.knowB.id], listInA: [mem.knowA.id],
    });
  });

  it('both callers pass them in their places: the MCP map and the GraphQL point read, scoped to A, keep A\'s memory and drop B\'s', async () => {
    const access = await getMemoryAccess(db, scoped());
    expect({
      mcpKnowA: access.has(mem.knowA.id), mcpKnowB: access.has(mem.knowB.id),
      gqlKnowA: await getAccessibleMemoryIds(gql(scoped()), mem.knowA.id),
      gqlKnowB: await getAccessibleMemoryIds(gql(scoped()), mem.knowB.id),
      gqlKnowBunscoped: await getAccessibleMemoryIds(gql(own()), mem.knowB.id),
    }).toEqual({ mcpKnowA: true, mcpKnowB: false, gqlKnowA: [mem.knowA.id], gqlKnowB: [], gqlKnowBunscoped: [mem.knowB.id] });
  });
});
