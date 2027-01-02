/**
 * amalit-server#10046 slice 3 (AT0.20109.1.90 F5, F8; .93 F3): the offline App-member split reports the chatbot values it
 * leaves kept with each source memory (`leftChatbotValues`), and its value move is pinned at more breadth than one chat:
 * two chats going to different Apps under different keys, a nested chat, value rows of every chat (not App rows only), and
 * a failure at each stage that reads the values as already moved inside the transaction before it rolls back.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { generateId } from '../../../shared/lib/id.js';
import { generateDataKey, type EncryptionKey } from '../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey } from '../../core/lib/nodeCrypto.js';
import { previewMemberSplitGroup, applyMemberSplitGroup as applySplitRaw, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

const applyMemberSplitGroup = withSplitRefusalReport(applySplitRaw, SPLIT_LOCKED_TABLES);
const open = (stored: unknown, key: EncryptionKey) => decryptNodeFieldsWithKey({ data: stored as any }, key).data;

let owner: string, orgId: string, agentId: string, source: string, a: string, b: string, c: string;
let roots: { one: string; nested: string; two: string };
let chats: { one: string; nested: string; two: string };
let vals: Record<string, string>;
let proofs: any[];

async function value(appId: string, scope: 'APP' | 'CHANNEL' | 'TASK', key: string, v: unknown, extra: Record<string, unknown> = {}) {
  return (await db.chatbotValue.create({ data: { appId, scope, memoryId: source, key, value: v as any, writtenByKind: 'AGENT', ...extra } as any })).id;
}

beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  const user = await db.user.create({ data: { githubId: Math.floor(Math.random() * 10000000), githubUsername: generateId(), handle: `u-${generateId()}` } });
  owner = user.id;
  const org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  orgId = org.id;
  agentId = (await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } })).id;
  const app = async (n: string) => (await db.app.create({ data: { name: n, urn: `${org.urn}:${n}`, organizationId: org.id } })).id;
  a = await app('a'); b = await app('b'); c = await app('c');
  for (const appId of [a, b, c]) {
    await db.appAgent.create({ data: { appId, agentId } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agentId } })).id;
  const chat = async (loc: string) => (await db.node.create({ data: { memoryId: source, loc, name: loc, nodeType: 'chat', data: {}, createdBy: owner } })).id;
  roots = { one: await chat('chat:one'), nested: await chat('chat:one:inner'), two: await chat('chat:two') };
  await db.node.create({ data: { memoryId: source, loc: 'note', name: 'ordinary A', content: 'A note', createdBy: owner } });
  const channel = async (loc: string, root: string) => (await db.channel.create({ data: { memoryId: source, loc, name: loc, chatRootNodeId: root, createdBy: owner } })).id;
  chats = { one: await channel('chat:one', roots.one), nested: await channel('chat:one:inner', roots.nested), two: await channel('chat:two', roots.two) };
  vals = {
    oneTopic: await value(a, 'CHANNEL', 'topic', 'gardening', { channelId: chats.one }),
    oneGoal: await value(a, 'CHANNEL', 'goal', { text: 'grow tomatoes' }, { channelId: chats.one, userId: owner, shared: false }),
    nestedTopic: await value(a, 'CHANNEL', 'topic', 'compost', { channelId: chats.nested }),
    twoTopic: await value(a, 'CHANNEL', 'topic', 'sailing', { channelId: chats.two }),
    twoMood: await value(a, 'CHANNEL', 'mood', 'sunny', { channelId: chats.two }),
    // The source's own values: not a chat's, so the split leaves them.
    name: await value(a, 'APP', 'name', 'Ann', { userId: owner, shared: false }),
    theme: await value(a, 'APP', 'theme', 'dark', { userId: owner, shared: false }),
  };
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [
    { rootNodeId: roots.one, appId: b, evidenceRef: 'reviewed-chat' },
    { rootNodeId: roots.nested, appId: b, evidenceRef: 'reviewed-chat' },
    { rootNodeId: roots.two, appId: c, evidenceRef: 'reviewed-chat' },
  ] } }];
});

// Ids are lowercase hex, so plain code-unit order is the order the manifest lists; spelled out here, not the implementation's comparator.
const textOrder = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

const valuesOf = async () => Object.fromEntries((await db.chatbotValue.findMany()).map((v) => [v.id, v]));

describe('#10046 F5: the manifest reports the values left with the source', () => {
  it('lists, per source memory and scope, the values no chat takes with it, counts only', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.leftChatbotValues).toEqual([{ sourceMemoryId: source, scope: 'APP', count: 2 }]);
    expect(JSON.stringify(p.manifest)).not.toMatch(/Ann|dark|gardening|compost/);
  });

  it('does not count a third memory\'s values, a moved chat\'s value kept with a third memory included', async () => {
    const third = (await db.memory.create({ data: { name: 'third', urn: `third-${generateId()}.example:m`, class: 'knowledge', organizationId: orgId, createdBy: owner, appId: a } })).id;
    await db.chatbotValue.create({ data: { appId: a, scope: 'APP', memoryId: third, userId: owner, shared: false, key: 'elsewhere', value: 'x', writtenByKind: 'AGENT' } });
    await db.chatbotValue.create({ data: { appId: a, scope: 'CHANNEL', channelId: chats.one, memoryId: third, userId: owner, shared: false, key: 'note', value: 'y', writtenByKind: 'AGENT' } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.leftChatbotValues).toEqual([{ sourceMemoryId: source, scope: 'APP', count: 2 }]);
  });

  it('counts a row of a moved chat kept with ANOTHER source memory of the group as left, by scope, and moves only the chat\'s own source rows (BLIND P2, #10107)', async () => {
    const other = (await db.memory.create({ data: { name: 'legacy2', urn: `${(await db.organization.findUniqueOrThrow({ where: { id: orgId } })).urn}:legacy2`, class: 'personal', organizationId: orgId, userId: owner, createdBy: owner, appId: b, userMemoryOfAgentId: agentId } })).id;
    const stray = (await db.chatbotValue.create({ data: { appId: b, scope: 'CHANNEL', channelId: chats.one, memoryId: other, key: 'stray', value: 'z', writtenByKind: 'AGENT' } })).id;
    // A second scope on the same source memory: one source memory, two scopes, so two entries (QA F1 / LOCAL F3).
    await db.chatbotValue.create({ data: { appId: b, scope: 'APP', memoryId: other, userId: owner, shared: false, key: 'own', value: 'w', writtenByKind: 'AGENT' } });
    const twoSources = [...proofs, { sourceMemoryId: other, provenance: { creatingApp: { appId: b, evidenceRef: 'reviewed-source' }, chats: [] } }];
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs: twoSources });
    expect(p.manifest.blockers).toEqual([]);
    // Entries are ordered by source memory id, then scope; `other` has two scopes, APP before CHANNEL.
    const entries = [
      { sourceMemoryId: source, scope: 'APP', count: 2 },
      { sourceMemoryId: other, scope: 'CHANNEL', count: 1 },
      { sourceMemoryId: other, scope: 'APP', count: 1 },
    ];
    expect(p.manifest.leftChatbotValues).toEqual(entries.sort((x, y) => textOrder(x.sourceMemoryId, y.sourceMemoryId) || textOrder(x.scope, y.scope)));
    expect(p.manifest.leftChatbotValues.filter((e) => e.sourceMemoryId === other)).toHaveLength(2);
    // The stray row is kept with `other`, so it is not in what moves: no movedChatValues entry counts it.
    expect(p.manifest.movedChatValues.find((m) => m.channelId === chats.one)?.count).toBe(2);
    expect(p.manifest.movedChatValues.every((m) => m.sourceMemoryId === source)).toBe(true);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs: twoSources, expectedProofHash: p.manifest.proofHash });
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: stray } })).memoryId).toBe(other);
  });

  it('is empty when the source keeps no value of its own', async () => {
    await db.chatbotValue.deleteMany({ where: { id: { in: [vals.name, vals.theme] } } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.leftChatbotValues).toEqual([]);
  });

  it('is stored with the run and is what the apply left: the values still kept with the source', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const run = await db.appMemberSplitRun.findFirstOrThrow({ where: { ownerUserId: owner } });
    expect((run.manifest as any).leftChatbotValues).toEqual([{ sourceMemoryId: source, scope: 'APP', count: 2 }]);
    expect(await db.chatbotValue.count({ where: { memoryId: source } })).toBe(2);
  });

  it('a value written after the preview does not make the proof stale (the field is not in it), and the apply stores what it found', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await value(a, 'APP', 'late', 'x', { userId: owner, shared: false });
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const run = await db.appMemberSplitRun.findFirstOrThrow({ where: { ownerUserId: owner } });
    expect((run.manifest as any).leftChatbotValues).toEqual([{ sourceMemoryId: source, scope: 'APP', count: 3 }]);
  });
});

describe('#10046 F8: the value move at more breadth than one chat', () => {
  const keysOf = (oldKey: EncryptionKey, bKey: EncryptionKey, cKey: EncryptionKey) => new Map([[source, oldKey], [`app:${a}`, oldKey], [`app:${b}`, bKey], [`app:${c}`, cKey]]);

  it('moves two chats to two Apps and a nested chat with its parent, each with its own count, App and key', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.movedChatValues).toEqual([
      { sourceMemoryId: source, channelId: chats.one, fromAppId: a, appId: b, count: 2, restamped: 2 },
      { sourceMemoryId: source, channelId: chats.nested, fromAppId: a, appId: b, count: 1, restamped: 1 },
      { sourceMemoryId: source, channelId: chats.two, fromAppId: a, appId: c, count: 2, restamped: 2 },
    ].sort((x, y) => textOrder(x.channelId, y.channelId)));
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const toB = r.destinations.find((d) => d.appId === b)!.memoryId, toC = r.destinations.find((d) => d.appId === c)!.memoryId;
    const v = await valuesOf();
    expect([v[vals.oneTopic], v[vals.oneGoal], v[vals.nestedTopic]].map((x) => [x.memoryId, x.appId])).toEqual([[toB, b], [toB, b], [toB, b]]);
    expect([v[vals.twoTopic], v[vals.twoMood]].map((x) => [x.memoryId, x.appId])).toEqual([[toC, c], [toC, c]]);
    expect([v[vals.name].memoryId, v[vals.theme].memoryId]).toEqual([source, source]);
  });

  it('seals each chat\'s values under its own destination key: b\'s key opens b\'s chats only, c\'s key c\'s', async () => {
    const oldKey = generateDataKey(), bKey = generateDataKey(), cKey = generateDataKey();
    const { sealChatbotValue } = await import('../lib/chatbotValues/store.js');
    const { encryptNodeFieldsWithKey } = await import('../../core/lib/nodeCrypto.js');
    const { makeKeyVerifier } = await import('../../core/lib/memoryUnlock.js');
    for (const n of await db.node.findMany({ where: { memoryId: source } })) {
      const enc = encryptNodeFieldsWithKey({ content: n.content, abstract: n.abstract, data: n.data }, oldKey);
      await db.node.update({ where: { id: n.id }, data: { content: enc.content, abstract: enc.abstract, data: enc.data as any } });
    }
    await db.memory.update({ where: { id: source }, data: { class: 'private', isEncrypted: true, keyVerifier: makeKeyVerifier(oldKey), vectorIndexEnabled: false } });
    for (const v of await db.chatbotValue.findMany({ where: { memoryId: source } })) {
      await db.chatbotValue.update({ where: { id: v.id }, data: { value: sealChatbotValue(v.value, oldKey), isEncrypted: true } });
    }
    const keys = keysOf(oldKey, bKey, cKey);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys });
    expect(p.manifest.blockers).toEqual([]);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, keys, expectedProofHash: p.manifest.proofHash });
    const v = await valuesOf();
    for (const [id, plain] of [[vals.oneTopic, 'gardening'], [vals.oneGoal, { text: 'grow tomatoes' }], [vals.nestedTopic, 'compost']] as const) {
      expect(open(v[id].value, bKey)).toEqual(plain);
      expect(() => open(v[id].value, cKey)).toThrow();
    }
    for (const [id, plain] of [[vals.twoTopic, 'sailing'], [vals.twoMood, 'sunny']] as const) {
      expect(open(v[id].value, cKey)).toEqual(plain);
      expect(() => open(v[id].value, bKey)).toThrow();
    }
    expect(open(v[vals.name].value, oldKey)).toBe('Ann');
  });

  it('a split that fails at any stage changes no value, and the values had moved by the stage the fault fires in', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const before = await valuesOf();
    const movedIds = [vals.oneTopic, vals.oneGoal, vals.nestedTopic, vals.twoTopic, vals.twoMood];
    for (const boundary of ['locked', 'destinations', 'moved', 'promoted'] as const) {
      let keptAtFault: string[] = [];
      await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash, onStage: async (stage, tx) => {
        if (stage !== boundary) return;
        keptAtFault = (await tx.chatbotValue.findMany({ where: { id: { in: movedIds } } })).map((v) => v.memoryId ?? '');
        throw new Error(`fault-${boundary}`);
      } })).rejects.toThrow(`fault-${boundary}`);
      // Before 'moved' the values are still with the source; from 'moved' on, all five are already kept with a destination.
      if (boundary === 'locked' || boundary === 'destinations') expect(keptAtFault.every((m) => m === source)).toBe(true);
      else expect(keptAtFault.every((m) => m !== source && m !== '')).toBe(true);
      expect(await valuesOf()).toEqual(before);
    }
  });

  it('a value the apply finds that the manifest did not count refuses the split and leaves every chat\'s values where they were', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const before = await valuesOf();
    // A third value of the second chat appears inside the apply's own transaction, after the preview counted the chats.
    let injected = false;
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash, onStage: async (stage, tx) => {
      if (stage === 'destinations' && !injected) {
        injected = true;
        await tx.chatbotValue.create({ data: { appId: a, scope: 'CHANNEL', channelId: chats.two, memoryId: source, key: 'late', value: 'x', writtenByKind: 'AGENT' } });
      }
    } })).rejects.toThrow('SPLIT_CHATBOT_VALUE_DRIFT');
    const after = await valuesOf();
    for (const id of Object.keys(before)) expect(after[id]).toEqual(before[id]);
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length);
  });
});
