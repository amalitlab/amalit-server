/**
 * The per-user chat home is found by who may read it, never by the creator column alone (cor:acl:030:01: a chat's creator is
 * provenance, not a gate; cor:acl:010:02: personal and private are read and written by their owner only). Two lookups keyed on
 * `(userMemoryOfAgentId, createdBy)` without a class: `myChatsScope` (the personal-memory lookup in `resolvers.query.chat.ts`)
 * and the `startChat` per-user memory pick (`resolvers.mutation.chat.ts`).
 *
 * Fixture note: a personal row whose owner differs from its creator (an old, re-owned row) cannot be built through a live door
 * since hadron-server#5258 (`attachMemoryToApp` writes only a link row; `transferMemoryOwnership` refuses a memory with an
 * Agent pointer or an App). The cases below INSERT it directly, by moving a real start's home to another owner. The plaintext
 * claim IS driven through its live doors (`startAgentSession` without a user, then `linkMemoryToUser`).
 *
 * HELD UNCHANGED (QAIR): the plaintext-claimed session row (class app, no owner, `created_by` = the claimer) is still listed
 * by `myChats` and still picked by `startChat`; the cases pin that it did not move.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { RUN_CLIENT_PREFIX } from '../../../../auth/lib/auth/runPrincipal.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let orgId: string, orgUrn: string, appId: string, agentId: string, systemId: string;
let ann: string, bob: string, carol: string;
const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra } as Context);
const locs = (rows: Array<{ loc: string }>) => rows.map((r) => r.loc).sort();

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { name: 'Chat home owner', urn: 'chathomeowner.test' } });
  orgId = org.id; orgUrn = org.urn;
  ann = (await db.user.create({ data: { handle: 'ann-cho' } })).id;
  bob = (await db.user.create({ data: { handle: 'bob-cho' } })).id;
  carol = (await db.user.create({ data: { handle: 'carol-cho' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ann, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: bob, role: 'CONTRIBUTOR' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Home owner agent', visibility: 'ORGANIZATION' }, as(ann));
  agentId = agent.id; systemId = agent.systemMemoryId;
  appId = (await db.app.create({ data: { name: 'Tutor', urn: `${orgUrn}:tutor`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  for (const u of [ann, bob]) await db.appMember.create({ data: { appId, userId: u, role: 'member' } });
  for (const row of [
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts:step', content: 'HOME STAGE', data: {} },
  ]) await db.node.create({ data: { memoryId: systemId, name: row.loc, nodeType: 'system', ...row } });
  await serveEveryAgent(db);
});
afterEach(() => sessionKeyCache.clear());

const start = (ctx: Context) => M.startChat({}, { agentRef: agentId, conversationName: 'flow', appRef: appId }, ctx);
const homeOf = async (chatId: string) => (await db.node.findFirstOrThrow({ where: { loc: chatId, deletedAt: null }, select: { memoryId: true } })).memoryId;
async function chatWithMessage(memoryId: string, loc: string) {
  const root = await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'record', data: { scope: 'shared' } } });
  await db.node.create({ data: { id: generateId(), memoryId, loc: `${loc}:messages:001-u`, name: 'm', nodeType: 'record', content: `hello from ${loc}` } });
  return root;
}
async function inventory(ctx: Context) {
  const list = await Q.myChats(null, { agentRef: agentId }, ctx);
  const page = await Q.myChatsPage(null, { agentRef: agentId }, ctx);
  const count = await Q.myChatsPage(null, { agentRef: agentId, limit: 0 }, ctx);
  return { list: locs(list), page: locs(page.items), total: page.total, countOnly: count.total };
}
const nothing = { list: [], page: [], total: 0, countOnly: 0 };
const one = (loc: string) => ({ list: [loc], page: [loc], total: 1, countOnly: 1 });

/** Ann's real first start: her own personal home in the App. Returns that home's id and the loc of its first chat. */
async function annsHome() {
  const s = await start(as(ann));
  const id = await homeOf(s.chatId);
  const row = await db.memory.findUniqueOrThrow({ where: { id } });
  expect(row).toMatchObject({ class: 'personal', userId: ann, createdBy: ann, appId, userMemoryOfAgentId: agentId });
  return { id, loc: s.chatId as string };
}
/** The old row of the report: the same home, owned by Bob, created by Ann. Inserted directly (see the file header). */
const reown = (id: string, to = bob) => db.memory.update({ where: { id }, data: { userId: to } });

