/**
 * amalit-server#6332 Slice A, A6 (QAOG, Holger 2026-12-29: a chat's values move with the chat; plan amendment 2, issue comment
 * 8267809093): the offline App-member split is the second door that moves a chat to another memory. Its `channel.` and
 * `channel.user.` values kept with the memory it leaves move with it, re-sealed under the destination's key, in the split's one
 * transaction; the split locks `chatbot_values`, counts the rows in its manifest and hashes them into its proof, and a split that
 * fails changes no value.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { generateId } from '../../../shared/lib/id.js';
import { generateDataKey, type EncryptionKey } from '../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey, decryptNodeFieldsWithKey } from '../../core/lib/nodeCrypto.js';
import { makeKeyVerifier } from '../../core/lib/memoryUnlock.js';
import { sealChatbotValue } from '../lib/chatbotValues/store.js';
import { chatbotValueReadFilter } from '../lib/chatbotValues/access.js';
import { previewMemberSplitGroup, applyMemberSplitGroup as applySplitRaw, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

const applyMemberSplitGroup = withSplitRefusalReport(applySplitRaw, SPLIT_LOCKED_TABLES);
let owner: string, source: string, a: string, b: string, root: string, channelId: string, agentId: string, orgId: string;
let proofs: any[];
/**
 * The chat's two values (`channel.topic`, `channel.user.goal`) and the source's own `user.name`, kept with the source. Stamped
 * as a turn stamps them: with the App of the memory the chat is in (`chatTurnOf`), App `a`, never the chat's mapped App `b`.
 */
let topic: string, goal: string, name: string;

const open = (stored: unknown, key: EncryptionKey) => decryptNodeFieldsWithKey({ data: stored as any }, key).data;

beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  const user = await db.user.create({ data: { githubId: Math.floor(Math.random() * 10000000), githubUsername: generateId(), handle: `u-${generateId()}` } });
  owner = user.id;
  const org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  orgId = org.id;
  const agent = await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } });
  agentId = agent.id;
  const app = async (n: string) => (await db.app.create({ data: { name: n, urn: `${org.urn}:${n}`, organizationId: org.id } })).id;
  a = await app('a'); b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent.id } })).id;
  root = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'chat', data: {}, createdBy: owner } })).id;
  await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere:msg', name: 'message', content: 'private B message', createdBy: owner } });
  await db.node.create({ data: { memoryId: source, loc: 'note', name: 'ordinary A', content: 'A note', createdBy: owner } });
  channelId = (await db.channel.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'channel', chatRootNodeId: root, createdBy: owner } })).id;
  topic = (await db.chatbotValue.create({ data: { appId: a, scope: 'CHANNEL', channelId, memoryId: source, key: 'topic', value: 'gardening', writtenByKind: 'AGENT' } })).id;
  goal = (await db.chatbotValue.create({ data: { appId: a, scope: 'CHANNEL', channelId, memoryId: source, userId: owner, shared: false, key: 'goal', value: { text: 'grow tomatoes' }, writtenByKind: 'AGENT' } })).id;
  name = (await db.chatbotValue.create({ data: { appId: a, scope: 'APP', memoryId: source, userId: owner, shared: false, key: 'name', value: 'Ann', writtenByKind: 'AGENT' } })).id;
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: root, appId: b, evidenceRef: 'reviewed-chat' }] } }];
});

/** Encrypt the source under `key`: its nodes, its flag, and its chat's values (sealed as a turn seals them). */
async function encryptSource(key: EncryptionKey) {
  for (const n of await db.node.findMany({ where: { memoryId: source } })) {
    const enc = encryptNodeFieldsWithKey({ content: n.content, abstract: n.abstract, data: n.data }, key);
    await db.node.update({ where: { id: n.id }, data: { content: enc.content, abstract: enc.abstract, data: enc.data as any } });
  }
  await db.memory.update({ where: { id: source }, data: { class: 'private', isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } });
  for (const v of await db.chatbotValue.findMany({ where: { memoryId: source } })) {
    await db.chatbotValue.update({ where: { id: v.id }, data: { value: sealChatbotValue(v.value, key), isEncrypted: true } });
  }
}

