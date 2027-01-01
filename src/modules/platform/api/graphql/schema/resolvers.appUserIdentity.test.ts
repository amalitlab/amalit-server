import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey } from '../../../../core/lib/nodeCrypto.js';
import { selectMemberApp } from '../../../lib/selectMemberApp.js';
import { readFileSync } from 'node:fs';
import * as gate from '../../../../core/mcp/access-control.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';

// A principal here is only the fields the case sets; the gate's context type asks for the rest (workerCredential and the like).
type Principal = Record<string, unknown>;
const asAuth = (p: Principal) => ({ workerCredential: null, roles: [], ...p }) as unknown as AuthContext;
const canReadMemory = (db: Parameters<typeof gate.canReadMemory>[0], p: Principal, ...r: [string, ...unknown[]]) =>
  gate.canReadMemory(db, asAuth(p), ...(r as Parameters<typeof gate.canReadMemory> extends [unknown, unknown, ...infer R] ? R : never));
const canWriteToMemory = (db: Parameters<typeof gate.canWriteToMemory>[0], p: Principal, ...r: [string, ...unknown[]]) =>
  gate.canWriteToMemory(db, asAuth(p), ...(r as Parameters<typeof gate.canWriteToMemory> extends [unknown, unknown, ...infer R] ? R : never));
const filterReadableMemoryIds = (db: Parameters<typeof gate.filterReadableMemoryIds>[0], p: Principal, ...r: [Iterable<string>, ...unknown[]]) =>
  gate.filterReadableMemoryIds(db, asAuth(p), ...(r as Parameters<typeof gate.filterReadableMemoryIds> extends [unknown, unknown, ...infer R] ? R : never));
import { findOrCreateAppMemberHolding } from '../../../lib/appMemberHolding.js';
import { detachAppOwnerMemories } from '../../../controller/operations/detachAppOwnerMemories.js';
import { sessionScopedMemoryIds } from '../../../lib/auth/sessionScopedMemoryIds.js';
import { getAccessibleMemoryIds } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveAssetTargetMemoryId } from './resolvers.helpers.agentAsset.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';

// Synthetic fixtures only. Run through the provisioning surface.
let orgId: string;
let appId: string;
let otherAppId: string;
let agentId: string;
let secondAgentId: string;
let userId: string;
const ctx = (): Context => ({ db, appId, organizationId: orgId, roles: [], workerCredential: null });
const start = (id = agentId) => resolvers.Mutation.startAgentSession(
  {}, { agentRef: id, externalUserId: 'member' }, ctx(),
);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Synthetic', urn: 'synthetic-app-user' } });
  orgId = org.id;
  const a = await db.agent.create({ data: { organizationId: orgId, name: 'One', urn: `${org.urn}:one`, type: 'CHATBOT' } });
  const b = await db.agent.create({ data: { organizationId: orgId, name: 'Two', urn: `${org.urn}:two`, type: 'CHATBOT' } });
  agentId = a.id;
  secondAgentId = b.id;
  const app = await db.app.create({ data: {
    organizationId: orgId, name: 'First', urn: `${org.urn}:first`, identifyUserMethod: 'USER_ID',
    appAgents: { create: [{ agentId }, { agentId: secondAgentId }] },
  } });
  appId = app.id;
  const other = await db.app.create({ data: {
    organizationId: orgId, name: 'Second', urn: `${org.urn}:second`, identifyUserMethod: 'USER_ID',
    appAgents: { create: { agentId } },
  } });
  otherAppId = other.id;
  const user = await db.user.create({ data: {
    handle: `member-${generateId()}`, externalAppId: appId, externalId: 'member', identityProvider: 'APP',
  } });
  userId = user.id;
});

async function holding(overrides: Record<string, unknown> = {}) {
  return db.memory.create({ data: {
    organizationId: orgId, appId, userId, userMemoryOfAgentId: agentId,
    class: 'personal', visibility: null, appMemberHolding: true, urn: `synthetic-app-user:${generateId()}`,
    name: 'Holding', createdBy: userId, ...overrides,
  } as never });
}

