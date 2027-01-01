/**
 * amalit-server#9074 (unlock, the named-session case, the disabled rows)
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
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { sessionKeyCache } from '../../modules/core/lib/sessionKeyCache.js';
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



const PASS = 'open sesame 9074';
const TRANSPORT = { sessionId: 'mcp-transport-9074' };

describe('#9074 amalit_unlock_memory and amalit_set_active_memory: a session of App B, the person\'s encrypted private memory of App A', () => {
  async function encryptedPrivate(app: { id: string }) {
    const m = await ownMemory(app, 'private');
    await encryptWithSecret({}, { memoryRef: m.mem.id, passphrase: PASS }, { workerCredential: null, db, userId: owner.id, roles: ['READER'] } as unknown as Context);
    sessionKeyCache.clear();
    return m;
  }
  for (const [label, selected] of [['no App selected', undefined], ['App A selected', 'A']] as const) {
    it(`R8 ${label}: refused exactly as Memory not found., by URN and by id; a key is held for no one`, async () => {
      const m = await encryptedPrivate(appA);
      const asB = createTestableMcpServer(user({ sessionId: sessionOfB, ...(selected ? { appId: appA.id } : {}) }), TRANSPORT);
      expect(await asB.callToolText('amalit_unlock_memory', { memoryUrn: m.memUrn, passphrase: PASS } as never)).toBe('Memory not found.');
      expect(await asB.callToolText('amalit_unlock_memory', { memoryUrn: m.mem.id, passphrase: PASS } as never)).toBe('Memory not found.');
      expect(sessionKeyCache.getByMemoryId(m.mem.id)).toBeNull();
      // Control: the same person with no session unlocks it through the same connection shape.
      const free = createTestableMcpServer(user(selected ? { appId: appA.id } : {}), TRANSPORT);
      expect(await free.callToolText('amalit_unlock_memory', { memoryUrn: m.memUrn, passphrase: PASS } as never)).not.toBe('Memory not found.');
    });
    it(`R19 ${label}: amalit_set_active_memory is refused as not found`, async () => {
      const m = await ownMemory(appA, 'personal');
      const out = await inB(selected).callToolText('amalit_set_active_memory', { memoryUrn: m.memUrn } as never);
      expect(out).not.toMatch(/Active memory set/i);
      expect(out).toMatch(/not found|cannot|no access/i);
    });
  }
  it("the session's own App memory unlocks as it does with no session (the session only refuses)", async () => {
    const m = await encryptedPrivate(appB);
    const out = await createTestableMcpServer(user({ sessionId: sessionOfB }), TRANSPORT).callToolText('amalit_unlock_memory', { memoryUrn: m.memUrn, passphrase: PASS } as never);
    expect(out).not.toBe('Memory not found.');
  });
});

describe('#9074 a session NAMED in the tool\'s own session argument decides for that call (held per call)', () => {
  const rewrite = (srv: ReturnType<typeof noSession>, urn: string, session: string | undefined, content: string) =>
    srv.callToolText('amalit_update_node', { urn, content, ...(session ? { session } : {}) } as never);
  const contentOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).content;

  it('a write naming a session of App B is refused App A\'s own memory on an ordinary connection', async () => {
    const m = await ownMemory(appA, 'personal');
    await rewrite(noSession(), m.urn, sessionOfB, 'named-B');
    expect(await contentOf(m.node.id)).toBe(`body of ${m.tag}`);
    await rewrite(noSession('A'), m.urn, sessionOfB, 'named-B-with-A-selected');
    expect(await contentOf(m.node.id)).toBe(`body of ${m.tag}`);
  });
  it('a write naming a session of no App reads as today (reaches the memory)', async () => {
    const m = await ownMemory(appA, 'personal');
    await rewrite(noSession(), m.urn, sessionOfNoApp, 'named-none');
    expect(await contentOf(m.node.id)).toBe('named-none');
  });
  it('a connection that carries sessions of App A and of App B: a write naming B is refused App A\'s memory, one naming A is not', async () => {
    const sessionOfA = (await db.session.create({ data: { id: generateId(), userId: owner.id, appId: appA.id, type: 'DEVELOPER' } as never })).id;
    const m = await ownMemory(appA, 'personal');
    const connection = noSession();
    await rewrite(connection, m.urn, sessionOfB, 'via-B');
    expect(await contentOf(m.node.id)).toBe(`body of ${m.tag}`);
    await rewrite(connection, m.urn, sessionOfA, 'via-A');
    expect(await contentOf(m.node.id)).toBe('via-A');
  });
  it('calls running at the same time on one connection each keep their own session (nothing leaks between them)', async () => {
    const m = await ownMemory(appA, 'personal');
    const second = await db.node.create({ data: { id: generateId(), memoryId: m.mem.id, loc: 'second', name: 'second', content: 'second-original' } });
    const connection = noSession();
    for (let round = 0; round < 8; round += 1) {
      await Promise.all([
        rewrite(connection, m.urn, sessionOfB, `b-${round}`),
        rewrite(connection, `hrn:node:${m.mem.urn}:second`, sessionOfNoApp, `none-${round}`),
      ]);
      expect(await contentOf(m.node.id)).toBe(`body of ${m.tag}`);
      expect(await contentOf(second.id)).toBe(`none-${round}`);
    }
  });
});

describe('#9074 chats, channels, registers and the team tools: not served, so no call reaches a memory', () => {
  it('none of them is registered for a person (the MCP team cut, #3082); a later change that serves one must add its row here', () => {
    const names = createTestableMcpServer(user({ sessionId: sessionOfB })).toolNames();
    for (const gone of [
      'amalit_list_channels', 'amalit_create_channel', 'amalit_channel_post', 'amalit_channel_read',
      'amalit_team_chat_post', 'amalit_team_chat_read', 'amalit_team_chat_search',
      'amalit_register_list', 'amalit_register_add', 'amalit_register_remove',
    ]) expect(names, gone).not.toContain(gone);
  });
});

describe('#9074 signing (served when PASSKEY_SIGNING_ENABLED is true): a session of App B, no App selected, the person\'s own memory of App A', () => {
  beforeEach(() => { vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  it('amalit_request_signature is refused and leaves no row; get answers not found; withdraw leaves the request open; control: with no session it is created', async () => {
    const m = await ownMemory(appA, 'personal');
    const before = await db.signingRequest.count();
    const refused = await inB().callToolText('amalit_request_signature', { nodeRef: m.urn } as never);
    expect(refused).not.toMatch(/Signing request \S+/);
    expect(await db.signingRequest.count()).toBe(before);
    const made = await noSession().callToolText('amalit_request_signature', { nodeRef: m.urn } as never);
    const id = /Signing request (\S+)/.exec(made)?.[1];
    expect(id, made).toBeTruthy();
    expect(await inB().callToolText('amalit_get_signing_request', { id: id! } as never)).toContain('signing_request_not_found');
    await inB().callToolText('amalit_withdraw_signing_request', { id: id! } as never);
    expect((await db.signingRequest.findUniqueOrThrow({ where: { id: id! } })).endedAt).toBeNull();
  });
});
