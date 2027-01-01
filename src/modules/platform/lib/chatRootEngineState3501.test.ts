/** #3501 / rulings 0202,0208,0209. Synthetic engine edits under the real chat-root lock; no model invocation. */
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { encryptNodeFields, decryptNodeFields } from '../../core/lib/nodeCrypto.js';
import { generateDataKey } from '../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
import { generateId } from '../../../shared/lib/id.js';
import { updateChatRootData, withChatRootLock } from './chatRoot.js';
import { ensureCurrentNodeRevisionInTransaction } from '../../core/lib/nodeRevisionSnapshot.js';
import { chatMutations } from '../api/graphql/schema/resolvers.mutation.chat.js';
import type { Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { testRunAgentId } from '../test/runAgent.js';
import { encryptWithSecret } from '../test/encryptMemoryWithSecret.js';
import { waitForLockWaitersOfType } from '../../../shared/test/lockWait.js';
let root: { id: string; loc: string; memoryId: string }, userId: string, ctx: Context;
beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'engine3501', urn: `engine3501-${generateId()}` } });
  const user = await db.user.create({ data: { id: generateId(), handle: `engine3501-${generateId()}` } }); userId = user.id;
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'engine', urn: `engine3501:${generateId()}` } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `engine3501:${generateId()}`, name: 'engine', class: 'personal', userId, createdBy: userId, userMemoryOfAgentId: agent.id } });
  root = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'chats:engine', name: 'engine', nodeType: 'record', createdBy: userId,
    data: { scope: 'private', title: 'Before', conversationName: 'intake', stageName: 'first', goalStack: [], routeHistory: [] } } });
  ctx = { db, userId, roles: ['ADMIN'], portalHumanUserId: userId } as Context;
});
const raw = () => db.node.findUniqueOrThrow({ where: { id: root.id } });
const enc = () => ({ id: root.memoryId, isEncrypted: false });
async function fingerprint() { await db.node.update({ where: { id: root.id }, data: { revisionContentHash: 'refresh', authorshipKind: 'HUMAN', authoredByHuman: userId, authoredAt: new Date() } }); }
const reconcile = () => db.$transaction(tx => ensureCurrentNodeRevisionInTransaction(tx, root.id, { expectedMemoryId: root.memoryId }));
it('1a: an off-track edit preserves revision and stamp once the legacy mirror is scrubbed (#3557: the first locked write is the one honest scrub revision)', async () => {
  await fingerprint(); const before = await raw();
  await updateChatRootData(db, root, enc(), d => d);
  await reconcile(); const scrubbed = await raw();
  expect(scrubbed.revSeq).toBe(before.revSeq + 1);
  await fingerprint(); const stable = await raw(); const revisions = await db.nodeRevision.count({ where: { nodeId: root.id } });
  await updateChatRootData(db, root, enc(), data => ({ ...data, lastOffTrackReason: 'synthetic reason', lastOffTrackAt: '2026-11-06T00:00:00.000Z' }));
  await reconcile(); const after = await raw();
  expect(after.revSeq).toBe(stable.revSeq);
  expect(after.authoredByHuman).toBe(userId);
  expect(await db.nodeRevision.count({ where: { nodeId: root.id } })).toBe(revisions);
  expect(after.data).not.toHaveProperty('lastOffTrackReason');
});
it('1b: a changed stage no longer touches the root after the first scrub (#3557: the mirror is gone)', async () => {
  await updateChatRootData(db, root, enc(), d => d);
  await fingerprint(); const before = await raw();
  await updateChatRootData(db, root, enc(), data => ({ ...data, stageName: 'second' }));
  await reconcile(); expect((await raw()).revSeq).toBe(before.revSeq);
  expect((await raw()).authoredByHuman).toBe(userId);
});
it('5: changed portal title is one revision with HUMAN, without waiting for a reconcile', async () => {
  await fingerprint(); const before = await raw();
  await chatMutations.updateChatTitle(null, { chatId: root.loc, title: 'After' }, ctx);
  const after = await raw(); expect(after.revSeq).toBe(before.revSeq + 1);
  expect(after.authoredByHuman).toBe(userId); expect(after.authorshipKind).toBe('HUMAN');
  expect(await db.nodeRevision.count({ where: { nodeId: root.id } })).toBe(1);
  await reconcile(); expect((await raw()).revSeq).toBe(after.revSeq);
});
it('6: same trimmed title writes no root, revision or stamp', async () => {
  await fingerprint(); const before = await raw();
  await chatMutations.updateChatTitle(null, { chatId: root.loc, title: ' Before ' }, ctx);
  expect(await raw()).toEqual(before);
  expect(await db.nodeRevision.count({ where: { nodeId: root.id } })).toBe(0);
  expect(await db.chatRootEngineState.count()).toBe(0);
  expect(await db.chatRootCounter.count()).toBe(0);
});
it('12: stale pre-transaction plaintext encryption metadata refuses before any root write', async () => {
  const before = await raw();
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
  await expect(updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'plaintext-leak' }))).rejects.toMatchObject({ extensions: { code: 'CHAT_AUTHORITY_SCOPE_CHANGED' } });
  expect(await raw()).toEqual(before);
});