describe('App-member identity', () => {
  it('uses one identity for the same user across two installed Agents', async () => {
    const first = await start();
    const second = await start(secondAgentId);
    expect(second.memoryId).toBe(first.memoryId);
  });

  it('never selects another App holding for the same owning user and Agent', async () => {
    const foreign = await holding({ appId: otherAppId });
    const session = await start();
    expect(session.memoryId).not.toBe(foreign.id);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: session.memoryId! } });
    expect(memory.appId).toBe(appId);
    expect(memory.userId).toBe(userId);
  });

  it('uses owning user rather than creator when reusing a holding', async () => {
    const ownerHolding = await holding({ createdBy: appId });
    expect((await start()).memoryId).toBe(ownerHolding.id);
  });

  it('does not select another owner holding merely because this user created it', async () => {
    const other = await db.user.create({ data: { handle: `other-${generateId()}` } });
    const otherHolding = await holding({ userId: other.id });
    expect((await start()).memoryId).not.toBe(otherHolding.id);
  });
});


describe('first use', () => {
  it('concurrent installed Agents produce one canonical row', async () => {
    const sessions = await Promise.all([start(), start(secondAgentId), start(), start(secondAgentId)]);
    expect(new Set(sessions.map(s => s.memoryId)).size).toBe(1);
    expect(await db.memory.count({ where: { appId, userId, appMemberHolding: true, deletedAt: null } })).toBe(1);
  });
  it('refuses unverified legacy holdings before provisioning a canonical row', async () => {
    await holding({ appMemberHolding: false });
    await expect(start()).rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' } });
    expect(await db.memory.count({ where: { appId, userId, appMemberHolding: true } })).toBe(0);
  });
});

async function chatFixture() {
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'CONTRIBUTOR' } });
  for (const a of [appId, otherAppId]) await db.appMember.create({ data: { appId: a, userId, role: 'member' } });
  for (const a of [agentId, secondAgentId]) {
    await db.agentSubscription.create({ data: { userId, agentId: a, activatedAt: new Date() } });
    const mem = await db.memory.create({ data: { organizationId: orgId, class: 'system', name: 'Script', urn: `synthetic-app-user:${generateId()}` } });
    await db.agent.update({ where: { id: a }, data: { systemMemoryId: mem.id } });
    for (const [loc, data, content] of [
      ['conversations', null, null],
      ['conversations:first', { stageOrder: ['start'] }, null],
      ['conversations:first:start', { promptRef: 'prompt' }, null],
      ['prompt', null, `Script for ${a}`],
    ] as const) await db.node.create({ data: { memoryId: mem.id, loc, name: loc, nodeType: 'system', data: data as never, content } });
  }
  await serveEveryAgent(db);
}
const userCtx = (selected?: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null, ...(selected ? { appId: selected } : {}) });
async function chat(agent = agentId, selected?: string) {
  return resolvers.Mutation.startChat({}, { agentRef: agent }, userCtx(selected));
}

describe('chat App selection', () => {
  beforeEach(chatFixture);
  it('needs the App named: a call that names none is refused, whatever Apps the caller is in (#5394)', async () => {
    await expect(chat()).rejects.toMatchObject({ name: 'ChatScopeError' });
  });
  it('keeps selected Apps separate and shares one App holding across Agents', async () => {
    const a = await chat(agentId, appId);
    const b = await chat(agentId, otherAppId);
    const c = await chat(secondAgentId, appId);
    const [an, bn, cn] = await Promise.all([a, b, c].map(x => chatNodeByLocOrThrow(db, x.chatId)));
    expect(an.memoryId).not.toBe(bn.memoryId);
    expect(cn.memoryId).toBe(an.memoryId);
    expect(cn.data).toMatchObject({ appId, agentId: secondAgentId });
    expect(bn.data).toMatchObject({ appId: otherAppId, agentId });
  });
  it('does not fall back from an ineligible explicit selection', async () => {
    await db.appAgent.delete({ where: { appId_agentId: { appId: otherAppId, agentId } } });
    // #4046: an App that does not install the Agent answers as an unknown Agent; no other App is tried.
    await expect(chat(agentId, otherAppId)).rejects.toMatchObject({ code: 'AGENT_NOT_FOUND' });
  });
});


