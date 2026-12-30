/**
 * #5380 (hrn:node:hadronmemory.com:specs:cor:cht:010:02): with no scope, startChat's per-user lookup (the memories
 * stamped with the Agent and created by the caller) picked whichever row came first, a private-class memory included.
 * A private memory is never a chat home (scope private admits personal and knowledge), so the start succeeded and every
 * sendChatMessage was refused CHAT_MEMORY_OUT_OF_SCOPE. Pins, red first on main 884292f3 where marked:
 *   - (a) a private memory only: the start never lands there and the send works (red);
 *   - (b) a private and a personal memory: the personal one, every time (red);
 *   - (c) a personal memory only: unchanged;
 *   - (d) the private memory is untouched: no chat root is written there (red, inside (a) and (b));
 *   - controls: another person's memory and a deleted one are not picked; a stamped knowledge home (the no-App manager
 *     route's) is found again, not provisioned a second time; a personal memory wins over it. #5394 retired that route:
 *     the knowledge-home controls now pin that no such home is provisioned, and that one left from before is never reused.
 */
import { generateId } from '../../../../../shared/lib/id.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { findOrCreateAppMemberHolding } from '../../../lib/appMemberHolding.js';
import { canonicalChatAgent } from '../../../lib/auth/canonicalChatAgent.js';

// Passes every call through; only counts them, so a test can tell WHICH place refused a start (the resolver's own check or the
// provisioning step).
vi.mock('../../../lib/appMemberHolding.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/appMemberHolding.js')>();
  return { ...real, findOrCreateAppMemberHolding: vi.fn(real.findOrCreateAppMemberHolding) };
});

const M = resolvers.Mutation as any;
let orgId: string, orgUrn: string, appId: string, agentId: string, systemId: string;
let ann: string, bob: string, adminId: string;
const as = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);