it('7a: row wins after a legacy restore and every locked write scrubs the restored mirror (#3557)', async () => {
  await updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'live-stage', routeHistory: [{ action: 'ENTER', timestamp: '2026-11-06T00:00:00Z' }] }));
  const engine = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
  await db.node.update({ where: { id: root.id }, data: { data: { scope: 'private', title: 'Restored', stageName: 'snapshot-stage', conversationName: 'intake', routeHistory: [{ action: 'ENTER', timestamp: '2025-01-01T00:00:00Z' }] }, revisionContentHash: 'refresh' } });
  const before = await raw();
  await updateChatRootData(db, root, enc(), d => d);
  expect((await raw()).data).toEqual({ scope: 'private', title: 'Restored' });
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state).toEqual(engine.state);
  await reconcile(); expect((await raw()).revSeq).toBe(before.revSeq + 1);
  await reconcile(); expect((await raw()).revSeq).toBe(before.revSeq + 1);
});
it('14: outside-memory root identity refuses without touching state', async () => {
  await expect(updateChatRootData(db, { ...root, loc: 'chats:other' }, enc(), d => d)).rejects.toMatchObject({ extensions: { code: 'CHAT_AUTHORITY_SCOPE_CHANGED' } });
  expect(await db.chatRootEngineState.count()).toBe(0);
});
it('14: extra state keys are dropped on a real state write, without moving other data', async () => {
  await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: { conversationName: 'intake', stageName: 'first', surprise: 'discard' } } });
  await updateChatRootData(db, root, enc(), d => ({ ...d, lastOffTrackReason: 'changed' }));
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state).toEqual({ conversationName: 'intake', stageName: 'first', lastOffTrackReason: 'changed' });
});
it.each([42, null, '', ['bad']])('13: malformed existing stage %j refuses without write or legacy reseed', async stageName => {
  await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: { conversationName: 'intake', stageName } } });
  const before = await raw(), state = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
  await expect(updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'overwrite' }))).rejects.toMatchObject({ extensions: { code: 'CHAT_STATE_INVALID' } });
  expect(await raw()).toEqual(before);
  expect(await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).toEqual(state);
});
it('5a: governed token rename refuses without title, revision or stamp change; portal is HUMAN', async () => {
  const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: root.memoryId } });
  await db.node.update({ where: { id: root.id }, data: { role: 'guide' } });
  await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'guide', authorTaskRequired: true } });
  await fingerprint(); const before = await raw();
  await expect(chatMutations.updateChatTitle(null, { chatId: root.loc, title: 'Token' }, { ...ctx, portalHumanUserId: undefined })).rejects.toMatchObject({ extensions: { code: 'AUTHOR_TASK_BROKEN' } });
  expect(await raw()).toEqual(before);
  expect(await db.nodeRevision.count({ where: { nodeId: root.id } })).toBe(0);
  await chatMutations.updateChatTitle(null, { chatId: root.loc, title: 'Portal' }, ctx);
  expect(await raw()).toMatchObject({ revSeq: before.revSeq + 1, authorshipKind: 'HUMAN', authoredByHuman: userId });
});
it('5: ungoverned token rename revisions but never fabricates HUMAN from userId', async () => {
  await fingerprint(); const before = await raw();
  await chatMutations.updateChatTitle(null, { chatId: root.loc, title: 'Token' }, { ...ctx, portalHumanUserId: undefined });
  expect(await raw()).toMatchObject({ revSeq: before.revSeq + 1, authorshipKind: null, authoredByHuman: null });
});
it('malformed non-name legacy values stay in data while valid state edits proceed', async () => {
  await db.node.update({ where: { id: root.id }, data: { data: { scope: 'private', conversationName: 'intake', stageName: 'first', goalStack: 42 } } });
  await updateChatRootData(db, root, enc(), d => ({ ...d, lastOffTrackReason: 'changed' }));
  expect((await raw()).data).toHaveProperty('goalStack', 42);
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state).not.toHaveProperty('goalStack');
});

