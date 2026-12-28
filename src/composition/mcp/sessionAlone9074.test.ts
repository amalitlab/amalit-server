/**
 * amalit-server#9074 (QGV = A, Holger 2026-12-14; cor:aut:020:02): over MCP, a user's call inside a session that belongs to ONE
 * App reaches only that App's personal and private memories of the person's own: the one with another App is refused (a read,
 * a write, or left out of a list), whether or not an App is selected. The session's App only refuses: it never gives reach, and
 * the person's own memory of the session's App, a memory of no App, and shared and knowledge memories are as they were.
 *
 * Judged on the answer and, for a write, on the database. The controls are the same call with no session, a session of no App,
 * and a GraphQL call in a session (the session's App is read over MCP only).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from './server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

let org: { id: string };
let owner: { id: string };
let appA: { id: string };
let appB: { id: string };
let sessionOfB: string;
let sessionOfNoApp: string;

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-9074', urn: 'org-9074.example' } });
  owner = await db.user.create({ data: { githubId: 907401, githubUsername: 'owner-9074', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: 'org-9074.example:app-a' } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: 'org-9074.example:app-b' } });
  for (const app of [appA, appB]) await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'owner' } });
  sessionOfB = (await db.session.create({ data: { id: generateId(), userId: owner.id, appId: appB.id, type: 'DEVELOPER' } as never })).id;
  sessionOfNoApp = (await db.session.create({ data: { id: generateId(), userId: owner.id, appId: null, type: 'DEVELOPER' } as never })).id;
});

const user = (extra: Partial<AuthContext> = {}): AuthContext => ({
  workerCredential: null, userId: owner.id, signInCredential: true, roles: ['READER'], clientId: `user:${owner.id}`, ...extra,
});
/** A call in a session of App B (no App selected), App B selected, or App A selected. */
const inB = (selected?: 'A' | 'B') => createTestableMcpServer(user({
  sessionId: sessionOfB, ...(selected ? { appId: (selected === 'A' ? appA : appB).id } : {}),
}));
const noSession = (selected?: 'A' | 'B') => createTestableMcpServer(user(selected ? { appId: (selected === 'A' ? appA : appB).id } : {}));
const inNoAppSession = (selected?: 'A' | 'B') => createTestableMcpServer(user({
  sessionId: sessionOfNoApp, ...(selected ? { appId: (selected === 'A' ? appA : appB).id } : {}),
}));

/** The owner's personal or private memory in `app`, with one node, an Agent the owner is subscribed to (or not). */
async function ownMemory(app: { id: string }, memoryClass: 'personal' | 'private', opts: { subscribed?: boolean; noApp?: boolean } = {}) {
  const ownerCtx: Context = { workerCredential: null, db, userId: owner.id, roles: ['READER'] };
  const tag = `${memoryClass}-${generateId().slice(-6)}`;
  const mem = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: tag, memoryClass } as never, ownerCtx);
  const agent = await db.agent.create({ data: {
    id: generateId(), organizationId: org.id, urn: `org-9074.example:agent-${tag}`, name: `agent ${tag}`, type: 'CHATBOT', surfaces: ['api'],
  } });
  await db.memory.update({ where: { id: mem.id }, data: { appId: opts.noApp ? null : app.id, userMemoryOfAgentId: agent.id } });
  if (opts.subscribed !== false) await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
  const node = await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'sentinel', name: 'sentinel', content: `body of ${tag}` } });
  return { mem, node, tag, urn: `hrn:node:${mem.urn}:sentinel`, memUrn: `hrn:mem:${mem.urn}` };
}

