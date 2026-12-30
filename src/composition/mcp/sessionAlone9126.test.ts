/**
 * amalit-server#9126 (follow-up to #9074 / #9086): pins for the MCP session-App confinement, by outcome.
 *
 * Companion of the sessionAlone9074 files. Each case names the mutant it kills: remove the line it pins and the case goes red.
 * Items follow the issue: 1 the batch read in a session of another App; 2 the dispatch-boundary attach; 3 the read wrapper's attach;
 * 4 the run guard.
 */
import { CLASS_TABLE, type ClassRow } from '../../modules/auth/lib/rateLimit/classTable.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { z } from 'zod';
import { createMcpServerInstance, createTestableMcpServer } from './server.js';
import { sessionAppIdOf } from './sessionApp.js';
import { filterReadableMemoryIds } from '../../modules/core/mcp/access-control.js';
import { bindCallSessionApp, withCallSessionApp } from '../../shared/lib/callSessionApp.js';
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






describe('#9126 item 1: the batch read in a session of App B never admits the person\'s own App A memory, whichever App is selected', () => {
  it('a batch over the own memory of A and the own memory of B admits only B\'s (A selected, B selected, none selected); with no session and App A selected it reaches A as today (the control)', async () => {
    const a = await ownMemory(appA, 'personal');
    const b = await ownMemory(appB, 'personal');
    const batch = async (selected: 'A' | 'B' | undefined, inSession: boolean) => {
      const auth = user(selected ? { appId: (selected === 'A' ? appA : appB).id } : {});
      return withCallSessionApp(async () => {
        bindCallSessionApp(inSession ? appB.id : undefined);
        return filterReadableMemoryIds(db, auth, [a.mem.id, b.mem.id]);
      });
    };
    for (const selected of [undefined, 'A', 'B'] as const) {
      const got = await batch(selected, true);
      expect(got.has(a.mem.id), `App A's own memory, selected=${selected}`).toBe(false);
      expect(got.has(b.mem.id), `App B's own memory, selected=${selected}`).toBe(true);
    }
    const control = await batch('A', false);
    expect(control.has(a.mem.id), 'control: no session, App A selected, reaches A as today').toBe(true);
  });
});

describe('#9126 item 2: the default attach at the dispatch boundary binds the request\'s session for a handler no wrapper attached for', () => {
  // A probe registered as `amalit_channel_post` (off for a person today, so the name is free) with asMe: true takes the wrapper's early
  // return, which skips the wrapper's own attach. Only the dispatch boundary has bound the call by then. The handler reads a memory
  // through the shared batch gate: in a session of App B it must not reach the person's own App A memory.
  it('a handler reached through that early return is refused the own App A memory in a session of App B, and reaches it with no session (the control)', async () => {
    const a = await ownMemory(appA, 'personal');
    const probe = async (opts: { sessionId?: string }) => {
      const auth = user(opts.sessionId ? { sessionId: opts.sessionId } : {});
      // #9611: the rate class table is closed, so the probe's name needs a row before the server will register it.
      (CLASS_TABLE as Map<string, ClassRow>).set('Tool.amalit_channel_post', { cls: 'OTHER_READS', state: 'not-charged-yet' });
      const server = createMcpServerInstance(auth, () => undefined, null);
      let admitted: boolean | undefined;
      (server as unknown as { tool: (...x: unknown[]) => void }).tool('amalit_channel_post', 'probe (#9126)',
        { asMe: z.boolean().optional(), session: z.string().optional() },
        async () => {
          admitted = (await filterReadableMemoryIds(db, auth, [a.mem.id])).has(a.mem.id);
          return { content: [{ type: 'text' as const, text: 'ok' }] };
        });
      const tool = (server as unknown as { _registeredTools: Record<string, { handler: (x: unknown, e: unknown) => Promise<unknown> }> })._registeredTools.amalit_channel_post;
      await tool.handler({ asMe: true }, {});
      return admitted;
    };
    expect(await probe({})).toBe(true);
    expect(await probe({ sessionId: sessionOfB })).toBe(false);
  });
});

describe('#9126 item 4: the run guard in sessionAppIdOf', () => {
  it('a run principal (client id run:...) is confined by no session, even when it names one of the person\'s own sessions of App B', async () => {
    expect(await sessionAppIdOf(db, user(), { named: sessionOfB })).toBe(appB.id);
    expect(await sessionAppIdOf(db, user({ clientId: `run:${generateId()}` }), { named: sessionOfB })).toBeUndefined();
  });
});

describe('#9126 item 3: the read wrapper\'s attach for a session the read names in its own argument', () => {
  // Choice (issue #9126): out, unreachable today. The wrapper attaches for a session named by a neutral tool that DECLARES its own
  // `session`; no served read of a memory does (on the sessionful path the request layer decides, and the tool never sees one). The
  // attach stays as a defence. This pin fails the day a memory read declares `session`, so that read gets a named-session case.
  it('no served read that reaches a memory declares its own `session` argument', () => {
    const server = createTestableMcpServer(user({ sessionId: sessionOfB }));
    const memoryReads = ['amalit_get_node', 'amalit_get_nodes', 'amalit_get_next_node', 'amalit_find_nodes', 'amalit_list_nodes', 'amalit_search',
      'amalit_match_paths', 'amalit_list_memories', 'amalit_get_object', 'amalit_find_objects', 'amalit_list_comments', 'amalit_get_comment',
      'amalit_list_recovery_nodes', 'amalit_list_recovery_edges', 'amalit_get_recovery_node', 'amalit_get_run'];
    const declaring = memoryReads.filter((n) => { try { server.toolParamSchema(n, 'session'); return true; } catch { return false; } });
    expect(declaring, 'memory reads that declare their own session: give each a named-session case').toEqual([]);
  });
});
