/**
 * amalit-server#9074 (the class B rows, the guard and the left-App case)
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


describe.each(['personal'] as const)('#9074 class B: a session of App B with no App selected, own %s memory of App A', (memoryClass) => {
  for (const [label, selected] of [['no App selected', undefined], ['App A selected', 'A']] as const) {
    describe(label, () => {
      it('R9/W10 comments: amalit_create_comment is refused, no thread is written', async () => {
        const m = await ownMemory(appA, memoryClass);
        const before = await db.commentMeta.count();
        await inB(selected).callToolText('amalit_create_comment', { targetRef: m.urn, body: 'hello' } as never);
        expect(await db.commentMeta.count()).toBe(before);
      });
      it('R10/W11 objects: amalit_find_objects and amalit_create_object are refused', async () => {
        const m = await ownMemory(appA, memoryClass);
        // Seeded as the person with no session, so the control proves the object is findable at all.
        await noSession().callToolText('amalit_create_object', { memoryUrn: m.memUrn, type: 'thing', data: { label: 'zebra-9074' } } as never);
        expect(await noSession().callToolText('amalit_find_objects', { memoryUrn: m.memUrn, type: 'thing' } as never)).toContain('"id"');
        expect(await inB(selected).callToolText('amalit_find_objects', { memoryUrn: m.memUrn, type: 'thing' } as never)).not.toContain('"id"');
        const nodes = await db.node.count({ where: { memoryId: m.mem.id } });
        await inB(selected).callToolText('amalit_create_object', { memoryUrn: m.memUrn, type: 'thing', data: { label: 'quagga-9074' } } as never);
        expect(await db.node.count({ where: { memoryId: m.mem.id } })).toBe(nodes);
      });
      it('R11 scopes: amalit_list_scopes names no memory of App A', async () => {
        const m = await ownMemory(appA, memoryClass);
        expect(await inB(selected).callToolText('amalit_list_scopes', {} as never)).not.toContain(m.mem.urn);
      });
    });
  }
  it('controls: with no session the same comment and object calls reach the memory', async () => {
    const m = await ownMemory(appA, memoryClass);
    const before = await db.commentMeta.count();
    await noSession().callToolText('amalit_create_comment', { targetRef: m.urn, body: 'hello' } as never);
    expect(await db.commentMeta.count()).toBe(before + 1);
  });
});

describe('#9074 class B: questions in a question log of the person\'s own memory of App A, from a session of App B', () => {
  const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
  const ownerCtx = (): Context => ({ workerCredential: null, db, userId: owner.id, roles: ['READER'] } as unknown as Context);
  const base = { title: 'Ship the codec?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } };
  for (const [label, selected] of [['no App selected', undefined], ['App A selected', 'A']] as const) {
    it(`R15 ${label}: amalit_ask_question is refused, amalit_list_questions leaves it out`, async () => {
      const m = await ownMemory(appA, 'personal');
      const log = await M.createQuestionLog(null, { memoryRef: m.mem.id, loc: 'questions', defaultDeciders: [owner.id] }, ownerCtx());
      const asked = await M.askQuestion(null, { logRef: log.row.id, input: base }, ownerCtx());
      const nodes = await db.node.count({ where: { memoryId: m.mem.id } });
      // Control: with no session the person reads and writes their own log.
      expect(await noSession(selected).callToolText('amalit_list_questions', { logRef: log.row.id } as never)).toContain('Ship the codec?');
      expect(await inB(selected).callToolText('amalit_list_questions', { logRef: log.row.id } as never)).not.toContain('Ship the codec?');
      await inB(selected).callToolText('amalit_ask_question', { logRef: log.row.id, ...base, title: 'From B?' } as never);
      expect(await db.node.count({ where: { memoryId: m.mem.id } })).toBe(nodes);
      expect(asked.row.id).toBeTruthy();
    });
  }
});

describe('#9074: GraphQL carries no sessionAppId, and nothing but MCP code sets it', () => {
  it('a GraphQL context built from a request with a session header has no sessionAppId', async () => {
    const { projectAuthContext } = await import('../../modules/auth/lib/auth/principalProjection.js');
    expect(projectAuthContext(user({ sessionId: sessionOfB })).sessionAppId).toBeUndefined();
  });
  it('only the MCP tool-call code assigns the field (no GraphQL or HTTP middleware sets it)', async () => {
    const { execFileSync } = await import('node:child_process');
    const hits = execFileSync('grep', ['-rnE', '\\.sessionAppId\\s*=[^=]|sessionAppId:\\s*[^ ?]|attachSessionApp\\(', 'src', '--include=*.ts', '--exclude=*.test.ts'], { encoding: 'utf8' })
      .split('\n').filter(Boolean).filter((l) => !l.includes('sessionAppRefusal.ts') && !l.includes('//'));
    const files = [...new Set(hits.map((l) => l.split(':')[0]))].sort();
    expect(files).toEqual([
      'src/composition/mcp/server.ts',
      'src/composition/mcp/sessionApp.ts',
      'src/modules/auth/lib/auth/principalProjection.ts',
      'src/shared/lib/callSessionApp.ts',
    ]);
  });
});

describe('#9074: a person who has left App B gains nothing from an old session of it', () => {
  it("the old session's App only refuses: App A's own memory stays refused, and nothing new is reached", async () => {
    await db.appMember.deleteMany({ where: { appId: appB.id, userId: owner.id } });
    const mA = await ownMemory(appA, 'personal');
    expect(await inB().callToolText('amalit_get_node', { urn: mA.urn })).not.toContain(mA.tag);
    const mB = await ownMemory(appB, 'personal', { subscribed: false });
    const same = async (srv: ReturnType<typeof inB>) => (await srv.callToolText('amalit_get_node', { urn: mB.urn })).includes(mB.tag);
    expect(await same(inB())).toBe(await same(noSession()));
  });
});