beforeEach(async () => {
  vi.mocked(findOrCreateAppMemberHolding).mockClear();
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Lookup', urn: 'chat5380.test' } });
  orgId = org.id; orgUrn = org.urn;
  const admin = (await db.user.create({ data: { handle: 'admin5380' } })).id;
  adminId = admin;
  ann = (await db.user.create({ data: { handle: 'ann5380' } })).id;
  bob = (await db.user.create({ data: { handle: 'bob5380' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  for (const u of [ann, bob]) await db.orgMember.create({ data: { organizationId: orgId, userId: u, role: 'CONTRIBUTOR' } });
  const agent = await M.createAgent({}, { orgRef: orgId, name: 'Lookup agent', visibility: 'ORGANIZATION' }, { db, userId: admin, roles: ['ADMIN'] });
  agentId = agent.id; systemId = agent.systemMemoryId;
  appId = (await db.app.create({ data: { name: 'Tutor', urn: `${orgUrn}:tutor`, organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  for (const u of [ann, bob]) await db.appMember.create({ data: { appId, userId: u, role: 'member' } });
  await seedFlow(systemId);
  await serveEveryAgent(db);
});

const seedFlow = async (memoryId: string) => {
  for (const row of [
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts:step', content: 'LOOKUP STAGE', data: {} },
  ]) await db.node.create({ data: { memoryId, name: row.loc, nodeType: 'system', ...row } });
};

const start = (userId: string) => M.startChat({}, { agentRef: agentId, appRef: appId, conversationName: 'flow' }, as(userId));
const homeOf = async (chatId: string) => (await chatNodeByLocOrThrow(db, chatId)).memoryId as string;
const startAndSend = async (userId: string) => {
  const started = await start(userId);
  await M.sendChatMessage({}, { chatId: started.chatId, userMessage: 'hello' }, as(userId));
  return homeOf(started.chatId);
};
const appMemory = async (memoryClass: 'personal' | 'private', userId = ann) =>
  (await M.createMemoryInApp({}, { appRef: appId, agentRef: agentId, memoryClass }, as(userId))).id as string;
const nodesIn = (memoryId: string) => db.node.count({ where: { memoryId } });
// internal#5: the member's canonical holding in the App (the home a start reuses). Unmarked rows from createMemoryInApp
// are legacy: a start refuses to adopt one (APP_MEMBER_HOLDING_MIGRATION_REQUIRED) until the offline split has run.
const holdingRow = async (userId = ann, extra: Record<string, unknown> = {}) => (await db.memory.create({ data: {
  class: 'personal', name: 'holding', urn: `chat5380:holding-${generateId()}`, organizationId: orgId, appId, userId, createdBy: userId,
  userMemoryOfAgentId: agentId, appMemberHolding: true, ...extra,
} as never })).id;

describe('#5380 startChat never picks a private-class memory as the per-user home', () => {
  it('(a)+(d) a private memory only: the start refuses the unsplit legacy row, provisions nothing, and the private memory is untouched', async () => {
    const priv = await appMemory('private');
    const before = await nodesIn(priv);
    const memories = await db.memory.count();
    await expect(start(ann)).rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' } });
    expect(await db.memory.count()).toBe(memories);
    expect(await nodesIn(priv)).toBe(before);
  });

  it('(b)+(d) a private memory and a canonical holding: the holding, every time', async () => {
    const priv = await appMemory('private');
    const personal = await holdingRow();
    const before = await nodesIn(priv);
    for (let i = 0; i < 3; i++) expect(await startAndSend(ann)).toBe(personal);
    expect(await nodesIn(priv)).toBe(before);
  });

  it('(b) the same with the private memory made last', async () => {
    const personal = await holdingRow();
    await appMemory('private');
    for (let i = 0; i < 3; i++) expect(await startAndSend(ann)).toBe(personal);
  });

  it('(c) a canonical holding only: unchanged', async () => {
    const personal = await holdingRow();
    expect(await startAndSend(ann)).toBe(personal);
  });

  it('the legacy-home refusal comes after the usability gate: an App that does not install the Agent answers as an unknown Agent (LOCAL mutant)', async () => {
    const legacy = await appMemory('personal');
    await db.appAgent.delete({ where: { appId_agentId: { appId, agentId } } });
    const memories = await db.memory.count();
    await expect(start(ann)).rejects.toMatchObject({ name: 'AgentNotFoundError' });
    expect(await db.memory.count()).toBe(memories);
    expect(await nodesIn(legacy)).toBe(0);
  });

  it('a legacy personal memory only: refused until the split, nothing provisioned, the row untouched', async () => {
    const legacy = await appMemory('personal');
    const before = await nodesIn(legacy);
    const memories = await db.memory.count();
    await expect(start(ann)).rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' } });
    expect(await db.memory.count()).toBe(memories);
    expect(await nodesIn(legacy)).toBe(before);
  });
});

describe('#5380 controls', () => {
  it('another person\'s personal memory is not picked', async () => {
    const bobs = await appMemory('personal', bob);
    const home = await startAndSend(ann);
    expect(home).not.toBe(bobs);
    expect((await db.memory.findUniqueOrThrow({ where: { id: home } })).userId).toBe(ann);
  });

  it('a deleted personal memory is not picked', async () => {
    const gone = await appMemory('personal');
    await db.memory.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    expect(await startAndSend(ann)).not.toBe(gone);
  });

  it('a stamped knowledge home (the no-App manager route) is found again, not provisioned a second time', async () => {
    // #5394: before, an Agent no App installs had its manager's first start provision a knowledge home stamped with the
    // Agent, found again on the second start. That route is retired: with no App named the start is
    // CHAT_APP_NOT_IDENTIFIED, and under an App that does not install the Agent it is refused like an unknown Agent; a
    // second try provisions nothing either.
    const solo = await M.createAgent({}, { orgRef: orgId, name: 'Solo agent', visibility: 'ORGANIZATION' }, { db, userId: adminId, roles: ['ADMIN'] });
    await seedFlow(solo.systemMemoryId);
    await serveEveryAgent(db);
    const adminCtx = { db, userId: adminId, roles: ['ADMIN'] } as Context;
    const memories = await db.memory.count();
    await expect(M.startChat({}, { agentRef: solo.id, conversationName: 'flow' }, adminCtx)).rejects.toMatchObject({ code: 'CHAT_APP_NOT_IDENTIFIED' });
    for (let i = 0; i < 2; i++) {
      await expect(M.startChat({}, { agentRef: solo.id, appRef: appId, conversationName: 'flow' }, adminCtx))
        .rejects.toMatchObject({ name: 'AgentNotFoundError' });
    }
    expect(await db.memory.count()).toBe(memories);
    expect(await db.memory.count({ where: { userMemoryOfAgentId: solo.id } })).toBe(0);
  });
  it('a personal memory wins over a stamped knowledge home, whichever is older', async () => {
    // #5394: before, the stamped knowledge home was reused until a personal memory existed, which then won. Now a home
    // with no App (the retired route's) is never reused: the start under the App provisions the App's personal home even
    // with the older knowledge home present, and an existing personal memory still wins.
    const solo = await M.createAgent({}, { orgRef: orgId, name: 'Solo agent', visibility: 'ORGANIZATION' }, { db, userId: adminId, roles: ['ADMIN'] });
    await seedFlow(solo.systemMemoryId);
    await serveEveryAgent(db);
    const adminCtx = { db, userId: adminId, roles: ['ADMIN'] } as Context;
    const startSolo = () => M.startChat({}, { agentRef: solo.id, appRef: appId, conversationName: 'flow' }, adminCtx);
    // The older knowledge home, made the way the retired route left it (no App, no owner column, ORGANIZATION).
    await db.appAgent.create({ data: { appId, agentId: solo.id } });
    await db.appMember.create({ data: { appId, userId: adminId, role: 'member' } });
    const knowledge = await homeOf((await startSolo()).chatId);
    await db.memory.update({ where: { id: knowledge }, data: { appMemberHolding: false, class: 'knowledge', userId: null, appId: null, visibility: 'ORGANIZATION' } });
    const fresh = await homeOf((await startSolo()).chatId);
    expect(fresh).not.toBe(knowledge);
    expect(await db.memory.findUniqueOrThrow({ where: { id: fresh }, select: { class: true, appId: true, userId: true } }))
      .toEqual({ class: 'personal', appId, userId: adminId });
    expect(await homeOf((await startSolo()).chatId)).toBe(fresh);
  });
});

describe('#5380 the order within one class is deterministic (LOCAL P3-1 on #5382, Babaya; added with #5027)', () => {
  const personalRow = (urn: string, createdAt: Date, holding: boolean) => db.memory.create({ data: {
    class: 'personal', name: urn, urn: `ann5380:${urn}`, appId, userId: ann, ownerUserId: ann, createdBy: ann,
    userMemoryOfAgentId: agentId, appUserMemory: true, appMemberHolding: holding, createdAt,
  } });
  it('stamped personal memories: the canonical holding wins even when it is the newer row, inserted first', async () => {
    // Inserted newest-first, so heap order or an oldest-first pick would return the legacy row.
    const canonical = await personalRow('newer', new Date('2026-06-01T00:00:00Z'), true);
    const legacy = await personalRow('older', new Date('2026-01-01T00:00:00Z'), false);
    expect(canonical.id).not.toBe(legacy.id);
    for (let i = 0; i < 2; i++) expect(await homeOf((await start(ann)).chatId)).toBe(canonical.id);
  });
  it('two unsplit stamped personal memories are refused, whichever is older: nothing picks between them', async () => {
    await personalRow('newer', new Date('2026-06-01T00:00:00Z'), false);
    await personalRow('older', new Date('2026-01-01T00:00:00Z'), false);
    for (let i = 0; i < 2; i++) await expect(start(ann)).rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' } });
  });
});

describe('where the legacy-home refusal is made, and which holding a start finds (internal#5 follow-ups)', () => {
  it('a legacy home is refused by startChat itself, before the provisioning step runs (the resolver-side check is not redundant)', async () => {
    await appMemory('personal');
    await expect(start(ann)).rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' } });
    expect(vi.mocked(findOrCreateAppMemberHolding)).not.toHaveBeenCalled();
  });

  it('control: a start with no legacy home does reach the provisioning step, once', async () => {
    const started = await start(ann);
    expect(await homeOf(started.chatId)).toBeTruthy();
    expect(vi.mocked(findOrCreateAppMemberHolding)).toHaveBeenCalledTimes(1);
  });

  it('two members of one App each land in their own holding: the lookup is by the caller, not by the App alone', async () => {
    const annHolding = await holdingRow(ann);
    const bobHolding = await holdingRow(bob);
    expect(await startAndSend(bob)).toBe(bobHolding);
    expect(await startAndSend(ann)).toBe(annHolding);
    expect(vi.mocked(findOrCreateAppMemberHolding)).not.toHaveBeenCalled();
  });

  it('a member with no holding of their own gets a new one, never another member\'s', async () => {
    const annHolding = await holdingRow(ann);
    const home = await startAndSend(bob);
    expect(home).not.toBe(annHolding);
    const row = await db.memory.findUniqueOrThrow({ where: { id: home }, select: { userId: true, appId: true, appMemberHolding: true } });
    expect(row).toEqual({ userId: bob, appId, appMemberHolding: true });
  });
});

describe('canonicalChatAgent when the chat has no recorded Agent (internal#5 follow-ups)', () => {
  const startedChat = async () => {
    const started = await start(ann);
    await M.sendChatMessage({}, { chatId: started.chatId, userMessage: 'hello' }, as(ann));
    const node = await chatNodeByLocOrThrow(db, started.chatId);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: node.memoryId as string }, select: { appId: true, appMemberHolding: true } });
    expect(memory.appMemberHolding).toBe(true);
    return { rootId: node.id as string, memory, data: node.data as Record<string, unknown> };
  };

  it('the chat records its Agent at the start, and a licensed one is answered', async () => {
    const { rootId, memory, data } = await startedChat();
    expect((await db.chatRootCounter.findUniqueOrThrow({ where: { chatRootNodeId: rootId } })).agentId).toBe(agentId);
    expect((await canonicalChatAgent(db, memory, data, rootId))!.id).toBe(agentId);
  });

  it('counter row removed, Agent still licensed: the pointer is accepted only because the licence holds', async () => {
    const { rootId, memory, data } = await startedChat();
    await db.chatRootCounter.delete({ where: { chatRootNodeId: rootId } });
    expect((await canonicalChatAgent(db, memory, data, rootId))!.id).toBe(agentId);
  });

  it('counter row removed AND the install gone: refused (the unrecorded pointer cannot be trusted), where a recorded Agent would answer null', async () => {
    const { rootId, memory, data } = await startedChat();
    await db.appAgent.delete({ where: { appId_agentId: { appId, agentId } } });
    expect(await canonicalChatAgent(db, memory, data, rootId)).toBeNull();
    await db.chatRootCounter.delete({ where: { chatRootNodeId: rootId } });
    await expect(canonicalChatAgent(db, memory, data, rootId)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});