describe('canonical scope consumers', () => {
  beforeEach(chatFixture);
  it('uses the calling Agent license and refuses another App session memory', async () => {
    const first = await start();
    const second = await start(secondAgentId);
    await db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { revokedAt: new Date() } });
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).toContain(first.memoryId);
    await db.session.update({ where: { id: second.id }, data: { appId: otherAppId } });
    expect(await sessionScopedMemoryIds(db, otherAppId, second.id, {})).not.toContain(first.memoryId);
  });
  it('keeps a legacy App-scoped holding licensed by the Agent its pointer names, not the session\'s Agent (blind1 F3)', async () => {
    const second = await start(secondAgentId);
    const legacy = await db.memory.create({ data: {
      class: 'knowledge', name: 'legacy y', urn: `legacy-y:${generateId()}`, organizationId: orgId, appId, createdBy: userId,
      userMemoryOfAgentId: agentId, visibility: 'ORGANIZATION',
    } });
    await db.session.update({ where: { id: second.id }, data: { memoryId: legacy.id } });
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).toContain(legacy.id);
    await db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { revokedAt: new Date() } });
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).not.toContain(legacy.id);
  });
  it('refuses the holding after the calling Agent is uninstalled', async () => {
    const first = await start();
    const second = await start(secondAgentId);
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).toContain(first.memoryId);
    await db.appAgent.delete({ where: { appId_agentId: { appId, agentId: secondAgentId } } });
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).not.toContain(first.memoryId);
    expect(await sessionScopedMemoryIds(db, appId, first.id, {})).toContain(first.memoryId);
  });
  it('licenses MCP canonical owner reads, writes and discovery by current App Agents', async () => {
    const first = await start();
    const second = await start(secondAgentId);
    await db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { revokedAt: new Date() } });
    const auth = { userId, appId };
    // #934: a user session is attribution, never a scope restriction.
    const check = async (allowed: boolean) => {
      for (const sessionId of [undefined, first.id, second.id]) {
        const principal = { ...auth, ...(sessionId ? { sessionId } : {}) };
        expect(await canReadMemory(db, principal, first.memoryId!)).toBe(allowed);
        expect(await canWriteToMemory(db, principal, first.memoryId!)).toBe(allowed);
        expect((await filterReadableMemoryIds(db, principal, [first.memoryId!])).has(first.memoryId!)).toBe(allowed);
      }
    };
    await check(true);
    // Worker sessions have no holding; binding one must remain scope-inert.
    await db.session.update({ where: { id: first.id }, data: { memoryId: null } });
    await check(true);
    await db.appAgent.delete({ where: { appId_agentId: { appId, agentId: secondAgentId } } });
    await check(false);
  });
  it('isolates MCP holdings by call App while retaining explicit selectable references', async () => {
    const a = await holding();
    const b = await holding({ appId: otherAppId });
    const session = await db.session.create({ data: {
      id: generateId(), appId: otherAppId, userId, agentId, memoryId: b.id,
    } });
    for (const sessionId of [undefined, session.id]) {
      const principal = { userId, appId: otherAppId, ...(sessionId ? { sessionId } : {}) };
      expect(await canReadMemory(db, principal, b.id)).toBe(true);
      expect(await canWriteToMemory(db, principal, b.id)).toBe(true);
      expect(await canReadMemory(db, principal, a.id)).toBe(false);
      expect(await canWriteToMemory(db, principal, a.id)).toBe(false);
      expect((await filterReadableMemoryIds(db, principal, [a.id, b.id])).has(a.id)).toBe(false);
    }
    const selected = { userId, appId: otherAppId };
    expect(await canReadMemory(db, selected, a.id, { explicitRef: true })).toBe(true);
    expect(await canWriteToMemory(db, selected, a.id, { explicitRef: true })).toBe(true);
  });
  it('preserves App-managed owner access without an AppMember row', async () => {
    const session = await start();
    await db.appMember.deleteMany({ where: { userId } });
    await db.orgMember.deleteMany({ where: { userId } });
    const principal = { userId, appId, sessionId: session.id };
    expect(await canReadMemory(db, principal, session.memoryId!)).toBe(true);
    expect(await canWriteToMemory(db, principal, session.memoryId!)).toBe(true);
    expect((await filterReadableMemoryIds(db, principal, [session.memoryId!])).has(session.memoryId!)).toBe(true);
    await db.agentSubscription.updateMany({ where: { userId }, data: { revokedAt: new Date() } });
    expect(await canReadMemory(db, principal, session.memoryId!)).toBe(false);
    expect(await canWriteToMemory(db, principal, session.memoryId!)).toBe(false);
  });
  it.each(['uninstalled', 'foreign', 'missing'])('a %s chat Agent never reaches the edges: forged pointers refuse, a genuine uninstalled one degrades', async invalid => {
    const created = await chat(agentId, appId);
    const complete = () => resolvers.Mutation.processChatResponse({}, {
      chatId: created.chatId, toolResponse: { message: 'done', next_stage: null },
    }, userCtx(appId));
    // Control: an installed licensed Agent can complete this same chat.
    await expect(complete()).resolves.toBeDefined();
    const root = await chatNodeByLocOrThrow(db, created.chatId);
    if (invalid === 'uninstalled') {
      await db.appAgent.delete({ where: { appId_agentId: { appId, agentId } } });
    } else {
      let candidate: string | null = null;
      if (invalid === 'foreign') {
        const foreign = await db.organization.create({ data: { name: 'Foreign', urn: `foreign-${generateId()}` } });
        candidate = (await db.agent.create({ data: { name: 'Foreign', urn: `${foreign.urn}:agent`, organizationId: foreign.id } })).id;
      }
      await db.node.update({ where: { id: root.id }, data: { data: { ...(root.data as Record<string, never>), agentId: candidate } } });
    }
    const count = await db.node.count({ where: { memoryId: root.memoryId } });
    const edges = vi.spyOn(db.edge, 'findMany');
    // The degrade path must not read the Agent's definition: no node query names its system memory (blind1/blind2 P3).
    const systemId = (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).systemMemoryId!;
    const nodeReads = [vi.spyOn(db.node, 'findFirst'), vi.spyOn(db.node, 'findMany'), vi.spyOn(db.node, 'findUnique')] as unknown as Array<{ mock: { calls: unknown[][] }; mockRestore(): void }>;
    try {
      if (invalid === 'uninstalled') {
        // Eden #205909: the recorded Agent is genuine but lost its install, so the turn degrades as every home does
        // (cor:cht:020:01): no handoff, no error, and no definition or edge read. Forged pointers still refuse, below.
        const done = await complete();
        expect(done.conversationHandoff).toBeNull();
      } else {
        await expect(complete()).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      }
      expect(edges).not.toHaveBeenCalled();
      expect(nodeReads.flatMap(spy => spy.mock.calls).filter(([args]) => JSON.stringify(args).includes(systemId))).toEqual([]);
      // A refused completion writes nothing; the degraded one records its reply as any home's does.
      if (invalid !== 'uninstalled') expect(await db.node.count({ where: { memoryId: root.memoryId } })).toBe(count);
    } finally { edges.mockRestore(); for (const spy of nodeReads) spy.mockRestore(); }
  });
  it('refuses the holding when the calling Agent cross-org license is revoked', async () => {
    const first = await start();
    const second = await start(secondAgentId);
    const foreign = await db.organization.create({ data: { name: 'Foreign', urn: `foreign-${generateId()}` } });
    await db.agent.update({ where: { id: secondAgentId }, data: { organizationId: foreign.id } });
    await db.agentOrgGrant.create({ data: { orgId, agentId: secondAgentId, activatedAt: new Date() } });
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).toContain(first.memoryId);
    await db.agentOrgGrant.updateMany({ where: { agentId: secondAgentId, orgId }, data: { revokedAt: new Date() } });
    expect(await sessionScopedMemoryIds(db, appId, second.id, {})).not.toContain(first.memoryId);
    expect(await sessionScopedMemoryIds(db, appId, first.id, {})).toContain(first.memoryId);
  });
  it('keeps the migration invariant text identical and replayable', async () => {
    const guard = readFileSync('prisma/app-member-holding-invariants.sql', 'utf8');
    const migration = readFileSync('prisma/migrations/20261229030000_app_member_holdings/migration.sql', 'utf8');
    expect(migration.slice(migration.indexOf('\n') + 1)).toBe(guard);
    const mem = await holding();
    await db.$transaction(async tx => {
      for (let pass = 0; pass < 2; pass++) {
        for (const sql of guard.split(';').map(s => s.trim()).filter(Boolean)) await tx.$executeRawUnsafe(sql);
      }
      expect(await tx.memory.findUniqueOrThrow({ where: { id: mem.id } })).toMatchObject({ appMemberHolding: true, appId, userId });
    });
    await expect(holding()).rejects.toMatchObject({ code: 'P2002' });
  });
  it('excludes a lapsed install license from selection and eligible App metadata', async () => {
    const foreign = await db.organization.create({ data: { name: 'Foreign', urn: `foreign-${generateId()}` } });
    await db.agent.update({ where: { id: agentId }, data: { organizationId: foreign.id } });
    await db.agentOrgGrant.create({ data: { orgId, agentId, activatedAt: new Date() } });
    expect(await selectMemberApp(userCtx(appId), agentId)).toMatchObject({ id: appId });
    await expect(selectMemberApp(userCtx(), agentId)).rejects.toMatchObject({ extensions: {
      code: 'APP_SELECTION_REQUIRED', eligibleApps: expect.arrayContaining([expect.objectContaining({ id: appId })]),
    } });
    await db.agentOrgGrant.updateMany({ where: { orgId, agentId }, data: { revokedAt: new Date() } });
    await expect(selectMemberApp(userCtx(appId), agentId)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await selectMemberApp(userCtx(), agentId)).toBeNull();
  });
  it('does not grant a strict-owner holding to its different creator', async () => {
    const creator = await db.user.create({ data: { handle: `creator-${generateId()}` } });
    const mem = await holding({ createdBy: creator.id });
    expect(await getAccessibleMemoryIds({ db, userId: creator.id, roles: ['READER'], workerCredential: null })).not.toContain(mem.id);
    expect(await getAccessibleMemoryIds(userCtx())).toContain(mem.id);
  });
  it('resolves assets by selected App and owner rather than Agent provenance', async () => {
    const a = await start();
    const bChat = await chat(agentId, otherAppId);
    const b = await chatNodeByLocOrThrow(db, bChat.chatId);
    expect(await resolveAssetTargetMemoryId(db, secondAgentId, userId, appId)).toEqual({ memoryId: a.memoryId });
    expect(await resolveAssetTargetMemoryId(db, agentId, userId, otherAppId)).toEqual({ memoryId: b.memoryId });
    await expect(resolveAssetTargetMemoryId(db, agentId, userId)).rejects.toMatchObject({ extensions: { code: 'APP_SELECTION_REQUIRED' } });
  });
  it('lists the selected App and per-chat Agent on a shared canonical holding', async () => {
    await chat(agentId, appId);
    await chat(secondAgentId, appId);
    await chat(agentId, otherAppId);
    const one = await resolvers.Query.myChats({}, { agentRef: agentId }, userCtx(appId));
    const two = await resolvers.Query.myChats({}, { agentRef: secondAgentId }, userCtx(appId));
    expect(one).toHaveLength(1);
    expect(two).toHaveLength(1);
  });
  it('enforces one marked holding per App and owner at the database boundary', async () => {
    await holding();
    await expect(holding({ userMemoryOfAgentId: secondAgentId })).rejects.toMatchObject({ code: 'P2002' });
    // An ordinary owner-created memory is not implicitly the runtime holding.
    await expect(holding({ appMemberHolding: false })).resolves.toBeDefined();
  });
});