describe('myChats / myChatsPage: the per-user home is listed for its owner, not for a creator it was taken from', () => {
  it('lists the owner\'s own home (control)', async () => {
    const { loc } = await annsHome();
    expect(await inventory(as(ann))).toEqual(one(loc));
    expect(await inventory(as(carol))).toEqual(nothing);
  });

  it.each(['personal', 'private'] as const)('a %s home re-owned to Bob lists for Bob and no longer for Ann', async (klass) => {
    const { id, loc } = await annsHome();
    await reown(id);
    if (klass === 'private') await db.memory.update({ where: { id }, data: { class: 'private' } });
    expect(await inventory(as(ann))).toEqual(nothing);
    expect(await inventory(as(bob))).toEqual(one(loc));
    expect(await inventory(as(carol))).toEqual(nothing);
  });

  it('the no-App knowledge holding still lists for its creator (control), and for nobody else', async () => {
    const holding = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `chathomeowner:k-${generateId().slice(-8).toLowerCase()}`, name: 'k', class: 'knowledge', visibility: 'ORGANIZATION', userMemoryOfAgentId: agentId, createdBy: ann } });
    await chatWithMessage(holding.id, 'chats:holding');
    expect(await inventory(as(ann))).toEqual(one('chats:holding'));
    expect(await inventory(as(bob))).toEqual(nothing);
  });

  it('a run principal carrying the creator\'s id does not list the holding by virtue of it (as the shared read gate)', async () => {
    const holding = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `chathomeowner:k-${generateId().slice(-8).toLowerCase()}`, name: 'k', class: 'knowledge', visibility: 'ORGANIZATION', userMemoryOfAgentId: agentId, createdBy: ann } });
    await chatWithMessage(holding.id, 'chats:holding');
    expect(await inventory(as(ann, { clientId: `${RUN_CLIENT_PREFIX}chat-home-owner` } as Partial<Context>))).toEqual(nothing);
  });

  it('HELD UNCHANGED: a plaintext-claimed session row still lists for its claimer (live doors)', async () => {
    const { app, appKey } = await createDbAppWithKey(db, 'claim-app', orgId);
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    await db.app.update({ where: { id: app.id }, data: { createUserPermission: 'IMPLICIT' } });
    const key = { workerCredential: null, db, appId: app.id, appKeyId: appKey.id, roles: [] } as unknown as Context;
    const session = await M.startAgentSession({}, { agentRef: agentId }, key);
    const scratch = await db.memory.findFirstOrThrow({ where: { appId: app.id, userMemoryOfAgentId: agentId, anonymousExpiresAt: { not: null } } });
    await M.linkMemoryToUser({}, { memoryRef: scratch.id, externalUserId: 'claimer-cho' }, key);
    const claimer = await db.user.findFirstOrThrow({ where: { externalAppId: app.id, externalId: 'claimer-cho' } });
    const row = await db.memory.findUniqueOrThrow({ where: { id: scratch.id } });
    expect(row).toMatchObject({ class: 'app', userId: null, ownerUserId: null, createdBy: claimer.id });
    expect(session).toBeTruthy();
    await chatWithMessage(scratch.id, 'chats:claimed');
    expect(await inventory(as(claimer.id))).toEqual(one('chats:claimed'));
    expect(await inventory(as(ann))).toEqual(nothing);
  });
});