it('4/16: state AND mirrors are encrypted, row-only edits preserve ciphertext root and stamp', async () => {
  const info = { id: root.memoryId, isEncrypted: true }, key = generateDataKey();
  sessionKeyCache.set(generateId(), root.memoryId, key, { memoryClass: 'private' });
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
  await db.node.update({ where: { id: root.id }, data: { data: encryptNodeFields({ data: (await raw()).data }, info).data! } });
  await updateChatRootData(db, root, info, d => ({ ...d, stageName: 'secret-stage' }));
  await fingerprint(); const before = await raw();
  await updateChatRootData(db, root, info, d => ({ ...d, lastOffTrackReason: 'private-model-reason' }));
  const state = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
  expect(JSON.stringify(state.state)).not.toContain('secret-stage');
  expect(JSON.stringify(state.state)).not.toContain('private-model-reason');
  expect(JSON.stringify((await raw()).data)).not.toContain('secret-stage');
  expect(decryptNodeFields({ data: state.state }, info).data).toMatchObject({ stageName: 'secret-stage', lastOffTrackReason: 'private-model-reason' });
  await reconcile(); expect(await raw()).toMatchObject({ revSeq: before.revSeq, authoredByHuman: userId });
  expect((await raw()).data).toEqual(before.data);
});
it.each(['wrong-key', 'tampered'])('13: %s state refuses before callback, no writes or reseed', async kind => {
  const info = { id: root.memoryId, isEncrypted: true }, key = generateDataKey();
  sessionKeyCache.set(generateId(), root.memoryId, key, { memoryClass: 'private' });
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
  await db.node.update({ where: { id: root.id }, data: { data: encryptNodeFields({ data: (await raw()).data }, info).data! } });
  await updateChatRootData(db, root, info, d => d);
  const encrypted = encryptNodeFields({ data: { conversationName: 'intake', stageName: 'first' } }, info).data as unknown as { __enc: string };
  if (kind === 'wrong-key') { sessionKeyCache.clear(); sessionKeyCache.set(generateId(), root.memoryId, generateDataKey(), { memoryClass: 'private' }); }
  else encrypted.__enc = encrypted.__enc.slice(0, -4) + 'AAAA';
  await db.chatRootEngineState.update({ where: { chatRootNodeId: root.id }, data: { state: encrypted } });
  const before = await raw(), state = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
  const callback = vi.fn(d => d);
  await expect(updateChatRootData(db, root, info, callback)).rejects.toMatchObject({ extensions: { code: 'CHAT_STATE_INVALID' } });
  expect(callback).not.toHaveBeenCalled(); expect(await raw()).toEqual(before);
  expect(await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).toEqual(state);
});
it('4: keyless write keeps the existing SESSION_EXPIRED refusal and writes nothing', async () => {
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } }); const before = await raw();
  await expect(updateChatRootData(db, root, { id: root.memoryId, isEncrypted: true }, d => d)).rejects.toThrow('SESSION_EXPIRED');
  expect(await raw()).toEqual(before); expect(await db.chatRootEngineState.count()).toBe(0);
});
it('11: encryptMemory converts state on live AND tombstoned roots in its real conversion path', async () => {
  await updateChatRootData(db, root, enc(), d => d);
  const dead = await db.node.create({ data: { id: generateId(), memoryId: root.memoryId, loc: 'chats:dead', name: 'dead', nodeType: 'record', deletedAt: new Date(), data: {} } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: dead.id, state: { conversationName: 'tombstone-private-name', stageName: 'old-stage' } } });
  await db.memory.update({ where: { id: root.memoryId }, data: { class: 'private' } });
  const key = generateDataKey();
  await encryptWithSecret(null, { memoryRef: root.memoryId, dataKey: key.raw.toString('base64') }, ctx);
  const rows = await db.chatRootEngineState.findMany({ where: { chatRootNodeId: { in: [root.id, dead.id] } } });
  expect(rows).toHaveLength(2);
  for (const row of rows) { expect(row.state).toHaveProperty('__enc'); expect(JSON.stringify(row.state)).not.toContain('stage'); }
  sessionKeyCache.set(generateId(), root.memoryId, key, { memoryClass: 'private' });
  await updateChatRootData(db, root, { id: root.memoryId, isEncrypted: true }, d => ({ ...d, lastOffTrackReason: 'still works' }));
});
it('10: plaintext clone carries operational state through the node-id map', async () => {
  const { cloneMemoryGraphInTx } = await import('../../core/controller/operations/cloneMemory.js');
  await updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'live-stage' }));
  const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const copy = await db.$transaction(tx => cloneMemoryGraphInTx(tx, { ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: root.memoryId, name: 'copy', newUrn: `engine3501:copy-${generateId()}`, targetOrganizationId: memory.organizationId!, ownerUserId: userId, groupOwnerUserId: null, actorId: userId, copierReadableMemoryIds: null }));
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: copy.nodeIdMap.get(root.id)! } })).state).toMatchObject({ stageName: 'live-stage' });
});
it('read-only list overlay prefers live row, never seeds, and keeps encrypted names null', async () => {
  const { readChatEngineStates } = await import('./chatRootEngineState.js');
  await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: { conversationName: 'live', stageName: 'live-stage' } } });
  expect((await readChatEngineStates(db, [await raw()])).get(root.id)).toEqual({ conversationName: 'live', stageName: 'live-stage' });
  await db.chatRootEngineState.deleteMany(); await readChatEngineStates(db, [await raw()]); expect(await db.chatRootEngineState.count()).toBe(0);
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
  expect((await readChatEngineStates(db, [await raw()])).get(root.id)).toEqual({});
});
it.each(['encrypt', 'promote'])('12/11: real %s commits on a second connection between observed flag and anchor; both writes refuse or are ciphertext', async method => {
  const { memoryMutations } = await import('../../core/api/graphql/schema/resolvers.mutation.memory.js');
  const { withTestOperationKey } = await import('../../../shared/test/operationKey.js');
  await updateChatRootData(db, root, enc(), d => d);
  const dead = await db.node.create({ data: { id: generateId(), memoryId: root.memoryId, loc: 'chats:dead', name: 'dead', nodeType: 'record', deletedAt: new Date(), data: {} } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: dead.id, state: { conversationName: 'tombstone-private-name', stageName: 'old-stage' } } });
  const key = generateDataKey();
  let flip: () => Promise<unknown>;
  if (method === 'encrypt') {
    await db.memory.update({ where: { id: root.memoryId }, data: { class: 'private' } });
    flip = () => encryptWithSecret(null, { memoryRef: root.memoryId, dataKey: key.raw.toString('base64') }, ctx);
  } else {
    const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
    const app = await db.app.create({ data: { id: generateId(), name: 'promotion3501', urn: `promotion3501:${generateId()}`, organizationId: memory.organizationId!, identifyUserMethod: 'SECRET', createUserPermission: 'IMPLICIT' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: memory.userMemoryOfAgentId! } });
    await db.memory.update({ where: { id: memory.id }, data: { class: 'app', appId: app.id, userId: null, createdBy: null, anonymousExpiresAt: new Date(Date.now() + 86400000) } });
    flip = () => withTestOperationKey(key.raw.toString('base64'), app.id, () => memoryMutations.linkMemoryToUser(null, { memoryRef: memory.id, externalUserId: '3501-synthetic' }, { workerCredential: null, db, appId: app.id, roles: [] } as Context));
  }
  let observedAtPromotionCommit = false;
  const originalCompletion = memoryMutations.encryptMemory;
  const completion = method === 'promote' ? vi.spyOn(memoryMutations, 'encryptMemory').mockImplementationOnce(async (parent, args, principal) => {
    // The promotion transaction has committed, but its history-completion pass has not begun.
    const atCommit = await db.chatRootEngineState.findMany();
    expect(atCommit).toHaveLength(2);
    for (const row of atCommit) expect(row.state).toHaveProperty('__enc');
    observedAtPromotionCommit = true;
    return originalCompletion(parent, args, principal);
  }) : null;
  let observedPid = 0;
  // This transaction occupies one pool connection before the real flip uses another.
  const inTx = <T>(fn: (tx: import('../../../generated/prisma/index.js').Prisma.TransactionClient) => Promise<T>) => db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<Array<{pid:number}>>`SELECT pg_backend_pid() AS pid`; observedPid = row.pid;
    await flip(); return fn(tx);
  }, { timeout: 30000 });
  try {
    await expect(updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'must-not-write' }), { inTx })).rejects.toMatchObject({ extensions: { code: 'CHAT_AUTHORITY_SCOPE_CHANGED' } });
  } finally { completion?.mockRestore(); }
  if (method === 'promote') expect(observedAtPromotionCommit).toBe(true);
  expect(observedPid).toBeGreaterThan(0);
  expect((await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } })).isEncrypted).toBe(true);
  const rows = await db.chatRootEngineState.findMany(); expect(rows).toHaveLength(2);
  for (const row of rows) { expect(row.state).toHaveProperty('__enc'); expect(JSON.stringify(row.state)).not.toContain('stage'); }
  expect((await raw()).data).toHaveProperty('__enc');
  expect(JSON.stringify((await raw()).data)).not.toContain('intake');
});
it('7: actual revision restore rewinds title, but myChats and the next turn retain live state', async () => {
  const { nodeMutations } = await import('../../core/api/graphql/schema/resolvers.mutation.node.js');
  const { chatQueries } = await import('../api/graphql/schema/resolvers.query.chat.js');
  await fingerprint();
  await chatMutations.updateChatTitle(null, { chatId: root.loc, title: 'Renamed' }, ctx);
  const revision = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: root.id }, orderBy: { revNo: 'asc' } });
  await updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'live-stage' }));
  await reconcile();
  // #8890: the chat's turn adopted it, and its Channel holds its root against a generic restore.
  await expect(nodeMutations.restoreNodeRevision(null, { nodeRevRef: revision.id }, ctx)).rejects.toMatchObject({ extensions: { code: 'LOC_PROTECTED' } });
  // A chat no turn has adopted yet has no Channel: there the restore runs, as #3501 pins it.
  await db.channel.deleteMany({ where: { chatRootNodeId: root.id } });
  await nodeMutations.restoreNodeRevision(null, { nodeRevRef: revision.id }, ctx);
  expect((await raw()).data).toMatchObject({ title: 'Before' });
  const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const list = await chatQueries.myChats(null, { agentRef: memory.userMemoryOfAgentId! }, ctx);
  expect(list.find((chat: {loc:string}) => chat.loc === root.loc)).toMatchObject({ title: 'Before', stageName: 'live-stage', conversationName: 'intake' });
  await updateChatRootData(db, root, enc(), d => d);
  expect((await raw()).data).toMatchObject({ title: 'Before' });
  expect((await raw()).data).not.toHaveProperty('stageName');
});