const valuesOf = async () => Object.fromEntries((await db.chatbotValue.findMany()).map((v) => [v.id, v]));

describe('#6332 A6: the offline App-member split moves a chat\'s values with it', () => {
  it('moves the moved chat\'s channel. and channel.user. values to the destination; none names the source; the source\'s own value stays', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.movedChatValues).toEqual([{ sourceMemoryId: source, channelId, fromAppId: a, appId: b, count: 2, restamped: 2 }]);
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const target = r.destinations.find((d) => d.appId === b)!.memoryId;
    expect((await db.channel.findUniqueOrThrow({ where: { id: channelId } })).memoryId).toBe(target);
    const v = await valuesOf();
    expect([v[topic].memoryId, v[goal].memoryId]).toEqual([target, target]);
    expect([v[topic].value, v[goal].value]).toEqual(['gardening', { text: 'grow tomatoes' }]);
    expect(await db.chatbotValue.count({ where: { channelId, memoryId: source } })).toBe(0);
    // `user.name` is the source memory's, not the chat's (QAOG moves the chat's values only).
    expect(v[name].memoryId).toBe(source);
  });

  it('restamps the moved values with the chat\'s App: b\'s turn in the moved chat reads them, a\'s key no longer does', async () => {
    const aKey = await chatbotValueReadFilter({ kind: 'appKey', appId: a });
    const readByAKey = async () => (await db.chatbotValue.findMany({ where: { AND: [aKey, { channelId }] }, orderBy: { id: 'asc' } })).map((v) => v.id);
    expect(await readByAKey()).toEqual([topic, goal].sort());
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const target = r.destinations.find((d) => d.appId === b)!.memoryId;
    const v = await valuesOf();
    expect([v[topic].appId, v[goal].appId]).toEqual([b, b]);
    // The source's own value is not the chat's: it keeps its App and its memory.
    expect([v[name].appId, v[name].memoryId]).toEqual([a, source]);
    const bTurn = await chatbotValueReadFilter({ kind: 'turn', turn: { appId: b, channelId, keptMemoryId: target, taskId: null, personId: owner, personAlone: true } });
    expect((await db.chatbotValue.findMany({ where: bTurn, orderBy: { id: 'asc' } })).map((x) => x.id)).toEqual([topic, goal].sort());
    expect(await readByAKey()).toEqual([]);
  });

  it('refuses a value of the moved chat stamped with an App other than its source memory\'s, by row id, and never restamps it', async () => {
    await db.chatbotValue.update({ where: { id: goal }, data: { appId: b } });
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toContainEqual({ code: 'CHATBOT_VALUE_APP_CONFLICT', ids: [goal] });
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_BLOCKED');
    const v = await valuesOf();
    expect([v[topic].memoryId, v[topic].appId, v[goal].memoryId, v[goal].appId]).toEqual([source, a, source, b]);
  });

  it('keeps the moved values\' write times (a move is not a write)', async () => {
    await db.$executeRaw`UPDATE chatbot_values SET updated_at = updated_at - interval '1 day' WHERE id IN (${topic}, ${goal})`;
    const stamps = async () => (await db.chatbotValue.findMany({ where: { id: { in: [topic, goal] } }, orderBy: { id: 'asc' } })).map((v) => v.updatedAt.toISOString());
    const before = await stamps();
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    expect(await stamps()).toEqual(before);
  });

  it('re-seals an encrypted source\'s values under the destination key, never in plaintext', async () => {
    const oldKey = generateDataKey(), newKey = generateDataKey();
    await encryptSource(oldKey);
    const keys = new Map([[source, oldKey], [`app:${a}`, oldKey], [`app:${b}`, newKey]]);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys });
    expect(p.manifest.blockers).toEqual([]);
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, keys, expectedProofHash: p.manifest.proofHash });
    const target = r.destinations.find((d) => d.appId === b)!.memoryId;
    const v = await valuesOf();
    for (const [id, plain] of [[topic, 'gardening'], [goal, { text: 'grow tomatoes' }]] as const) {
      expect(v[id].memoryId).toBe(target);
      expect(v[id].isEncrypted).toBe(true);
      expect(Object.keys(v[id].value as object)).toEqual(['__enc']);
      expect(JSON.stringify(v[id].value)).not.toContain('gardening');
      expect(JSON.stringify(v[id].value)).not.toContain('tomatoes');
      expect(open(v[id].value, newKey)).toEqual(plain);
      expect(() => open(v[id].value, oldKey)).toThrow();
    }
    // The source's own value stays sealed under the source key.
    expect(open(v[name].value, oldKey)).toBe('Ann');
  });

  it('seals a plaintext source\'s values under an existing encrypted destination\'s key', async () => {
    const key = generateDataKey();
    const target = await db.memory.create({ data: { name: 'encrypted target', urn: `target-${generateId()}.example:holding`, organizationId: orgId, appId: b, userId: owner, userMemoryOfAgentId: agentId, class: 'private', appMemberHolding: true, isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } });
    const keys = new Map([[target.id, key]]);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys });
    expect(p.manifest.blockers).toEqual([]);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, keys, expectedProofHash: p.manifest.proofHash });
    const v = await valuesOf();
    expect(v[topic].memoryId).toBe(target.id);
    expect(v[topic].isEncrypted).toBe(true);
    expect(open(v[topic].value, key)).toBe('gardening');
    expect(open(v[goal].value, key)).toEqual({ text: 'grow tomatoes' });
  });

  it('a split that fails at any boundary changes no value', async () => {
    const oldKey = generateDataKey(), newKey = generateDataKey();
    await encryptSource(oldKey);
    const keys = new Map([[source, oldKey], [`app:${a}`, oldKey], [`app:${b}`, newKey]]);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys });
    const before = await valuesOf();
    for (const boundary of ['moved', 'promoted']) {
      await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, keys, expectedProofHash: p.manifest.proofHash, onStage: (stage) => { if (stage === boundary) throw new Error(`fault-${boundary}`); } })).rejects.toThrow(`fault-${boundary}`);
      expect(await valuesOf()).toEqual(before);
    }
  });

  it('a value written after the preview makes the proof stale; nothing moves', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await db.chatbotValue.update({ where: { id: topic }, data: { value: 'beekeeping' } });
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('STALE_SPLIT_PROOF');
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: topic } })).memoryId).toBe(source);
  });

  it('blocks the group on a sealed value that does not open under the source key, naming the row only', async () => {
    const oldKey = generateDataKey(), otherKey = generateDataKey(), newKey = generateDataKey();
    await encryptSource(oldKey);
    await db.chatbotValue.update({ where: { id: goal }, data: { value: sealChatbotValue('sealed elsewhere', otherKey) } });
    const keys = new Map([[source, oldKey], [`app:${a}`, oldKey], [`app:${b}`, newKey]]);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs, keys });
    expect(p.manifest.blockers).toContainEqual({ code: 'CHATBOT_VALUE_UNREADABLE', ids: [goal] });
    expect(JSON.stringify(p.manifest)).not.toContain('sealed elsewhere');
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, keys, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_BLOCKED');
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: topic } })).memoryId).toBe(source);
  });

  it('refuses as SPLIT_CHATBOT_VALUE_DRIFT when the apply would move a different count than the manifest promised; nothing moves', async () => {
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.movedChatValues[0].count).toBe(2);
    // Past the proof check, inside the apply's own transaction: a third value of the chat the manifest never counted.
    const extra = generateId();
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash, onStage: async (stage, tx) => {
      if (stage === 'destinations') await tx.chatbotValue.create({ data: { id: extra, appId: a, scope: 'CHANNEL', channelId, memoryId: source, key: 'mood', value: 'sunny', writtenByKind: 'AGENT' } });
    } })).rejects.toThrow('SPLIT_CHATBOT_VALUE_DRIFT');
    expect((await db.channel.findUniqueOrThrow({ where: { id: channelId } })).memoryId).toBe(source);
    expect((await db.chatbotValue.findMany({ where: { id: { in: [topic, goal] } } })).map((v) => v.memoryId)).toEqual([source, source]);
    expect(await db.chatbotValue.count({ where: { id: extra } })).toBe(0);
  });

  it('leaves a value of the chat kept with a third memory where it is, and does not count it', async () => {
    const third = (await db.memory.create({ data: { name: 'third', urn: `third-${generateId()}.example:m`, class: 'knowledge', organizationId: orgId, createdBy: owner, appId: b } })).id;
    const kept = (await db.chatbotValue.create({ data: { appId: b, scope: 'CHANNEL', channelId, memoryId: third, userId: owner, shared: false, key: 'note', value: 'third', writtenByKind: 'AGENT' } })).id;
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toEqual([]);
    expect(p.manifest.movedChatValues).toEqual([{ sourceMemoryId: source, channelId, fromAppId: a, appId: b, count: 2, restamped: 2 }]);
    const r = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash });
    const target = r.destinations.find((d) => d.appId === b)!.memoryId;
    const v = await valuesOf();
    expect([v[topic].memoryId, v[goal].memoryId]).toEqual([target, target]);
    expect(v[kept].memoryId).toBe(third);
    expect(v[kept].value).toBe('third');
  });

  it('refuses a value of the moved chat already kept with its destination, by row id, before anything moves', async () => {
    const target = await db.memory.create({ data: { name: 'target', urn: `target-${generateId()}.example:holding`, organizationId: orgId, appId: b, userId: owner, userMemoryOfAgentId: agentId, class: 'personal', appMemberHolding: true } });
    // Same place as `topic` once restamped (the place index would refuse it), and a different place (it would silently join).
    const same = (await db.chatbotValue.create({ data: { appId: b, scope: 'CHANNEL', channelId, memoryId: target.id, key: 'topic', value: 'sailing', writtenByKind: 'AGENT' } })).id;
    const other = (await db.chatbotValue.create({ data: { appId: b, scope: 'CHANNEL', channelId, memoryId: target.id, key: 'other', value: 'x', writtenByKind: 'AGENT' } })).id;
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toContainEqual({ code: 'CHATBOT_VALUE_DESTINATION_OCCUPIED', ids: [same, other].sort() });
    expect(JSON.stringify(p.manifest)).not.toContain('sailing');
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_BLOCKED');
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: topic } })).memoryId).toBe(source);
  });

  it('refuses a value of the moved chat kept with no memory, by row id', async () => {
    const unkept = (await db.chatbotValue.create({ data: { appId: a, scope: 'CHANNEL', channelId, key: 'loose', value: 'x', writtenByKind: 'AGENT' } })).id;
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(p.manifest.blockers).toContainEqual({ code: 'CHATBOT_VALUE_UNKEPT', ids: [unkept] });
    await expect(applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_BLOCKED');
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: unkept } })).memoryId).toBeNull();
  });

  it('fences chatbot_values: a writer holding the table refuses the apply as SPLIT_TABLES_BUSY and nothing moves', async () => {
    expect(SPLIT_LOCKED_TABLES).toContain('chatbot_values');
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let ready!: () => void;
    const isReady = new Promise<void>((r) => { ready = r; });
    const held = db.$transaction(async (tx) => {
      try { await tx.$executeRawUnsafe('LOCK TABLE chatbot_values IN ROW EXCLUSIVE MODE'); ready(); await released; } finally { release(); }
    }, { timeout: 30_000, maxWait: 10_000 });
    held.catch(() => undefined);
    await isReady;
    try {
      await expect(applySplitRaw(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash })).rejects.toThrow('SPLIT_TABLES_BUSY');
    } finally { release(); await held; }
    expect((await db.chatbotValue.findUniqueOrThrow({ where: { id: topic } })).memoryId).toBe(source);
  });
});
