/**
 * amalit-server#9074 (pins the seats asked for: record read, session over selection, connection-started session, guards, the registry)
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from './server.js';
import { sessionAppIdOf } from './sessionApp.js';
import { rememberConnectionBinding } from './transportRegistry.js';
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




const NO_ACTOR = { workerId: null, agentId: null };

describe('#9074 pins: the shared record read, reached through a class B read tool', () => {
  it('amalit_list_comments on a comment in the person\'s own App A memory is refused in a session of App B (no App selected, and App A selected)', async () => {
    const m = await ownMemory(appA, 'personal');
    await noSession().callToolText('amalit_create_comment', { targetRef: m.urn, body: 'hello-9074' } as never);
    expect(await noSession().callToolText('amalit_list_comments', { targetRef: m.urn } as never)).toContain('hello-9074');
    for (const selected of [undefined, 'A'] as const) {
      expect(await inB(selected).callToolText('amalit_list_comments', { targetRef: m.urn } as never)).not.toContain('hello-9074');
    }
  });
});

describe('#9074 pins: the session decides over a selected App (condition 3)', () => {
  it("the person's own App B memory, with App A selected, is reached in a session of App B (judged as B), and stays refused in a session of no App (judged as A, as today)", async () => {
    const m = await ownMemory(appB, 'personal');
    expect(await inB('A').callToolText('amalit_get_node', { urn: m.urn })).toContain(m.tag);
    expect(await inNoAppSession('A').callToolText('amalit_get_node', { urn: m.urn })).not.toContain(m.tag);
  });
});

describe('#9074 pins: a session the connection started and still holds (condition 4)', () => {
  it('one live session on the connection counts as inside it; two do not (the call stays as it was, named out of scope)', async () => {
    const sessionOfA = (await db.session.create({ data: { id: generateId(), userId: owner.id, appId: appA.id, type: 'DEVELOPER' } as never })).id;
    const m = await ownMemory(appA, 'personal');
    const one = 'conn-one-9074';
    rememberConnectionBinding(one, sessionOfB, NO_ACTOR);
    expect(await createTestableMcpServer(user(), { sessionId: one }).callToolText('amalit_get_node', { urn: m.urn })).not.toContain(m.tag);
    const two = 'conn-two-9074';
    rememberConnectionBinding(two, sessionOfB, NO_ACTOR);
    rememberConnectionBinding(two, sessionOfA, NO_ACTOR);
    expect(await createTestableMcpServer(user(), { sessionId: two }).callToolText('amalit_get_node', { urn: m.urn })).toContain(m.tag);
  });
});

describe('#9074 pins: sessionAppIdOf\'s guards', () => {
  it('a session of another person, an App key, an impersonation confine nothing; the person\'s own session of App B confines to B', async () => {
    const stranger = await db.user.create({ data: { githubId: 907402, githubUsername: 'stranger-9074', roles: ['READER'] } });
    const theirs = (await db.session.create({ data: { id: generateId(), userId: stranger.id, appId: appB.id, type: 'DEVELOPER' } as never })).id;
    expect(await sessionAppIdOf(db, user(), { named: sessionOfB })).toBe(appB.id);
    expect(await sessionAppIdOf(db, user(), { named: theirs })).toBeUndefined();
    expect(await sessionAppIdOf(db, user({ appKeyId: 'key-9074' }), { named: sessionOfB })).toBeUndefined();
    expect(await sessionAppIdOf(db, user({ impersonation: { userId: stranger.id } as never }), { named: sessionOfB })).toBeUndefined();
    expect(await sessionAppIdOf(db, user(), {})).toBeUndefined();
  });
});

/**
 * Registry-driven (the acceptance asks a row per tool): every tool the registry serves a person is named here, so a tool added
 * later fails this test until someone gives it a row or a reason. NAMED tools have a case in the sessionAlone9074 files. JUSTIFIED
 * tools have none, for the reason given: "pinned by X" names the case that exercises the same gate; "by reading" is the author's
 * reading of the handler, to be challenged.
 */