it('15: shared root lock serializes state edits; every held turn is drained even on assertion failure', async () => {
  await updateChatRootData(db, root, enc(), d => d); // seed both tables before the controlled lock wait
  let enter!: () => void, release!: () => void, secondEntered = false;
  const entered = new Promise<void>(r => { enter = r; }), gate = new Promise<void>(r => { release = r; });
  const first = withChatRootLock(db, root, enc(), async ({ chatData }) => {
    enter(); await gate; return { chatData: { ...chatData, lastOffTrackReason: 'first' }, value: null };
  });
  await entered;
  const second = withChatRootLock(db, root, enc(), async ({ chatData }) => {
    secondEntered = true; expect(chatData.lastOffTrackReason).toBe('first');
    return { chatData: { ...chatData, lastOffTrackReason: 'second' }, value: null };
  });
  // Capture rejection immediately so a mutant cannot leak an unhandled promise during the observation.
  const drained = Promise.allSettled([first, second]);
  try { await new Promise(r => setTimeout(r, 60)); expect(secondEntered).toBe(false); }
  finally { release(); await drained; }
  const results = await drained;
  for (const result of results) expect(result.status).toBe('fulfilled');
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state).toHaveProperty('lastOffTrackReason', 'second');
});
it('15: lazy strip never certifies an unrelated pending drift', async () => {
  await fingerprint(); const before = await raw();
  await db.node.update({ where: { id: root.id }, data: { name: 'unrevisioned drift' } });
  await updateChatRootData(db, root, enc(), d => ({ ...d, lastOffTrackReason: 'new' }));
  await reconcile(); expect(await raw()).toMatchObject({ revSeq: before.revSeq + 1, authoredByHuman: null });
});
it('5: a real on-behalf-of run rename records a revision without HUMAN', async () => {
  const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: memory.organizationId!, name: 'run3501', urn: `run3501:${generateId()}` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: memory.userMemoryOfAgentId! } });
  await db.agentSubscription.create({ data: { userId, agentId: memory.userMemoryOfAgentId!, activatedAt: new Date() } });
  const run = await db.appRun.create({ data: { id: generateId(), organizationId: memory.organizationId!, appId: app.id, agentId: await testRunAgentId(db, memory.organizationId!, app.id), userId, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry' } });
  await db.memory.update({ where: { id: memory.id }, data: { appId: app.id } });
  await fingerprint(); const before = await raw();
  await chatMutations.updateChatTitle(null, { chatId: root.loc, title: 'Run title' }, { ...ctx, appId: app.id, clientId: `run:${run.id}`, portalHumanUserId: undefined });
  expect(await raw()).toMatchObject({ revSeq: before.revSeq + 1, authorshipKind: null, authoredByHuman: null });
});

it('1a encrypted FIRST unchanged-mirror turn strips legacy state without ciphertext-order drift or lost stamp', async () => {
  const info = { id: root.memoryId, isEncrypted: true };
  sessionKeyCache.set(generateId(), root.memoryId, generateDataKey(), { memoryClass: 'private' });
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
  // Deliberately not the object-property order the engine overlay constructs.
  const data = { conversationName: 'intake', title: 'Before', stageName: 'first', scope: 'private', userId, goalStack: [], routeHistory: [] };
  await db.node.update({ where: { id: root.id }, data: { data: encryptNodeFields({ data }, info).data } });
  await fingerprint(); const before = await raw();
  await updateChatRootData(db, root, info, d => d);
  await reconcile(); expect((await raw()).revSeq).toBe(before.revSeq + 1);
  await fingerprint(); const stable = await raw();
  await updateChatRootData(db, root, info, d => ({ ...d, lastOffTrackReason: 'off track' }));
  await reconcile(); expect(await raw()).toMatchObject({ revSeq: stable.revSeq, authoredByHuman: userId });
});
it('11/13: conversion never nests an undecryptable existing envelope as fresh plaintext', async () => {
  const { encryptChatEngineStateWithKey } = await import('./chatRootEngineState.js');
  const row = await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: { __enc: 'tampered' } } });
  // #3575 (ruling 0225): classified, not thrown; the caller reports it. The row is still preserved byte for byte.
  expect(await db.$transaction(tx => encryptChatEngineStateWithKey(tx, root.id, generateDataKey()))).toBe('blocked');
  expect(await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).toEqual(row);
});
it('14: exact loc and id cannot substitute a root from outside the gated memory', async () => {
  const own = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const other = await db.memory.create({ data: { id: generateId(), organizationId: own.organizationId, name: 'other', urn: `engine3501:other-${generateId()}`, class: 'knowledge' } });
  await expect(updateChatRootData(db, { ...root, memoryId: other.id }, { id: other.id, isEncrypted: false }, d => d)).rejects.toMatchObject({ extensions: { code: 'CHAT_AUTHORITY_SCOPE_CHANGED' } });
  expect(await db.chatRootEngineState.count()).toBe(0);
});
it('14: unknown state keys are removed even on an otherwise unchanged locked write', async () => {
  await updateChatRootData(db, root, enc(), d => d);
  await db.chatRootEngineState.update({ where: { chatRootNodeId: root.id }, data: { state: { conversationName: 'intake', stageName: 'first', unexpected: 'drop' } } });
  await updateChatRootData(db, root, enc(), d => d);
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state).toEqual({ conversationName: 'intake', stageName: 'first' });
});
it('10: actual soft delete and retained-node restore preserve the operational row', async () => {
  const { recoveryMutations } = await import('../../core/api/graphql/schema/resolvers.recovery.js');
  await updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'live-stage' }));
  const before = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
  await chatMutations.deleteChat(null, { chatId: root.loc }, ctx);
  expect((await raw()).deletedAt).not.toBeNull();
  expect(await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).toEqual(before);
  await recoveryMutations.restoreNode(null, { nodeRef: root.id }, ctx);
  expect((await raw()).deletedAt).toBeNull();
  expect(await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).toEqual(before);
});
it('11: a plaintext cross-memory chat move still refuses, and merge relocation retains state by stable id', async () => {
  const { moveNodeSubtree } = await import('../../core/lib/nodeSubtreeMove.js');
  const { mergeMemoryGraph } = await import('../../core/controller/operations/mergeMemories.js');
  await updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'live-stage' }));
  const own = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const target = await db.memory.create({ data: { id: generateId(), organizationId: own.organizationId, name: 'target', urn: `engine3501:target-${generateId()}`, class: 'knowledge' } });
  const source = await raw();
  await expect(db.$transaction(tx => moveNodeSubtree(tx, { ownerLimitCaller: null, principal: null, source, destLoc: 'chats:moved', destMemoryId: target.id, editor: { userId } }))).rejects.toThrow('chat');
  await mergeMemoryGraph(db, { ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: root.memoryId, targetMemoryId: target.id, fields: new Set(), deleteSourceMem: false, editor: { userId } });
  expect((await raw()).memoryId).toBe(target.id);
  expect((await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state).toHaveProperty('stageName', 'live-stage');
});