it('detaches a canonical holding without removing its strict owner', async () => {
  const session = await start();
  await db.$transaction(tx => detachAppOwnerMemories(tx, [appId]));
  expect(await db.memory.findUniqueOrThrow({ where: { id: session.memoryId! } })).toMatchObject({ userId, appId: null, userMemoryOfAgentId: null, appMemberHolding: false, class: 'personal' });
});


it('serializes first use while a competing transaction is parked on the same pair', async () => {
  let release!: () => void;
  let parked!: () => void;
  const parkedPromise = new Promise<void>(r => { parked = r; });
  const releasePromise = new Promise<void>(r => { release = r; });
  let firstPid = 0;
  let secondPid = 0;
  let secondDone = false;
  const first = db.$transaction(async tx => {
    firstPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
    const memory = new Proxy(tx.memory, { get(target, key) {
      if (key !== 'findFirst') return Reflect.get(target, key);
      return async (args: Parameters<typeof tx.memory.findFirst>[0]) => {
        const result = await tx.memory.findFirst(args);
        if (args?.where?.appMemberHolding === true) { parked(); await releasePromise; }
        return result;
      };
    } });
    const proxied = new Proxy(tx, { get(target, key) { return key === 'memory' ? memory : Reflect.get(target, key); } });
    return findOrCreateAppMemberHolding(proxied, { appId, userId, agentId });
  }, { timeout: 10000 });
  await parkedPromise;
  const second = db.$transaction(async tx => {
    secondPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
    return findOrCreateAppMemberHolding(tx, { appId, userId, agentId: secondAgentId });
  }, { timeout: 10000 }).finally(() => { secondDone = true; });
  void second.catch(() => {});
  try {
    let blocked = false;
    for (let i = 0; i < 200 && !secondDone; i++) {
      if (secondPid) {
        const rows = await db.$queryRaw<Array<{ blockers: number[] }>>`SELECT pg_blocking_pids(${secondPid}::int) AS blockers`;
        if (rows[0].blockers.includes(firstPid)) { blocked = true; break; }
      }
      await new Promise(r => setTimeout(r, 5));
    }
    expect(blocked).toBe(true);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.id).toBe(b.id);
  } finally {
    release();
    await Promise.allSettled([first, second]);
  }
});


