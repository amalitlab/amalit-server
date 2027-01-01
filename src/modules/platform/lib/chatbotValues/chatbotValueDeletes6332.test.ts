/**
 * amalit-server#6332 Slice A4: the chatbot's saved values go for good with what they are kept with, through the real
 * operations (item 12, acceptance 14 and 15), and a memory encrypted later leaves none of them readable (acceptance 24,
 * the slot member `memoryRowsEncrypted` of issue comments 8188195945 and 8188217037).
 *
 * Red on main a1bec56cb7, where every delete below only sets `deletedAt` (no foreign key fires, so every row stays) and
 * `encryptMemory` asks nothing about these rows (they stay plaintext):
 *   - `deleteChat` and `deleteChannel` remove that chat's `channel.` rows only; the `app.` and `user.` rows stay, and so
 *     do another chat's; restoring the chat brings none back;
 *   - `deleteMemory` removes the rows kept with the memory and the rows of its chats, and nothing of another memory;
 *   - `deleteApp` removes every row of the App and nothing of another App;
 *   - an account deletion removes the rows of the person's Apps, the rows kept with a memory erased with the account
 *     (whoever they are about) and the rows of its chats, with the table's foreign keys made `NO ACTION` for the test
 *     (read from the schema and put back exactly), so a cascade cannot do it: the erasure fails if a row is left for its hard deletes;
 *   - `encryptMemory` seals every row kept with the memory; a row marked sealed whose envelope does not open under the
 *     key makes it answer ENCRYPTION_INCOMPLETE, with no key, value or row id in the error.
 * Guard pin (green on main, a mutant turns it red): `cloneMemory` copies no row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey, parseDataKey } from '../../../../shared/lib/crypto.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../channels.js';
import { sessionKeyCache } from '../../../core/lib/sessionKeyCache.js';
import { isAuthenticatedDataEnvelope } from '../../../core/lib/nodeCrypto.js';
import { encryptWithSecret } from '../../test/encryptMemoryWithSecret.js';
import { deleteUserAccount } from '../../../auth/controller/operations/deleteUser.js';
import { serveEveryAgent } from '../../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let org: { id: string; urn: string };
let admin: string;
let ben: string;
let app: string;
let otherApp: string;
let appMem: { id: string; urn: string };
let kb: { id: string; urn: string };

type Row = { scope: 'APP' | 'CHANNEL'; app?: string; channelId?: string; memoryId?: string; userId?: string; key: string };

/** One saved value; `userId` makes it a value about that person (unshared). */
async function value(row: Row): Promise<string> {
  return (await db.chatbotValue.create({ data: {
    appId: row.app ?? app, scope: row.scope, channelId: row.channelId ?? null, memoryId: row.memoryId ?? null,
    userId: row.userId ?? null, shared: row.userId ? false : null, key: row.key, value: { v: row.key }, writtenByKind: 'AGENT',
  } })).id;
}

const keysLeft = async () => (await db.chatbotValue.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key);

