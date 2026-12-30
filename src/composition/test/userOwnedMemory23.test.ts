/**
 * hadron-internal#23 (cor:acl:100:03, cor:urn:010:01): the MCP memory gate answers like GraphQL, caller by caller, for a
 * memory a person owns.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { canReadMemory, canWriteToMemory, getAccessibleMemoryIds, getMemoryAccess } from '../../modules/core/mcp/access-control.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const LOC = 'prompts:boot';
const BODY = 'BODY-23';
let org: { id: string }, u: { id: string }, support: { id: string };
let agent: { id: string; urn: string }, memId: string, memUrn: string, nodeId: string;
let owned: { id: string; urn: string }, shared: { id: string; urn: string };

const plain = (userId: string): AuthContext => ({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}` });
const viewer = (): AuthContext => ({ ...plain(u.id), impersonation: { sessionId: 'sess-23', actorUserId: support.id, orgId: org.id, expiresAt: new Date('2099-01-01') } } as AuthContext);
const gql = (a: AuthContext): Context => ({ workerCredential: null, db, userId: a.userId, roles: a.roles, impersonation: (a as any).impersonation } as Context);
const mcp = (a: AuthContext) => createTestableMcpServer(a);

async function memoryWithNode(data: Record<string, unknown>) {
  const id = generateId();
  const row = await db.memory.create({ data: { id, name: id, urn: `m23-${id.toLowerCase()}.example:kb`, class: 'knowledge', ...data } as never });
  await db.node.create({ data: { id: generateId(), memoryId: id, loc: LOC, name: LOC, content: BODY } });
  return { id, urn: row.urn };
}

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'org-23', urn: `o23-${s}.example` } });
  u = await db.user.create({ data: { id: generateId(), handle: `u23-${s}`, roles: ['READER'] } });
  support = await db.user.create({ data: { id: generateId(), handle: `s23-${s}`, roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'READER' } });
  const created = await M.createAgent({}, { name: 'Personal Agent' }, gql(plain(u.id)));
  const row = await db.agent.findUniqueOrThrow({ where: { id: created.id } });
  expect(row.ownerUserId).toBe(u.id);
  expect(row.organizationId).toBeNull();
  agent = { id: row.id, urn: row.urn };
  memId = row.systemMemoryId as string;
  const mem = await db.memory.findUniqueOrThrow({ where: { id: memId } });
  expect(mem.class).toBe('system');
  memUrn = mem.urn;
  nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memId, loc: LOC, name: LOC, content: BODY } })).id;
  owned = await memoryWithNode({ ownerUserId: u.id });
  shared = await memoryWithNode({ organizationId: org.id });
});

const CODE = 'task.finish.n23';
const batchArgs = () => [{ refs: [nodeUrn()] }, { refs: [nodeId] }, { memoryUrn: memUrn, locPrefix: 'prompts' }];
const findArgs = () => [{ query: LOC, memoryUrn: memUrn }, { query: LOC, memoryUrns: [memUrn] }, { query: LOC, allMemories: true }];
const writes = () => [
  ['amalit_update_node', { urn: nodeUrn(), content: 'CHANGED-23' }],
  ['amalit_create_node', { urn: emitNodeUrnV2(memUrn, 'added:one'), name: 'one', content: 'CHANGED-23' }],
] as const;
const written = () => db.node.count({ where: { memoryId: memId, content: 'CHANGED-23' } });
const actionUrn = () => `hrn:eventcode:${agent.urn}:${CODE}`;
const nodeUrn = () => emitNodeUrnV2(memUrn, LOC);
const registerEntry = () => db.node.create({ data: { id: generateId(), memoryId: memId, loc: `register:${CODE}`, name: CODE, content: 'REGISTER-23', data: { registerEntry: { code: CODE, taskLoc: 'tasks:finish' } } } });

describe('hadron-internal#23: the owner, as themselves', () => {
  it('reads and writes as before, by node address, action address, batch and the access map', async () => {
    await registerEntry();
    const me = plain(u.id);
    expect(await mcp(me).callToolText('amalit_get_node', { urn: nodeUrn() })).toContain(BODY);
    expect(await mcp(me).callToolText('amalit_get_node', { urn: actionUrn() })).toContain('REGISTER-23');
    // The same calls the second principal makes below, so that an empty answer there is not a refused argument.
    for (const args of batchArgs()) expect(await mcp(me).callToolText('amalit_get_nodes', args)).toContain(BODY);
    for (const args of findArgs()) expect(await mcp(me).callToolText('amalit_find_nodes', args)).toContain(nodeUrn());
    const access = await getMemoryAccess(db, me);
    expect(access.get(memId)).toBe('READ_WRITE');
    expect(access.get(owned.id)).toBe('READ_WRITE');
    expect(await canReadMemory(db, me, memId)).toBe(true);
    expect(await canWriteToMemory(db, me, memId)).toBe(true);
    for (const [tool, args] of writes()) await mcp(me).callToolText(tool, args);
    expect(await written()).toBe(2);
  });
});

describe('hadron-internal#23: MCP answers as GraphQL does for the second principal', () => {
  it('GraphQL answers null (resolveUrn node and action arms, node(ref:))', async () => {
    await registerEntry();
    expect(await Q.resolveUrn({}, { urn: nodeUrn() }, gql(viewer()))).toBeNull();
    expect(await Q.resolveUrn({}, { urn: actionUrn() }, gql(viewer()))).toBeNull();
    expect(await Q.node({}, { ref: nodeId }, gql(viewer()))).toBeNull();
  });

  it('amalit_get_node by node address answers exactly as for a node that does not exist', async () => {
    const server = mcp(viewer());
    const missing = await server.callToolText('amalit_get_node', { urn: emitNodeUrnV2(memUrn, 'no:such') });
    const got = await server.callToolText('amalit_get_node', { urn: nodeUrn() });
    expect(got).not.toContain(BODY);
    expect(got).toBe(missing);
  });

  it('amalit_get_node by action address answers exactly as for a code that names nothing', async () => {
    await registerEntry();
    const server = mcp(viewer());
    const missing = await server.callToolText('amalit_get_node', { urn: `hrn:eventcode:${agent.urn}:task.no.such` });
    const got = await server.callToolText('amalit_get_node', { urn: actionUrn() });
    expect(got).not.toContain('REGISTER-23');
    expect(got).toBe(missing);
  });

  it('amalit_get_nodes returns no body from it, by reference, by id or by prefix', async () => {
    for (const args of batchArgs()) expect(await mcp(viewer()).callToolText('amalit_get_nodes', args)).not.toContain(BODY);
  });

  it('amalit_find_nodes has no hit from it, searched by name or across memories', async () => {
    for (const args of findArgs()) {
      const got = await mcp(viewer()).callToolText('amalit_find_nodes', args);
      expect(got).not.toContain(nodeUrn());
      expect(got).not.toContain(nodeId);
      expect(got).not.toContain(BODY);
    }
  });

  it('the access map owned arm leaves it out', async () => {
    expect((await getMemoryAccess(db, plain(u.id))).get(owned.id)).toBe('READ_WRITE'); // control: the person's own map holds it
    expect((await getMemoryAccess(db, viewer())).has(owned.id)).toBe(false);
    expect(await getAccessibleMemoryIds(db, viewer())).not.toContain(owned.id);
  });

  it('the access map organization set leaves out the definition of an Agent the person owns', async () => {
    expect((await getMemoryAccess(db, plain(u.id))).get(memId)).toBe('READ_WRITE'); // control: the person's own map holds it
    expect((await getMemoryAccess(db, viewer())).has(memId)).toBe(false);
    expect(await getAccessibleMemoryIds(db, viewer())).not.toContain(memId);
  });

  it('the read gate refuses it', async () => {
    for (const id of [memId, owned.id]) expect(await canReadMemory(db, viewer(), id)).toBe(false);
  });

  it('the write gate refuses it', async () => {
    for (const id of [memId, owned.id]) expect(await canWriteToMemory(db, plain(u.id), id)).toBe(true); // control: the person may write
    for (const id of [memId, owned.id]) expect(await canWriteToMemory(db, viewer(), id)).toBe(false);
  });

  it('the MCP write tools change nothing in it', async () => {
    for (const [tool, args] of writes()) await mcp(viewer()).callToolText(tool, args);
    expect(await written()).toBe(0);
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeId } })).content).toBe(BODY);
  });

  it('a personal and a private memory of the person stay refused', async () => {
    for (const cls of ['personal', 'private']) {
      const mine = await memoryWithNode({ userId: u.id, ownerUserId: u.id, class: cls });
      expect(await canReadMemory(db, plain(u.id), mine.id)).toBe(true);
      expect(await canReadMemory(db, viewer(), mine.id)).toBe(false);
      expect(await canWriteToMemory(db, viewer(), mine.id)).toBe(false);
      expect((await getMemoryAccess(db, viewer())).has(mine.id)).toBe(false);
      expect(await getAccessibleMemoryIds(db, viewer())).not.toContain(mine.id);
    }
  });

  it('the team space and a held working memory of a person-owned App stay refused, their own App or another person\'s', async () => {
    for (const ownerId of [u.id, support.id]) {
      const s = generateId().toLowerCase();
      const app = await db.app.create({ data: { id: generateId(), ownerUserId: ownerId, name: s, urn: `u${s}:app` } });
      await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
      const space = await memoryWithNode({ class: 'app', appId: app.id, ownerUserId: ownerId });
      const working = await memoryWithNode({ class: 'app', appId: app.id, ownerUserId: ownerId });
      await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: s, slug: s, memoryId: working.id, heldByUserId: u.id } });
      const mine = await getMemoryAccess(db, plain(u.id));
      for (const id of [space.id, working.id]) {
        // Positive controls: the owner's own map holds both, so their absence from the viewer's is the view's doing.
        expect(mine.has(id)).toBe(true);
        expect(await getAccessibleMemoryIds(db, plain(u.id))).toContain(id);
        expect(await canReadMemory(db, plain(u.id), id)).toBe(true);
        expect(await canWriteToMemory(db, plain(u.id), id)).toBe(true); // control for the view's write refusal below
        expect((await getMemoryAccess(db, viewer())).has(id)).toBe(false);
        expect(await getAccessibleMemoryIds(db, viewer())).not.toContain(id);
        expect(await canReadMemory(db, viewer(), id)).toBe(false);
        expect(await canWriteToMemory(db, viewer(), id)).toBe(false);
      }
    }
  });

  it('an App of the person\'s own brings none of their memories back, into the access map or into search', async () => {
    const s = generateId().toLowerCase();
    const app = await db.app.create({ data: { id: generateId(), ownerUserId: u.id, name: s, urn: `u${s}:own` } });
    await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'owner' } });
    const space = await memoryWithNode({ class: 'app', appId: app.id, ownerUserId: u.id });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    const search = (a: AuthContext) => mcp(a).callToolText('amalit_find_nodes', { query: LOC, allMemories: true });
    const spaceNode = emitNodeUrnV2(space.urn, LOC);
    expect(await search(plain(u.id))).toContain(spaceNode);
    // The plain search returns the Agent's definition node, so its absence below is the view's doing.
    expect(await search(plain(u.id))).toContain(nodeUrn());
    const got = await search(viewer());
    expect(got).not.toContain(spaceNode);
    expect(got).not.toContain(nodeUrn());
    for (const id of [space.id, memId]) {
      expect((await getMemoryAccess(db, plain(u.id))).has(id)).toBe(true);
      expect((await getMemoryAccess(db, viewer())).has(id)).toBe(false);
      expect(await getAccessibleMemoryIds(db, viewer())).not.toContain(id);
    }
  });

  it('an install memory of another person\'s App the person participates in stays out of the support view too', async () => {
    const s = generateId().toLowerCase();
    const app = await db.app.create({ data: { id: generateId(), ownerUserId: support.id, name: s, urn: `u${s}:theirs` } });
    await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    // An install memory of another person's App: owned by that person, read by the App's participants.
    const theirs = await memoryWithNode({ class: 'system', isInstallMemory: true, appId: app.id, ownerUserId: support.id, installOfAgentId: agent.id });
    expect((await getMemoryAccess(db, plain(u.id))).get(theirs.id)).toBe('READ_ONLY'); // control: the person reaches it as themselves
    expect((await getMemoryAccess(db, viewer())).has(theirs.id)).toBe(false);
    expect(await getAccessibleMemoryIds(db, viewer())).not.toContain(theirs.id);
    expect(await canReadMemory(db, viewer(), theirs.id)).toBe(false);
  });

  it('a memory of the shared organization reads as before', async () => {
    const who = viewer();
    expect((await getMemoryAccess(db, who)).has(shared.id)).toBe(true);
    expect(await canReadMemory(db, who, shared.id)).toBe(true);
    expect(await mcp(who).callToolText('amalit_get_node', { urn: emitNodeUrnV2(shared.urn, LOC) })).toContain(BODY);
  });
});