it('filters encrypted holding chats by decrypted Agent before pagination',async()=>{
 await chatFixture();
 const memory=await holding();
 const key=generateDataKey();
 await db.memory.update({where:{id:memory.id},data:{isEncrypted:true,class:'private'}});
 sessionKeyCache.set(generateId(),memory.id,key,{memoryClass:'private'});
 for(const [id,stamp] of [[agentId,1],[secondAgentId,2]] as const){
  const encrypted=encryptNodeFieldsWithKey({data:{scope:'private',agentId:id,appId}},key);
  const root=await db.node.create({data:{memoryId:memory.id,loc:`chats:${id}`,name:'encrypted',nodeType:'chat',createdBy:userId,data:encrypted.data as never,updatedAt:new Date(1700000000000+stamp)}});
  // The Agent a chat root recorded decides whose chat it is (#5027); the encrypted data names none in plaintext.
  await db.chatRootCounter.create({data:{chatRootNodeId:root.id,agentId:id}});
 }
 const encryptedMessage=encryptNodeFieldsWithKey({content:'Readable private title'},key);
 await db.node.create({data:{memoryId:memory.id,loc:`chats:${agentId}:messages:one`,name:'message',content:encryptedMessage.content}});
 const listed=await resolvers.Query.myChats({}, {agentRef:agentId,limit:1}, userCtx(appId));
 expect(listed.map(n=>n.loc)).toEqual([`chats:${agentId}`]);
 expect(listed[0].title).toBe('Readable private title');
});