const channel = async (memoryId: string, name: string) =>
  (await ensureChannelWithRoot(db, { memoryId, loc: `chats:${name}`, name, createdBy: admin })).channel.id;

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'values', urn: `cv-${t}` } });
  admin = (await db.user.create({ data: { id: generateId(), handle: `cv-admin-${t}` } })).id;
  ben = (await db.user.create({ data: { id: generateId(), handle: `cv-ben-${t}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION' } });
  app = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Tutor', urn: `${org.urn}:tutor` } })).id;
  otherApp = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } })).id;
  for (const a of [app, otherApp]) {
    await db.appAgent.create({ data: { appId: a, agentId: agent.id } });
    await db.appMember.create({ data: { appId: a, userId: admin, role: 'admin' } });
  }
  appMem = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:tutor-shared`, name: 'shared', class: 'app', appId: app, sharedMemoryOfAgentId: agent.id },
    select: { id: true, urn: true },
  });
  kb = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:kb`, name: 'kb', class: 'knowledge', visibility: 'ORGANIZATION' },
    select: { id: true, urn: true },
  });
});

describe('#6332 A4 deleting a chat removes its channel. values only (acceptance 14)', () => {
  let ch1 = '';
  let ch2 = '';
  beforeEach(async () => {
    ch1 = await channel(appMem.id, 'one');
    ch2 = await channel(appMem.id, 'two');
    await value({ scope: 'CHANNEL', channelId: ch1, key: 'c1' });
    await value({ scope: 'CHANNEL', channelId: ch1, userId: ben, key: 'c1-ben' });
    await value({ scope: 'CHANNEL', channelId: ch2, key: 'c2' });
    await value({ scope: 'APP', key: 'app' });
    await value({ scope: 'APP', userId: ben, key: 'app-ben' });
  });

  it('deleteChannel', async () => {
    expect(await M.deleteChannel({}, { ref: ch1 }, ctx(admin))).toBe(true);
    expect(await keysLeft()).toEqual(['app', 'app-ben', 'c2']);
  });

});

describe('#6332 A4 deleteChat removes its channel. values only, and a restore brings none back (acceptance 14)', () => {
  let ann = '';
  let chatbotApp = '';
  beforeEach(async () => {
    ann = (await db.user.create({ data: { id: generateId(), handle: `cv-ann-${generateId()}` } })).id;
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: ann, role: 'ADMIN' } });
    const agent = await M.createAgent({}, { orgRef: org.id, name: 'Chat agent', visibility: 'ORGANIZATION' }, ctx(ann));
    chatbotApp = (await db.app.create({ data: { id: generateId(), name: 'Chats', urn: `${org.urn}:chats`, organizationId: org.id } })).id;
    await db.appAgent.create({ data: { appId: chatbotApp, agentId: agent.id } });
    await db.appMember.create({ data: { appId: chatbotApp, userId: ann, role: 'member' } });
    for (const row of [
      { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
      { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
      { loc: 'prompts:step', content: 'STAGE', data: {} },
    ]) await db.node.create({ data: { memoryId: agent.systemMemoryId, name: row.loc, nodeType: 'system', ...row } });
    await serveEveryAgent(db);
    await db.worker.create({ data: {
      ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: chatbotApp, agentId: agent.id, name: null, slug: generateId(), runBy: 'PLATFORM',
    } as never });
  });

  it('deleteChat', async () => {
    const agentRef = (await db.appAgent.findFirstOrThrow({ where: { appId: chatbotApp } })).agentId;
    const one = await M.startChat({}, { agentRef, conversationName: 'flow', appRef: chatbotApp, scope: 'shared' }, ctx(ann));
    const two = await M.startChat({}, { agentRef, conversationName: 'flow', appRef: chatbotApp, scope: 'shared' }, ctx(ann));
    const channelOf = async (chatId: string) => {
      const root = await db.node.findFirstOrThrow({ where: { loc: chatId, nodeType: 'record' } }); // loc-scope-ok: chat ids are unique in this fixture
      return { root: root.id, channel: (await db.channel.findUniqueOrThrow({ where: { chatRootNodeId: root.id } })).id };
    };
    const a = await channelOf(one.chatId);
    const b = await channelOf(two.chatId);
    await value({ scope: 'CHANNEL', app: chatbotApp, channelId: a.channel, key: 'c1' });
    await value({ scope: 'CHANNEL', app: chatbotApp, channelId: a.channel, userId: ann, key: 'c1-ann' });
    await value({ scope: 'CHANNEL', app: chatbotApp, channelId: b.channel, key: 'c2' });
    await value({ scope: 'APP', app: chatbotApp, key: 'app' });
    await value({ scope: 'APP', app: chatbotApp, userId: ann, key: 'app-ann' });
    expect(await M.deleteChat({}, { chatId: one.chatId }, ctx(ann))).toBe(true);
    expect(await keysLeft()).toEqual(['app', 'app-ann', 'c2']);
    const { recoveryMutations } = await import('../../../core/api/graphql/schema/resolvers.recovery.js');
    await recoveryMutations.restoreNode(null, { nodeRef: a.root }, { ...ctx(ann), roles: ['ADMIN'] } as Context);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.root } })).deletedAt).toBeNull();
    expect(await keysLeft()).toEqual(['app', 'app-ann', 'c2']);
  });
});

describe('#6332 A4 deleting a memory or an App (acceptance 14)', () => {
  it('deleteMemory removes the rows kept with it and the rows of its chats, nothing of another memory', async () => {
    const inKb = await channel(kb.id, 'kb-chat');
    const inApp = await channel(appMem.id, 'app-chat');
    await value({ scope: 'APP', memoryId: kb.id, userId: ben, key: 'kb-ben' });
    await value({ scope: 'CHANNEL', channelId: inKb, memoryId: kb.id, key: 'kb-chat' });
    // Tied to the memory only through its chat: the delete must follow the Channels, not only `memory_id`.
    await value({ scope: 'CHANNEL', channelId: inKb, key: 'kb-chat-only' });
    await value({ scope: 'CHANNEL', channelId: inApp, key: 'app-chat' });
    await value({ scope: 'APP', key: 'app' });
    // BLIND F3 on #9777: a chat of the memory tombstoned before (by a door that left its rows, or before A4 shipped) is
    // followed too, not only the Channels this delete tombstones.
    const gone = await channel(kb.id, 'kb-gone');
    await value({ scope: 'CHANNEL', channelId: gone, key: 'kb-gone-only' });
    await db.channel.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    // Security P3 1 on #9777: another memory's rows, kept with it or only through its chat, stay.
    const kb2 = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:kb2`, name: 'kb2', class: 'knowledge', visibility: 'ORGANIZATION' } });
    await value({ scope: 'APP', memoryId: kb2.id, userId: ben, key: 'kb2-ben' });
    await value({ scope: 'CHANNEL', channelId: await channel(kb2.id, 'kb2-chat'), key: 'kb2-chat-only' });
    expect(await M.deleteMemory({}, { ref: kb.urn }, ctx(admin))).toBe(true);
    expect(await keysLeft()).toEqual(['app', 'app-chat', 'kb2-ben', 'kb2-chat-only']);
  });

  it('deleteApp removes every row of the App, nothing of another App', async () => {
    const ch = await channel(appMem.id, 'gone');
    await value({ scope: 'APP', key: 'app' });
    await value({ scope: 'APP', userId: ben, key: 'app-ben' });
    await value({ scope: 'CHANNEL', channelId: ch, key: 'app-chat' });
    await value({ scope: 'APP', memoryId: kb.id, userId: ben, key: 'app-kb' });
    await value({ scope: 'APP', app: otherApp, key: 'other' });
    expect(await M.deleteApp({}, { ref: app }, ctx(admin))).toBe(true);
    expect(await keysLeft()).toEqual(['other']);
  });
});