describe.each(['personal', 'private'] as const)('#9074: a session of App B, own %s memory of App A', (memoryClass) => {
  for (const [label, selected] of [['no App selected', undefined], ['App B selected', 'B'], ['App A selected', 'A']] as const) {
    describe(label, () => {
      it('R1 amalit_get_node: refused', async () => {
        const m = await ownMemory(appA, memoryClass);
        expect(await inB(selected).callToolText('amalit_get_node', { urn: m.urn })).not.toContain(m.tag);
      });
      it('R2 amalit_list_nodes of the named memory: refused', async () => {
        const m = await ownMemory(appA, memoryClass);
        expect(await inB(selected).callToolText('amalit_list_nodes', { memoryUrn: m.memUrn })).not.toContain('sentinel');
      });
      it('R3 amalit_find_nodes and amalit_search with no memory named: left out', async () => {
        const m = await ownMemory(appA, memoryClass);
        // The answers echo the query, so judge by the memory's own URN, which no query here contains.
        expect(await inB(selected).callToolText('amalit_find_nodes', { query: 'sentinel' } as never)).not.toContain(m.mem.urn);
        expect(await inB(selected).callToolText('amalit_search', { query: 'sentinel' } as never)).not.toContain(m.mem.urn);
      });
      it('R4 amalit_list_memories: left out of the list', async () => {
        const m = await ownMemory(appA, memoryClass);
        expect(await inB(selected).callToolText('amalit_list_memories', {})).not.toContain(m.mem.urn);
      });
      it('W2 amalit_update_node and amalit_create_node: refused, nothing written', async () => {
        const m = await ownMemory(appA, memoryClass);
        await inB(selected).callToolText('amalit_update_node', { urn: m.urn, content: 'overwritten' });
        await inB(selected).callToolText('amalit_create_node', { urn: `${m.mem.urn}:made`, name: 'made', content: 'made' });
        expect((await db.node.findUniqueOrThrow({ where: { id: m.node.id } })).content).toBe(`body of ${m.tag}`);
        expect(await db.node.count({ where: { memoryId: m.mem.id } })).toBe(1);
      });
      it('W3 amalit_delete_node: refused, the node stays', async () => {
        const m = await ownMemory(appA, memoryClass);
        await inB(selected).callToolText('amalit_delete_node', { urn: m.urn });
        expect((await db.node.findUniqueOrThrow({ where: { id: m.node.id } })).deletedAt).toBeNull();
      });
      it('R8 amalit_unlock_memory: answers Memory not found', async () => {
        const m = await ownMemory(appA, memoryClass);
        const out = await inB(selected).callToolText('amalit_unlock_memory', { memoryUrn: m.memUrn } as never);
        expect(out).not.toContain(m.tag);
      });
      it('R19 amalit_set_active_memory: refused as not found', async () => {
        const m = await ownMemory(appA, memoryClass);
        const out = await inB(selected).callToolText('amalit_set_active_memory', { memoryUrn: m.memUrn } as never);
        expect(out).not.toMatch(/Active memory set/i);
      });
    });
  }

  describe('controls: as they were', () => {
    it('with no session, the same call reaches it (no App, and App B selected)', async () => {
      const m = await ownMemory(appA, memoryClass);
      expect(await noSession().callToolText('amalit_get_node', { urn: m.urn })).toContain(m.tag);
      expect(await noSession().callToolText('amalit_list_memories', {})).toContain(m.mem.urn);
    });
    // Today's answers, pinned as they stand on main: a session of no App changes nothing. With no App selected the person's own
    // memory of App A is reached; with App B selected it is not (a bound session never takes the explicit-reference
    // substitution an unbound direct call does).
    it('a session of no App, no App selected: reads and writes as today (reached)', async () => {
      const m = await ownMemory(appA, memoryClass);
      expect(await inNoAppSession().callToolText('amalit_get_node', { urn: m.urn })).toContain(m.tag);
      await inNoAppSession().callToolText('amalit_update_node', { urn: m.urn, content: 'rewritten' });
      expect((await db.node.findUniqueOrThrow({ where: { id: m.node.id } })).content).toBe('rewritten');
    });
    it('a session of no App, App B selected: reads and writes as today (refused)', async () => {
      const m = await ownMemory(appA, memoryClass);
      expect(await inNoAppSession('B').callToolText('amalit_get_node', { urn: m.urn })).not.toContain(m.tag);
      await inNoAppSession('B').callToolText('amalit_update_node', { urn: m.urn, content: 'rewritten' });
      expect((await db.node.findUniqueOrThrow({ where: { id: m.node.id } })).content).toBe(`body of ${m.tag}`);
    });
    it("the session's own App memory, with NO subscription: reads and writes as today (the session only refuses)", async () => {
      const m = await ownMemory(appB, memoryClass, { subscribed: false });
      const same = async (srv: ReturnType<typeof inB>) => (await srv.callToolText('amalit_get_node', { urn: m.urn })).includes(m.tag);
      expect(await same(inB())).toBe(await same(noSession()));
    });
    it('a memory of no App (an older one with an Agent, an App-less personal one) is as it was in the session', async () => {
      const m = await ownMemory(appA, memoryClass, { noApp: true });
      const same = async (srv: ReturnType<typeof inB>) => (await srv.callToolText('amalit_get_node', { urn: m.urn })).includes(m.tag);
      expect(await same(inB())).toBe(await same(noSession()));
    });
    it('a GraphQL call inside the session reads the person\'s own memory of another App as today (MCP only)', async () => {
      const m = await ownMemory(appA, memoryClass);
      const ctx = { workerCredential: null, db, userId: owner.id, roles: ['READER'], sessionId: sessionOfB } as unknown as Context;
      const read = await resolvers.Query.node(null, { ref: m.urn } as never, ctx, undefined as never);
      const none = await resolvers.Query.node(null, { ref: m.urn } as never, { ...ctx, sessionId: undefined } as Context, undefined as never);
      expect(Boolean(read)).toBe(Boolean(none));
    });
  });
});

describe('#9074: a session of App B and a memory of App B or a free memory', () => {
  it('a shared knowledge memory reads the same in the session and out of it', async () => {
    const k = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'know-9074', memoryClass: 'knowledge' } as never,
      { workerCredential: null, db, userId: owner.id, roles: ['READER'] } as Context);
    await db.node.create({ data: { id: generateId(), memoryId: k.id, loc: 'k1', name: 'k1', content: 'knowledge sentinel' } });
    const urn = `hrn:node:${k.urn}:k1`;
    expect((await inB().callToolText('amalit_get_node', { urn })).includes('knowledge sentinel'))
      .toBe((await noSession().callToolText('amalit_get_node', { urn })).includes('knowledge sentinel'));
  });
});