it('keeps the canonical App holding when one of its Agents is revoked',async()=>{
 const first=await start();
 await start(secondAgentId);
 await db.orgMember.create({data:{organizationId:orgId,userId,role:'OWNER'}});
 await resolvers.Mutation.revokeAgentSubscription({}, {agentRef:agentId,userRef:userId}, {...userCtx(appId),roles:['ADMIN']});
 expect(await db.memory.findUnique({where:{id:first.memoryId!}})).not.toBeNull();
 expect((await start(secondAgentId)).memoryId).toBe(first.memoryId);
});

it('keeps a user-owned App owner out of another members canonical holding',async()=>{
 await chatFixture();
 const appOwner=await db.user.create({data:{handle:`app-owner-${generateId()}`}});
 await db.agentSubscription.create({data:{userId:appOwner.id,agentId,activatedAt:new Date()}});
 // A personal App's organization Agent is licensed to an owner who is a current member of its organization (#1148).
 await db.orgMember.create({data:{organizationId:orgId,userId:appOwner.id,role:'CONTRIBUTOR'}});
 await db.agent.update({where:{id:agentId},data:{visibility:'ORGANIZATION'}});
 await db.app.update({where:{id:appId},data:{organizationId:null,ownerUserId:appOwner.id}});
 const memory=await holding({organizationId:null,ownerUserId:appOwner.id});
 expect(await canReadMemory(db,{userId,appId},memory.id)).toBe(true);
 const principal={userId:appOwner.id,appId};
 expect(await canReadMemory(db,principal,memory.id)).toBe(false);
 expect(await canWriteToMemory(db,principal,memory.id)).toBe(false);
 expect(await filterReadableMemoryIds(db,principal,[memory.id])).toEqual(new Set());
 expect(await getAccessibleMemoryIds({db,userId:appOwner.id,appId,roles:[],workerCredential:null})).not.toContain(memory.id);
});

it('lists available plaintext chats while skipping keyless encrypted holdings',async()=>{
 await chatFixture();
 const plain=await chat(agentId,otherAppId);
 const memory=await holding({class:'private',isEncrypted:true,vectorIndexEnabled:false});
 const key=generateDataKey();
 const fields=encryptNodeFieldsWithKey({data:{agentId,appId,scope:'private'}},key);
 await db.node.create({data:{memoryId:memory.id,loc:'chats:locked',name:'locked',nodeType:'chat',createdBy:userId,data:fields.data as never}});
 const rows=await resolvers.Query.myChats({}, {agentRef:agentId},userCtx());
 expect(rows.map(n=>n.id)).toContain((await chatNodeByLocOrThrow(db,plain.chatId)).id);
 expect(rows.map(n=>n.loc)).not.toContain('chats:locked');
});