describe('#6332 A4 deleting an account, with no cascade to do it (acceptance 14)', () => {
  // BLIND F2 on #9777: the foreign keys are read from the schema and put back exactly as they were (pg_get_constraintdef),
  // never retyped, so the test cannot change them for a later file. The database is this run's own clone
  // (vitest.config.ts, the per-worker DATABASE_URL), so no other worker runs while they are NO ACTION.
  let original: Array<{ name: string; def: string }> = [];
  const put = (defs: Array<{ name: string; def: string }>) => db.$transaction(defs.flatMap(({ name, def }) => [
    db.$executeRawUnsafe(`ALTER TABLE chatbot_values DROP CONSTRAINT ${name}`),
    db.$executeRawUnsafe(`ALTER TABLE chatbot_values ADD CONSTRAINT ${name} ${def}`),
  ]));
  // The rows other tests left go first: with NO ACTION the next cleanDb's App delete would be refused by them.
  beforeAll(async () => {
    original = await db.$queryRaw<Array<{ name: string; def: string }>>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'chatbot_values'::regclass AND contype = 'f' ORDER BY conname`;
    expect(original.map((c) => c.name)).toEqual(['chatbot_values_app_id_fkey', 'chatbot_values_channel_id_fkey', 'chatbot_values_memory_id_fkey', 'chatbot_values_user_id_fkey']);
    await db.chatbotValue.deleteMany();
    await put(original.map(({ name, def }) => ({ name, def: def.replace(/ ON DELETE (CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION)/, '') })));
  });
  afterAll(async () => {
    await put(original);
    const now = await db.$queryRaw<Array<{ name: string; def: string }>>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'chatbot_values'::regclass AND contype = 'f' ORDER BY conname`;
    expect(now).toEqual(original);
  });

  it('removes the rows of their Apps, of a memory erased with them and of its chats, whoever they are about', async () => {
    const ana = (await db.user.create({ data: { id: generateId(), handle: `cv-ana-${generateId()}` } })).id;
    const anasApp = (await db.app.create({ data: { id: generateId(), ownerUserId: ana, name: 'Ana', urn: `ana-${generateId()}:app` } })).id;
    const anasMemory = (await db.memory.create({ data: { id: generateId(), urn: `ana-${generateId()}:mine`, name: 'mine', class: 'private', userId: ana, ownerUserId: ana } })).id;
    const anasChat = await channel(anasMemory, 'ana-chat');
    await value({ scope: 'APP', app: anasApp, userId: ben, key: 'ana-app-ben' });
    await value({ scope: 'APP', memoryId: anasMemory, userId: ben, key: 'ana-mem-ben' });
    await value({ scope: 'CHANNEL', channelId: anasChat, memoryId: anasMemory, key: 'ana-chat' });
    await value({ scope: 'CHANNEL', channelId: anasChat, key: 'ana-chat-only' });
    await value({ scope: 'APP', userId: ana, key: 'about-ana' });
    await value({ scope: 'APP', userId: ben, key: 'ben' });
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    expect(await keysLeft()).toEqual(['ben']);
  });
});