it('11: encrypted clone, transfer and memory merge retain their existing typed refusals', async () => {
  const { memoryMutations } = await import('../../core/api/graphql/schema/resolvers.mutation.memory.js');
  const { memoryTransferMutations } = await import('../../core/api/graphql/schema/resolvers.mutation.memoryTransfer.js');
  const { mergeMemoryGraph } = await import('../../core/controller/operations/mergeMemories.js');
  await updateChatRootData(db, root, enc(), d => d);
  const own = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const target = await db.memory.create({ data: { id: generateId(), organizationId: own.organizationId, name: 'target', urn: `engine3501:target-${generateId()}`, class: 'knowledge' } });
  // Controlled flag fixture: these refusals must precede any attempt to copy or re-key state.
  await db.memory.update({ where: { id: root.memoryId }, data: { class: 'private', isEncrypted: true } });
  const before = await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } });
  await expect(memoryMutations.cloneMemory(null, { ref: root.memoryId, targetUrn: 'hrn:mem:example.com:synthetic-copy' }, ctx)).rejects.toMatchObject({ extensions: { code: 'ENCRYPTED_MEMORY_CLONE_UNSUPPORTED' } });
  const receivingOrg = await db.organization.create({ data: { id: generateId(), name: 'receiving', urn: `engine3501-receiving-${generateId()}` } });
  await db.orgMember.create({ data: { organizationId: receivingOrg.id, userId, role: 'ADMIN' } });
  await expect(memoryTransferMutations.transferMemoryOwnership(null, { memoryRef: root.memoryId, orgRef: receivingOrg.id, targetClass: 'knowledge' }, ctx)).rejects.toMatchObject({ extensions: { code: 'ENCRYPTED_MEMORY_TRANSFER_UNSUPPORTED' } });
  await expect(mergeMemoryGraph(db, { ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: root.memoryId, targetMemoryId: target.id, fields: new Set(), deleteSourceMem: false, editor: { userId } })).rejects.toMatchObject({ extensions: { code: 'ENCRYPTED_MEMORY_MERGE_UNSUPPORTED' } });
  expect(await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).toEqual(before);
});