const NAMED = [
  'get_node', 'get_nodes', 'get_next_node', 'list_nodes', 'find_nodes', 'search', 'match_paths', 'list_memories',
  'create_node', 'update_node', 'create_parent_node', 'delete_node', 'move_node', 'sync_graph', 'update_nodes', 'replace_text',
  'update_node_data', 'create_edge', 'restore_node', 'list_recovery_nodes', 'validate', 'check_node_schema', 'run_action', 'run_task',
  'get_run', 'unlock_memory', 'set_active_memory', 'create_comment', 'find_objects', 'create_object', 'list_scopes', 'ask_question',
  'list_questions',
].map((n) => `amalit_${n}`);
const JUSTIFIED: Record<string, string> = {};
const group = (names: string[], why: string) => { for (const n of names) JUSTIFIED[`amalit_${n}`] = why; };
group(['get_comment', 'edit_comment', 'delete_comment', 'reply_to_comment', 'resolve_comment_thread', 'reopen_comment_thread', 'list_comments'],
  'judged by the comment target\'s memory through the shared record gate; pinned by the list_comments and create_comment cases');
group(['get_object', 'update_object', 'delete_object'], 'the object\'s memory through the shared gate; pinned by the find_objects and create_object case');
group(['create_scope', 'update_scope', 'delete_scope', 'scope_explain'], 'scopes name memories judged by the shared list gate; pinned by the list_scopes case');
group(['get_question', 'answer_question', 'amend_question', 'withdraw_question', 'retract_question_answer', 'list_question_logs'],
  'a question log lives in a memory read as the caller first; pinned by the ask_question and list_questions case; by reading');
group(['delete_edge', 'update_edge', 'get_recovery_node', 'list_recovery_edges', 'set_asset_public_link', 'record_content_validation', 'retire_spec',
  'create_task', 'update_task', 'create_review', 'update_review'],
  'a node or edge of a memory through the shared record and write gates; pinned by the shared-gate mutants (record read, write gate) and the create_edge, restore_node and create_node cases; by reading');
group(['get_instructions', 'agent_tasks', 'agent_task_lint', 'agent_processes', 'agent_boot_prompt', 'agent_set_base', 'agent_set_index_refs'],
  'an Agent\'s definition memories (system and app class), never a person\'s own personal or private memory, so the refusal never applies; by reading');
group(['agent_ticker_subscription_add', 'agent_ticker_subscription_list', 'agent_ticker_subscription_remove', 'preview_automation', 're_adopt_automation',
  'get_automation_team_snapshot_grant', 'list_automation_team_snapshot_grants', 'set_automation_team_snapshot_grant', 'revoke_automation_team_snapshot_grant'],
  'App- or Agent-scoped records, no personal or private memory; by reading');
group(['list_secrets', 'get_secret'], 'an App\'s secret metadata, judged by the App (Victor: class C)');
group(['create_memory', 'create_app_memory', 'lock_memory'], 'as today by the ruling on the issue (Xan and Victor): reaches no existing memory, or only drops a key');
group(['web_poll_list', 'web_poll_cancel', 'whoami', 'server_info', 'list_apps', 'set_active_app', 'set_active_org', 'set_active_scope', 'start_session', 'end_session'],
  'no memory reached: the person\'s own watches, selections and sessions');

describe('#9074 the registry: every tool served to a person has a row or a reason', () => {
  it('no served tool is missing from NAMED and JUSTIFIED, and neither list names a tool that is not served', () => {
    const served = createTestableMcpServer(user({ sessionId: sessionOfB })).toolNames();
    const known = new Set([...NAMED, ...Object.keys(JUSTIFIED)]);
    expect(served.filter((n) => !known.has(n)), 'served tools with no row or reason').toEqual([]);
    expect([...known].filter((n) => !served.includes(n)), 'listed tools that are not served').toEqual([]);
  });
});

describe('#9074 pins: a fault reading the session App stays inside the tool error boundary', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('a failing session read answers the generic internal error, never the fault\'s own text (a tool with and without a named session)', async () => {
    const secret = 'connection-refused-secret-9074';
    vi.spyOn(db.session, 'findUnique').mockRejectedValue(new Error(secret));
    for (const call of [
      () => inB().callToolText('amalit_whoami', {} as never),
      () => inB().callToolText('amalit_list_comments', { targetRef: 'hrn:node:org-9074.example:none:x' } as never),
    ]) {
      const text = await call();
      expect(text).not.toContain(secret);
      expect(text).toContain('INTERNAL_SERVER_ERROR');
    }
  });
});