describe('#6332 A4 cloning a memory copies no row (acceptance 15, guard)', () => {
  it('cloneMemory', async () => {
    const ch = await channel(kb.id, 'kb-chat');
    await value({ scope: 'CHANNEL', channelId: ch, memoryId: kb.id, key: 'kb-chat' });
    await value({ scope: 'APP', memoryId: kb.id, userId: ben, key: 'kb-app' });
    await M.cloneMemory({}, { ref: kb.id, targetUrn: `${org.urn}::kb-copy` }, ctx(admin));
    const copy = await db.memory.findFirstOrThrow({ where: { urn: { contains: 'kb-copy' } } });
    expect(await db.channel.count({ where: { memoryId: copy.id } })).toBe(1);
    expect(await db.chatbotValue.count({ where: { OR: [{ memoryId: copy.id }, { channel: { memoryId: copy.id } }] } })).toBe(0);
    expect(await keysLeft()).toEqual(['kb-app', 'kb-chat']);
  });
});

describe('#6332 A4 a memory encrypted later leaves no value readable (acceptance 24)', () => {
  let mine: { id: string; urn: string };
  let chat = '';
  beforeEach(async () => {
    mine = await db.memory.create({
      data: { id: generateId(), urn: `${org.urn}:admins-own`, name: 'own', class: 'private', userId: admin, ownerUserId: admin },
      select: { id: true, urn: true },
    });
    chat = await channel(mine.id, 'own-chat');
    await value({ scope: 'APP', memoryId: mine.id, userId: admin, key: 'user-x' });
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: mine.id, key: 'channel-x' });
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: mine.id, userId: admin, key: 'channel-user-x' });
    await value({ scope: 'APP', key: 'elsewhere' });
  });

  it('every row kept with it is sealed under the key, and none is left readable; a row elsewhere is untouched', async () => {
    const dataKey = generateDataKey().raw.toString('base64');
    // Security P3 3 on #9777: sealing is not a write, so `updated_at` (the account merge's later-write rule) is kept.
    const writtenAt = new Map((await db.chatbotValue.findMany({ select: { key: true, updatedAt: true } })).map((r) => [r.key, r.updatedAt.getTime()]));
    await encryptWithSecret(null, { memoryRef: mine.urn, dataKey }, ctx(admin));
    const key = parseDataKey(dataKey);
    const rows = await db.chatbotValue.findMany({ where: { memoryId: mine.id }, select: { key: true, value: true, isEncrypted: true, updatedAt: true } });
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.updatedAt.getTime(), row.key).toBe(writtenAt.get(row.key));
      expect(row.isEncrypted, row.key).toBe(true);
      expect(isAuthenticatedDataEnvelope(row.value, key), row.key).toBe(true);
      expect(JSON.stringify(row.value)).not.toContain(row.key);
    }
    const elsewhere = await db.chatbotValue.findFirstOrThrow({ where: { key: 'elsewhere' } });
    expect([elsewhere.isEncrypted, elsewhere.value]).toEqual([false, { v: 'elsewhere' }]);
  });

  // BLIND F1 on #9777 (dc6fb8f3): a row is sealed under the key of the memory it is kept with (`memory_id`), never under
  // the key of the memory its chat sits in. A Channel moved by a memory merge keeps rows kept with the memory it left
  // (item 13, QAOG, held out): sealing such a row under the chat's memory would hide it from its own memory's key, and
  // that memory's encryption would then hold it back for good.
  it('a row of a chat in this memory but kept with another is left for that memory, which then seals it', async () => {
    const theirs = await db.memory.create({
      data: { id: generateId(), urn: `${org.urn}:bens-own`, name: 'bens', class: 'private', userId: ben, ownerUserId: ben },
      select: { id: true, urn: true },
    });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: ben, role: 'READER' } });
    await value({ scope: 'CHANNEL', channelId: chat, memoryId: theirs.id, key: 'straddle' });
    await encryptWithSecret(null, { memoryRef: mine.urn, dataKey: generateDataKey().raw.toString('base64') }, ctx(admin));
    const left = await db.chatbotValue.findFirstOrThrow({ where: { key: 'straddle' } });
    expect([left.isEncrypted, left.value]).toEqual([false, { v: 'straddle' }]);
    const theirKey = generateDataKey().raw.toString('base64');
    await encryptWithSecret(null, { memoryRef: theirs.urn, dataKey: theirKey }, ctx(ben));
    const sealed = await db.chatbotValue.findFirstOrThrow({ where: { key: 'straddle' } });
    expect(sealed.isEncrypted).toBe(true);
    expect(isAuthenticatedDataEnvelope(sealed.value, parseDataKey(theirKey))).toBe(true);
  });

  // BLIND F4 on #9777: every JSON shape a value can take is sealed as an envelope and opens to itself, so a row marked
  // sealed always holds one. A JSON null left as it is but marked sealed would be held back by every later pass (the
  // retry after an ENCRYPTION_INCOMPLETE), and a plaintext that only looks like an envelope is sealed like any other.
  it('a string, a number, an array, a JSON null and an envelope-shaped plaintext are sealed, open to themselves, and a second pass holds none back', async () => {
    const { Prisma } = await import('../../../../generated/prisma/index.js');
    const { decryptNodeFieldsWithKey } = await import('../../../core/lib/nodeCrypto.js');
    const { sealChatbotValuesOfMemory } = await import('./store.js');
    const shapes: Array<[string, unknown]> = [
      ['a-string', 'plain words'], ['a-number', 42], ['an-array', [1, 'two', { three: 3 }]], ['a-null', null], ['looks-sealed', { __enc: 'plain-looking' }],
    ];
    for (const [key, v] of shapes) {
      await db.chatbotValue.create({ data: {
        appId: app, scope: 'APP', memoryId: mine.id, userId: admin, shared: false, key, value: v === null ? Prisma.JsonNull : v as never, writtenByKind: 'AGENT',
      } });
    }
    const dataKey = generateDataKey().raw.toString('base64');
    await encryptWithSecret(null, { memoryRef: mine.urn, dataKey }, ctx(admin));
    const key = parseDataKey(dataKey);
    for (const [k, v] of shapes) {
      const row = await db.chatbotValue.findFirstOrThrow({ where: { key: k } });
      expect(row.isEncrypted, k).toBe(true);
      expect(isAuthenticatedDataEnvelope(row.value, key), k).toBe(true);
      expect(decryptNodeFieldsWithKey({ data: row.value }, key).data, k).toEqual(v);
    }
    expect(await db.$transaction((tx) => sealChatbotValuesOfMemory(tx, { memoryId: mine.id, key }))).toBe(0);
  });

  // BLIND N1 on #9777 (73a23ffc): a chat's row with no memory becomes kept with the memory as it is sealed. A person's
  // chat row keeps its person and share setting, and every place rule still holds (the row is read back as it now is).
  it("a person's chat row with no memory becomes kept with the memory, sealed, its person and share setting kept", async () => {
    await value({ scope: 'CHANNEL', channelId: chat, userId: admin, key: 'adopted-admin' });
    const dataKey = generateDataKey().raw.toString('base64');
    await encryptWithSecret(null, { memoryRef: mine.urn, dataKey }, ctx(admin));
    const row = await db.chatbotValue.findFirstOrThrow({ where: { key: 'adopted-admin' } });
    expect([row.memoryId, row.channelId, row.userId, row.shared, row.scope, row.isEncrypted]).toEqual([mine.id, chat, admin, false, 'CHANNEL', true]);
    expect(isAuthenticatedDataEnvelope(row.value, parseDataKey(dataKey))).toBe(true);
  });

  // BLIND N1 / security P3 1 on #9777 (73a23ffc): the same place both with no memory and kept with the memory cannot arise
  // (only the promotion takes a memory out of the App class, and it seals in the same transaction; a transfer refuses an
  // App-class memory). If it did, adopting the row would hit the place index and the raw error would name the row's
  // place, and every retry would fail the same way. The store's own rule settles it instead (D-2026-12-13-001: the later
  // write wins), through the real door, whichever of the two is the later one.
  it.each(['kept', 'scratch'])('a forged pair of one place with and without the memory: the later write (%s) is kept and sealed, the other goes', async (later) => {
    const kept = await value({ scope: 'CHANNEL', channelId: chat, memoryId: mine.id, key: 'twice' });
    const scratch = await value({ scope: 'CHANNEL', channelId: chat, key: 'twice' });
    const [older, newer] = later === 'kept' ? [scratch, kept] : [kept, scratch];
    await db.$executeRaw`UPDATE chatbot_values SET updated_at = (now() AT TIME ZONE 'UTC') - interval '1 day' WHERE id = ${older}`;
    const dataKey = generateDataKey().raw.toString('base64');
    await encryptWithSecret(null, { memoryRef: mine.urn, dataKey }, ctx(admin));
    const rows = await db.chatbotValue.findMany({ where: { key: 'twice' } });
    expect(rows.map((r) => [r.id, r.memoryId, r.isEncrypted])).toEqual([[newer, mine.id, true]]);
    expect(isAuthenticatedDataEnvelope(rows[0].value, parseDataKey(dataKey))).toBe(true);
  });

  // #6332 A5 (SECURITY F1 at 8f9ea511 on #9777): a tie keeps the row already kept with the memory, so a write that cannot
  // be ordered never moves a value out of the place the memory keeps. The settling line names the memory and the count, and
  // nothing else (SECURITY F2): never the place, the key or a value.
  it('a forged pair written at the same instant keeps the row already kept with the memory; the line says only the memory and the count', async () => {
    const { log } = await import('../../../../shared/lib/log/index.js');
    const { vi } = await import('vitest');
    const kept = await value({ scope: 'CHANNEL', channelId: chat, memoryId: mine.id, key: 'tied' });
    const scratch = await value({ scope: 'CHANNEL', channelId: chat, key: 'tied' });
    await db.$executeRaw`UPDATE chatbot_values SET updated_at = TIMESTAMP '2026-12-01 10:00:00' WHERE id IN (${kept}, ${scratch})`;
    const warned = vi.spyOn(log, 'warn');
    try {
      await encryptWithSecret(null, { memoryRef: mine.urn, dataKey: generateDataKey().raw.toString('base64') }, ctx(admin));
      expect((await db.chatbotValue.findMany({ where: { key: 'tied' } })).map((r) => [r.id, r.memoryId])).toEqual([[kept, mine.id]]);
      const lines = warned.mock.calls.filter(([fields]) => (fields as { event?: string })?.event === 'chatbot_values.seal_twins_settled');
      expect(lines.map(([fields]) => fields)).toEqual([{ event: 'chatbot_values.seal_twins_settled', memoryId: mine.id, settled: 1 }]);
    } finally {
      warned.mockRestore();
    }
  });

  // #6332 A5 (SECURITY F3 at 8f9ea511 on #9777): two items of one list are two places, told apart by their item key. A
  // kept item and a scratch item of the same list are no pair: both stay, and the scratch one becomes kept with the memory.
  it('two items of one list, one kept and one not, are both kept and sealed', async () => {
    const item = async (itemKey: string, memoryId: string | null) => (await db.chatbotValue.create({ data: {
      appId: app, scope: 'CHANNEL', channelId: chat, memoryId, shared: null, key: 'goals', itemKey, shape: 'LIST_ITEM', value: { v: itemKey }, writtenByKind: 'AGENT',
    } })).id;
    const first = await item('first', mine.id);
    const second = await item('second', null);
    await encryptWithSecret(null, { memoryRef: mine.urn, dataKey: generateDataKey().raw.toString('base64') }, ctx(admin));
    const rows = await db.chatbotValue.findMany({ where: { key: 'goals' }, orderBy: { itemKey: 'asc' } });
    expect(rows.map((r) => [r.id, r.itemKey, r.memoryId, r.isEncrypted])).toEqual([[first, 'first', mine.id, true], [second, 'second', mine.id, true]]);
  });

  // BLIND N2 on #9777: the turn's write door seals as the rows pass does, so a JSON null written after the flip is an
  // envelope too and no later pass holds it back.
  it("the turn's write door seals every shape as the rows pass does, a JSON null included", async () => {
    const { chatbotValueSealingFor } = await import('../chatTurnValues.js');
    const { decryptNodeFieldsWithKey } = await import('../../../core/lib/nodeCrypto.js');
    const key = generateDataKey();
    sessionKeyCache.set(generateId(), mine.id, key, { memoryClass: 'private' });
    const sealing = chatbotValueSealingFor(mine.id);
    if (sealing === 'locked') throw new Error('the key is open in this process');
    for (const v of [null, 'words', 7, [1, 2], { __enc: 'plain-looking' }]) {
      const stored = sealing.seal(v);
      expect(isAuthenticatedDataEnvelope(stored, key), JSON.stringify(v)).toBe(true);
      expect(decryptNodeFieldsWithKey({ data: stored }, key).data).toEqual(v);
      expect(sealing.open(stored)).toEqual(v);
    }
  });

  it('a row marked sealed that does not open under the key: ENCRYPTION_INCOMPLETE, with no key, value or row id', async () => {
    const { log } = await import('../../../../shared/lib/log/index.js');
    const { vi } = await import('vitest');
    const bad = await db.chatbotValue.create({ data: {
      appId: app, scope: 'APP', memoryId: mine.id, userId: admin, shared: false, key: 'forged', value: { __enc: 'not-a-ciphertext' }, isEncrypted: true, writtenByKind: 'AGENT',
    } });
    // BLIND M4 on #9777: restored whatever an assertion throws, so the spy never reaches a later test.
    const warned = vi.spyOn(log, 'warn');
    try {
      const err: any = await encryptWithSecret(null, { memoryRef: mine.urn, dataKey: generateDataKey().raw.toString('base64') }, ctx(admin)).then(() => null, (e) => e);
      expect(err?.extensions?.code).toBe('ENCRYPTION_INCOMPLETE');
      const said = JSON.stringify({ message: err.message, extensions: err.extensions });
      for (const secret of [bad.id, 'forged', 'not-a-ciphertext', 'user-x']) expect(said).not.toContain(secret);
      // Security P3 3 on #9777: the operator's line names the memory and the count, and nothing else.
      const line = warned.mock.calls.find(([fields]) => (fields as { event?: string })?.event === 'chatbot_values.seal_held_back');
      expect(line?.[0]).toEqual({ event: 'chatbot_values.seal_held_back', memoryId: mine.id, heldBack: 1 });
    } finally {
      warned.mockRestore();
    }
  });
});