it.each(['row', 'legacy', 'absent'] as const)('11: collision preserves target %s engine and cascades source without a future source seed', async kind => {
  const { mergeMemoryGraph } = await import('../../core/controller/operations/mergeMemories.js');
  await updateChatRootData(db, root, enc(), d => ({ ...d, stageName: 'source-stage' }));
  // A source chat no turn has adopted since #8890 (no Channel): its root folds onto the target's as #3501 pins it. An adopted
  // one is a Channel, and a merge refuses the collision at its address (#8892).
  await db.channel.deleteMany({ where: { chatRootNodeId: root.id } });
  const own = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const target = await db.memory.create({ data: { id: generateId(), organizationId: own.organizationId, name: 'target', urn: `engine3501:collision-${generateId()}`, class: 'knowledge' } });
  const targetData = kind === 'absent' ? { title: 'Target' } : { title: 'Target', conversationName: 'target-conversation', stageName: 'target-stage' };
  const survivor = await db.node.create({ data: { id: generateId(), memoryId: target.id, loc: root.loc, nodeType: 'record', name: 'Target', data: targetData } });
  if (kind === 'row') await db.chatRootEngineState.create({ data: { chatRootNodeId: survivor.id, state: { conversationName: 'target-conversation', stageName: 'target-live' } } });
  await mergeMemoryGraph(db, { ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: root.memoryId, targetMemoryId: target.id, fields: new Set(['DATA']), deleteSourceMem: false, editor: { userId } });
  expect(await db.chatRootEngineState.findUnique({ where: { chatRootNodeId: root.id } })).toBeNull();
  const merged = await db.node.findUniqueOrThrow({ where: { id: survivor.id } });
  if (kind === 'absent') {
    expect(await db.chatRootEngineState.findUnique({ where: { chatRootNodeId: survivor.id } })).toBeNull();
    expect(merged.data).not.toHaveProperty('stageName');
    expect(merged.data).not.toHaveProperty('conversationName');
  }
  let seen: unknown;
  await updateChatRootData(db, { id: survivor.id, memoryId: target.id, loc: survivor.loc }, { id: target.id, isEncrypted: false }, d => { seen = d.stageName; return d; });
  expect(seen).toBe(kind === 'row' ? 'target-live' : kind === 'legacy' ? 'target-stage' : undefined);
});

it('13: a migrated partial row cannot turn an invalid legacy stage into an absent stage', async () => {
  await db.node.update({ where: { id: root.id }, data: { data: { conversationName: 'intake', stageName: 42 } } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: { conversationName: 'intake' } } });
  const before = await raw();
  let called = false;
  await expect(updateChatRootData(db, root, enc(), d => { called = true; return d; })).rejects.toMatchObject({ extensions: { code: 'CHAT_STATE_INVALID' } });
  expect(called).toBe(false); expect(await raw()).toEqual(before);
});