describe('startChat: the per-user pick is the owner\'s home', () => {
  it('a second start reuses the owner\'s home (control)', async () => {
    const { id } = await annsHome();
    expect(await homeOf((await start(as(ann))).chatId)).toBe(id);
  });

  it('a home re-owned to Bob is not Ann\'s: her start writes nothing there and makes her own home', async () => {
    const { id } = await annsHome();
    await reown(id);
    const before = await db.node.count({ where: { memoryId: id } });
    const s = await start(as(ann));
    const chatHome = await homeOf(s.chatId);
    expect(chatHome).not.toBe(id);
    expect(await db.memory.findUniqueOrThrow({ where: { id: chatHome } })).toMatchObject({ class: 'personal', userId: ann, appId, userMemoryOfAgentId: agentId });
    expect(await db.node.count({ where: { memoryId: id } })).toBe(before);
  });

  it('Bob\'s start picks the home he owns, though Ann created it', async () => {
    const { id } = await annsHome();
    await reown(id);
    expect(await homeOf((await start(as(bob))).chatId)).toBe(id);
  });

  it('a group row stamped with the Agent and created by the caller is never the pick', async () => {
    const group = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `chathomeowner:g-${generateId().slice(-8).toLowerCase()}`, name: 'g', class: 'group', visibility: 'GROUP', userMemoryOfAgentId: agentId, appId, createdBy: ann } });
    const s = await start(as(ann));
    expect(await homeOf(s.chatId)).not.toBe(group.id);
    expect(await db.node.count({ where: { memoryId: group.id } })).toBe(0);
  });

  it('HELD UNCHANGED: the caller\'s own session row (class app, no owner, created by the caller) is still found', async () => {
    const claimed = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `chathomeowner:c-${generateId().slice(-8).toLowerCase()}`, name: 'c', class: 'app', visibility: null, userMemoryOfAgentId: agentId, appId, createdBy: ann } });
    expect(await homeOf((await start(as(ann))).chatId)).toBe(claimed.id);
  });
});

describe('the guards inside each arm are pinned (each has a mutant that removes it)', () => {
  const holding = (extra: Record<string, unknown>) => db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `chathomeowner:x-${generateId().slice(-8).toLowerCase()}`, name: 'x', userMemoryOfAgentId: agentId, createdBy: ann, ...extra } as never });

  it('a knowledge holding that belongs to an App is not the no-App holding: its creator does not list it by creator', async () => {
    const row = await holding({ class: 'knowledge', visibility: 'ORGANIZATION', appId });
    await chatWithMessage(row.id, 'chats:app-knowledge');
    expect(await inventory(as(ann))).toEqual(nothing);
  });

  it('a session-shaped row owned by another user (a user-owned App\'s) is not listed for its creator', async () => {
    const userApp = await db.app.create({ data: { id: generateId(), ownerUserId: bob, name: 'bobs', urn: `chathomeowner-bob:${generateId().slice(-8).toLowerCase()}` } });
    await db.appAgent.create({ data: { appId: userApp.id, agentId } });
    const row = await db.memory.create({ data: { id: generateId(), ownerUserId: bob, urn: `chathomeowner:o-${generateId().slice(-8).toLowerCase()}`, name: 'o', class: 'app', appId: userApp.id, userMemoryOfAgentId: agentId, createdBy: ann } });
    await chatWithMessage(row.id, 'chats:owned-by-bob');
    expect(await inventory(as(ann))).toEqual(nothing);
  });

  it('startChat never picks another user\'s session row (created by Bob): Ann writes nothing there', async () => {
    const theirs = await holding({ class: 'app', visibility: null, appId, createdBy: bob });
    const before = await db.node.count({ where: { memoryId: theirs.id } });
    const s = await start(as(ann));
    expect(await homeOf(s.chatId)).not.toBe(theirs.id);
    expect(await db.node.count({ where: { memoryId: theirs.id } })).toBe(before);
  });
});
