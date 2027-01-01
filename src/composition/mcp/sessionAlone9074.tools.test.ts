/**
 * amalit-server#9074 (a row for every remaining tool of the table)
 *
 * Companion of sessionAlone9074.test.ts. Original header follows.
 *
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




/** Everything a tool could change in the memory, as one string: a refused call leaves it exactly as it was. */
async function snapshot(memoryId: string): Promise<string> {
  const nodes = await db.node.findMany({ where: { memoryId }, orderBy: { id: 'asc' }, select: { id: true, loc: true, name: true, content: true, deletedAt: true, objectType: true, updatedAt: true } });
  const edges = await db.edge.findMany({ where: { memoryId }, orderBy: { id: 'asc' } });
  return JSON.stringify({ nodes, edges, memories: await db.memory.count() });
}

describe.each(['personal', 'private'] as const)('#9074 every remaining tool of the table: a session of App B, no App selected (and App A selected), own %s memory of App A', (memoryClass) => {
  for (const [label, selected] of [['no App selected', undefined], ['App A selected', 'A']] as const) {
    describe(label, () => {
      async function setup() {
        const m = await ownMemory(appA, memoryClass);
        const other = await db.node.create({ data: { id: generateId(), memoryId: m.mem.id, loc: 'other', name: 'other', content: 'other body' } });
        return { m, other, otherUrn: `hrn:node:${m.mem.urn}:other` };
      }
      const writes: Array<[string, (c: Awaited<ReturnType<typeof setup>>) => Record<string, unknown>]> = [
        ['amalit_sync_graph', ({ m }) => ({ memoryUrn: m.memUrn })],
        ['amalit_create_edge', ({ m, otherUrn }) => ({ sourceUrn: m.urn, targetUrn: otherUrn, name: 'links' })],
        ['amalit_create_parent_node', ({ m }) => ({ urn: `${m.mem.urn}:made:child`, name: 'Made' })],
        ['amalit_move_node', ({ m }) => ({ urn: m.urn, targetUrn: `hrn:node:${m.mem.urn}:moved` })],
        ['amalit_replace_text', ({ m }) => ({ oldText: 'body', newText: 'rewritten', nodeUrns: [m.urn], fields: ['content'] })],
        ['amalit_update_node_data', ({ m }) => ({ nodeUrn: m.urn, data: { label: 'x' } })],
        ['amalit_update_nodes', ({ m }) => ({ urns: [m.urn], objectType: 'thing', seq: 1, reason: 'test' })],
        ['amalit_restore_node', ({ m }) => ({ memoryUrn: m.memUrn, paths: ['sentinel'] })],
      ];
      for (const [tool, args] of writes) {
        it(`${tool}: refused, nothing written`, async () => {
          const c = await setup();
          const before = await snapshot(c.m.mem.id);
          await inB(selected).callToolText(tool, args(c) as never);
          expect(await snapshot(c.m.mem.id)).toBe(before);
        });
        it(`${tool}: control, the same call with no session is not refused for its arguments`, async () => {
          const c = await setup();
          const out = await noSession(selected).callToolText(tool, args(c) as never);
          expect(out).not.toMatch(/invalid|required|expected|unknown|not found|denied|refused/i);
        });
      }
      const reads: Array<[string, (c: Awaited<ReturnType<typeof setup>>) => Record<string, unknown>]> = [
        ['amalit_get_nodes', ({ m }) => ({ urns: [m.urn] })],
        ['amalit_get_next_node', ({ m }) => ({ parent: m.urn })],
        ['amalit_match_paths', ({ m }) => ({ memoryUrn: m.memUrn, paths: ['sentinel'] })],
        ['amalit_validate', ({ m }) => ({ memoryUrn: m.memUrn })],
        ['amalit_check_node_schema', ({ m }) => ({ nodeUrn: m.urn })],
        ['amalit_list_recovery_nodes', ({ m }) => ({ memoryUrn: m.memUrn })],
        ['amalit_get_run', ({ m }) => ({ ref: m.memUrn })],
        ['amalit_run_action', ({ m }) => ({ urn: m.urn })],
        ['amalit_run_task', ({ m }) => ({ memoryUrn: m.memUrn })],
      ];
      for (const [tool, args] of reads) {
        it(`${tool}: reaches nothing of the memory`, async () => {
          const c = await setup();
          const out = await inB(selected).callToolText(tool, args(c) as never);
          expect(out).not.toContain(c.m.tag);
          expect(out).not.toContain(c.m.node.id);
          expect(out).not.toContain('other body');
        });
        it(`${tool}: control, the same call with no session is not refused for its arguments`, async () => {
          const c = await setup();
          const out = await noSession(selected).callToolText(tool, args(c) as never);
          expect(out).not.toMatch(/invalid|required|expected|unknown|denied|refused/i);
        });
      }
    });
  }
});