it('security: malformed listed roots do not suppress a healthy chat on either list surface', async () => {
  const { chatQueries } = await import('../api/graphql/schema/resolvers.query.chat.js');
  const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const bad = await db.node.create({ data: { id: generateId(), memoryId: root.memoryId, loc: 'chats:bad', name: 'bad', nodeType: 'note', createdBy: userId, data: { stageName: 5 } } });
  const before = await db.node.findUniqueOrThrow({ where: { id: bad.id } });
  for (const result of [await chatQueries.myChats(null, { agentRef: memory.userMemoryOfAgentId! }, ctx),
    (await chatQueries.myChatsPage(null, { agentRef: memory.userMemoryOfAgentId!, limit: 20, offset: 0 }, ctx)).items]) {
    expect(result.find(r => r.id === root.id)).toMatchObject({ conversationName: 'intake', stageName: 'first' });
    expect(result.find(r => r.id === bad.id)).toMatchObject({ conversationName: null, stageName: null });
  }
  expect(await db.node.findUniqueOrThrow({ where: { id: bad.id } })).toEqual(before);
  expect(await db.chatRootEngineState.count()).toBe(0);
});
it.each([{ stageName: '\t', unknown: 'keep opaque' }, ['malformed', 'shape'], 42].map(state => ({ state })))('security: conversion preserves arbitrary plaintext state JSON $state without executing it', async ({ state }) => {
  const { encryptChatEngineStateWithKey } = await import('./chatRootEngineState.js');
  const key = generateDataKey();
  await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state } });
  await db.$transaction(tx => encryptChatEngineStateWithKey(tx, root.id, key));
  const stored = (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state;
  expect(stored).toHaveProperty('__enc');
  sessionKeyCache.set(generateId(), root.memoryId, key, { memoryClass: 'private' });
  expect(decryptNodeFields({ data: stored }, { id: root.memoryId, isEncrypted: true }).data).toEqual(state);
  expect(await db.$transaction(tx => encryptChatEngineStateWithKey(tx, root.id, key))).toBe('unchanged');
});

it('security: real encryptMemory completes past malformed engine state and encrypts later content', async () => {
  const key = generateDataKey();
  await db.memory.update({ where: { id: root.memoryId }, data: { class: 'private' } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: { stageName: '\t' } } });
  const later = await db.node.create({ data: { id: generateId(), memoryId: root.memoryId, loc: 'zz:later', name: 'later', nodeType: 'note', content: 'SYNTHETIC-LATER-CONTENT' } });
  await encryptWithSecret(null, { memoryRef: root.memoryId, dataKey: key.raw.toString('base64') }, ctx);
  const state = (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state;
  const after = await db.node.findUniqueOrThrow({ where: { id: later.id } });
  expect(state).toHaveProperty('__enc');
  expect(after.content).not.toContain('SYNTHETIC-LATER-CONTENT');
  sessionKeyCache.set(generateId(), root.memoryId, key, { memoryClass: 'private' });
  expect(decryptNodeFields({ content: after.content }, { id: root.memoryId, isEncrypted: true }).content).toBe('SYNTHETIC-LATER-CONTENT');
  expect(decryptNodeFields({ data: state }, { id: root.memoryId, isEncrypted: true }).data).toEqual({ stageName: '\t' });
  const before = await raw();
  await expect(updateChatRootData(db, root, { id: root.memoryId, isEncrypted: true }, d => d)).rejects.toMatchObject({ extensions: { code: 'CHAT_STATE_INVALID' } });
  expect(await raw()).toEqual(before);
});

it('3501: lazy seed on an unchanged encrypted turn is ciphertext at birth', async () => {
  const info = { id: root.memoryId, isEncrypted: true }, key = generateDataKey();
  sessionKeyCache.set(generateId(), root.memoryId, key, { memoryClass: 'private' });
  await db.memory.update({ where: { id: root.memoryId }, data: { isEncrypted: true } });
  await db.node.update({ where: { id: root.id }, data: { data: encryptNodeFields({ data: (await raw()).data }, info).data! } });
  await updateChatRootData(db, root, info, d => d);
  const state = (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).state;
  expect(state).toHaveProperty('__enc');
  expect(decryptNodeFields({ data: state }, info).data).toMatchObject({ stageName: 'first' });
});

/**
 * #6332 A4 (acceptance 24 and 24(c); `memoryRowsEncrypted`, issue comments 8188195945 and 8188217037): through both doors
 * a memory's saved chatbot values are sealed under its key, `user.` and `channel.` alike, and none is left readable. In the
 * `race` case a turn has taken the memory row FOR SHARE (as the store's write door does) and written its value in plaintext
 * when the flip arrives: the flip waits for it, and the pass after the flip seals it; `promote-race` is the same race at
 * the promotion door. Red on main: the rows stay plaintext.
 */
it.each(['encrypt', 'promote', 'promote-held-back', 'race', 'promote-race'])('#6332 A4: %s leaves every saved value of the memory sealed', async method => {
  const { memoryMutations } = await import('../../core/api/graphql/schema/resolvers.mutation.memory.js');
  const { withTestOperationKey } = await import('../../../shared/test/operationKey.js');
  const { isAuthenticatedDataEnvelope } = await import('../../core/lib/nodeCrypto.js');
  const { ensureChannelWithRoot } = await import('./channels.js');
  const memory = await db.memory.findUniqueOrThrow({ where: { id: root.memoryId } });
  const app = await db.app.create({ data: { id: generateId(), name: 'values6332', urn: `values6332:${generateId()}`, organizationId: memory.organizationId!, identifyUserMethod: 'SECRET', createUserPermission: 'IMPLICIT' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: memory.userMemoryOfAgentId! } });
  const { channel } = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:values', name: 'values', createdBy: userId });
  // BLIND F1 on #9777: a scratch memory is App-class, so a turn keeps its chat's values with no memory (`keptMemoryId`
  // null, chatTurnValues.ts); the promotion makes it a private memory, so those rows become kept with it and are sealed.
  const keptWith = (scope: 'APP' | 'CHANNEL') => (method.startsWith('promote') && scope === 'CHANNEL' ? null : memory.id);
  const save = (c: Pick<typeof db, 'chatbotValue'>, scope: 'APP' | 'CHANNEL', key: string) => c.chatbotValue.create({ data: {
    appId: app.id, scope, memoryId: keptWith(scope), channelId: scope === 'CHANNEL' ? channel.id : null,
    ...(keptWith(scope) === null ? { userId: null, shared: null } : { userId, shared: false }),
    key, value: { said: `plaintext-${key}` }, writtenByKind: 'AGENT',
  } });
  await save(db, 'APP', 'user-x');
  await save(db, 'CHANNEL', 'channel-user-x');
  const key = generateDataKey();
  if (method.startsWith('promote')) {
    await db.memory.update({ where: { id: memory.id }, data: { class: 'app', appId: app.id, userId: null, createdBy: null, anonymousExpiresAt: new Date(Date.now() + 86400000) } });
    const promote = () => withTestOperationKey(key.raw.toString('base64'), app.id, () => memoryMutations.linkMemoryToUser(null, { memoryRef: memory.id, externalUserId: '6332-synthetic' }, { workerCredential: null, db, appId: app.id, roles: [] } as Context));
    if (method === 'promote-held-back') {
      // Security P3 4 on #9777: a row marked sealed that does not open under the key refuses the whole promotion with the
      // content-free ENCRYPTION_INCOMPLETE, and the throw rolls everything back (the memory stays an unencrypted scratch).
      await db.chatbotValue.create({ data: {
        appId: app.id, scope: 'APP', memoryId: memory.id, userId, shared: false, key: 'forged', value: { __enc: 'not-a-ciphertext' }, isEncrypted: true, writtenByKind: 'AGENT',
      } });
      const err: any = await promote().then(() => null, (e) => e);
      expect(err?.extensions?.code).toBe('ENCRYPTION_INCOMPLETE');
      expect(JSON.stringify({ message: err.message, extensions: err.extensions })).not.toContain('not-a-ciphertext');
      const after = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
      expect([after.class, after.isEncrypted]).toEqual(['app', false]);
      const plain = await db.chatbotValue.findMany({ where: { key: { not: 'forged' } }, select: { key: true, isEncrypted: true } });
      expect(plain.map((r) => [r.key, r.isEncrypted]).sort()).toEqual([['channel-user-x', false], ['user-x', false]]);
      return;
    }
    if (method === 'promote-race') {
      // BLIND N6 on #9777 (Gemma, AT0.20109.1.76): the promotion door's race. A turn holds the memory row FOR SHARE (the
      // store's write door) and has written its value with no memory, as a turn of an App-class chat does, when the
      // promotion arrives: the promotion's FOR UPDATE waits for the turn, and its pass seals the row and keeps it with the
      // memory. Started only once the turn holds the row, so the promotion cannot take it first.
      let promoting: Promise<unknown> | null = null;
      await db.$transaction(async tx => {
        const [row] = await tx.$queryRaw<Array<{ is_encrypted: boolean }>>`SELECT is_encrypted FROM memories WHERE id = ${memory.id} FOR SHARE`;
        expect(row.is_encrypted).toBe(false);
        await save(tx, 'CHANNEL', 'racing-turn');
        promoting = promote();
        await waitForLockWaitersOfType(db, 'transactionid');
      }, { timeout: 30000 });
      await promoting;
    } else await promote();
  } else {
    await db.memory.update({ where: { id: memory.id }, data: { class: 'private' } });
    const flip = () => encryptWithSecret(null, { memoryRef: memory.id, dataKey: key.raw.toString('base64') }, ctx);
    if (method === 'encrypt') await flip();
    else {
      let flipping: Promise<unknown> | null = null;
      await db.$transaction(async tx => {
        const [row] = await tx.$queryRaw<Array<{ is_encrypted: boolean }>>`SELECT is_encrypted FROM memories WHERE id = ${memory.id} FOR SHARE`;
        expect(row.is_encrypted).toBe(false);
        await save(tx, 'CHANNEL', 'racing-turn');
        flipping = flip();
        await new Promise(resolve => setTimeout(resolve, 300));
      }, { timeout: 30000 });
      await flipping;
    }
  }
  expect((await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).isEncrypted).toBe(true);
  const rows = await db.chatbotValue.findMany({ where: { memoryId: memory.id }, select: { key: true, value: true, isEncrypted: true } });
  expect(rows).toHaveLength(method.endsWith('race') ? 3 : 2);
  for (const row of rows) {
    expect(row.isEncrypted, row.key).toBe(true);
    expect(isAuthenticatedDataEnvelope(row.value, key), row.key).toBe(true);
    expect(JSON.stringify(row.value)).not.toContain('plaintext');
  }
});
