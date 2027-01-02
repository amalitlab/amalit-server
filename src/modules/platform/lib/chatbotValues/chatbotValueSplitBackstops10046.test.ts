/**
 * amalit-server#10046 slice 2 (TEST ONLY): one pin per backstop of the store's `moveChatbotValuesOfSplitChat` (#6332 A6), direct calls in one
 * transaction. The offline App-member split's preview refuses each of these cases first; the store refuses again so that a gap in the preview
 * never writes. Each test names the mutant under which it is red:
 *  - F3/F6 `SPLIT_DESTINATION_KEY_REQUIRED`: drop the check (an encrypted destination without a key would be sealed with `key!`, or written plain);
 *    move it after the row query (#10102: the query-spy test is red).
 *  - F3/F6 same-memory early return: drop the `fromMemoryId === toMemoryId` line (the rows would be re-sealed and re-stamped in place).
 *  - F6 `SPLIT_CHATBOT_VALUE_UNREADABLE`: drop the source-key or envelope check (a row that does not open would be moved or re-sealed as garbage).
 *  - F4/F2 `SPLIT_DESTINATION_DOWNGRADE`: drop the guard (a sealed row would be opened and written plaintext) or move it after the loop's first write.
 *  - F1 `SPLIT_CHATBOT_VALUE_PLACE_TAKEN`: drop the 23505 mapping (the driver's error, which names the key columns, would escape).
 *  - F3/P3-1/F2 `SPLIT_CHATBOT_VALUE_APP_CONFLICT`: drop the check (a third App's row would be moved and stamped with the mapped App).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey, type EncryptionKey } from '../../../../shared/lib/crypto.js';
import { moveChatbotValuesOfSplitChat, sealChatbotValue } from './store.js';

let a: string, b: string, c: string, from: string, to: string, channelId: string, owner: string;

beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { githubId: Math.floor(Math.random() * 10000000), githubUsername: generateId(), handle: `u-${generateId()}` } });
  owner = user.id;
  const org = await db.organization.create({ data: { name: 'Backstops', urn: `bs-${generateId()}.example` } });
  const app = async (n: string) => (await db.app.create({ data: { name: n, urn: `${org.urn}:${n}`, organizationId: org.id } })).id;
  a = await app('a'); b = await app('b'); c = await app('c');
  const memory = async (n: string) => (await db.memory.create({ data: { name: n, urn: `${org.urn}:${n}`, class: 'knowledge', organizationId: org.id, createdBy: owner } })).id;
  from = await memory('from'); to = await memory('to');
  const root = (await db.node.create({ data: { memoryId: from, loc: 'chat:c', name: 'chat', nodeType: 'chat', data: {}, createdBy: owner } })).id;
  channelId = (await db.channel.create({ data: { memoryId: from, loc: 'chat:c', name: 'c', chatRootNodeId: root, createdBy: owner } })).id;
});

/** A value row of the chat kept with `memoryId` (default the source), of `appId` (default the source's App). */
async function seed(id: string, jsonText: string, over: { encrypted?: boolean; key?: string; appId?: string; memoryId?: string } = {}) {
  await db.$executeRaw`INSERT INTO chatbot_values (id, app_id, scope, channel_id, memory_id, key, shape, value, is_encrypted, written_by_kind, updated_at)
    VALUES (${id}, ${over.appId ?? a}, 'CHANNEL', ${channelId}, ${over.memoryId ?? from}, ${over.key ?? `k-${id}`}, 'SINGLE'::"ChatbotValueShape", ${jsonText}::jsonb,
      ${over.encrypted ?? false}, 'AGENT', '2026-12-01T10:00:00.000'::timestamp(3))`;
}
/** Every row of the table as the database has it, so "nothing moved" is judged on all columns of all rows. */
const snapshot = () => db.$queryRaw<Array<Record<string, unknown>>>`SELECT to_jsonb(cv) AS row FROM chatbot_values cv ORDER BY id`;
const store = (
  over: { fromMemoryId?: string; sourceKey?: EncryptionKey; destination?: { isEncrypted: boolean; key?: EncryptionKey } } = {},
) =>
  db.$transaction((tx) => moveChatbotValuesOfSplitChat(tx, {
    channelId, fromMemoryId: over.fromMemoryId ?? from, toMemoryId: to, sourceKey: over.sourceKey,
    destination: over.destination ?? { isEncrypted: false }, app: { from: a, to: b },
  }));

describe('#10046 slice 2: the store refuses what the split\'s preview already refused', () => {
  it('SPLIT_DESTINATION_KEY_REQUIRED: an encrypted destination without its key is refused and nothing moves (F3/F6)', async () => {
    await seed('row-1', '"plain"');
    const before = await snapshot();
    await expect(store({ destination: { isEncrypted: true } })).rejects.toThrow('SPLIT_DESTINATION_KEY_REQUIRED');
    expect(await snapshot()).toEqual(before);
  });

  it('SPLIT_DESTINATION_KEY_REQUIRED needs no row: it is the answer even with no row of the chat to move', async () => {
    await expect(store({ destination: { isEncrypted: true } })).rejects.toThrow('SPLIT_DESTINATION_KEY_REQUIRED');
  });

  it('SPLIT_DESTINATION_KEY_REQUIRED is judged before the rows are read: the transaction is never queried (#10102, #10084 F2)', async () => {
    // A transaction that fails the test when touched: the throw moved after the `SELECT … FOR UPDATE` (or after any write) would call it.
    const touched: string[] = [];
    const tx = new Proxy({}, { get: (_t, name) => (..._args: unknown[]) => { touched.push(String(name)); return Promise.reject(new Error(`the transaction was used: ${String(name)}`)); } });
    await seed('row-1', '"plain"'); // a row is there to be read, so a refusal that came after the query would have had one to find
    await expect(moveChatbotValuesOfSplitChat(tx as never, { channelId, fromMemoryId: from, toMemoryId: to, destination: { isEncrypted: true }, app: { from: a, to: b } }))
      .rejects.toThrow('SPLIT_DESTINATION_KEY_REQUIRED');
    expect(touched).toEqual([]);
  });

  it('the same-memory early return: nothing is read, re-sealed or re-stamped, even given a destination that would refuse', async () => {
    const src = generateDataKey();
    await seed('row-plain', '"plain"');
    await seed('row-sealed', JSON.stringify(sealChatbotValue('sealed', src)), { encrypted: true });
    await seed('row-other-app', '"c\'s"', { appId: c });
    const before = await snapshot();
    // Not moved: a plaintext destination would refuse the sealed row (DOWNGRADE) and the third App's row (APP_CONFLICT) if the rows were judged.
    expect(await db.$transaction((tx) => moveChatbotValuesOfSplitChat(tx, {
      channelId, fromMemoryId: from, toMemoryId: from, sourceKey: src, destination: { isEncrypted: false }, app: { from: a, to: b },
    }))).toEqual({ moved: 0 });
    expect(await snapshot()).toEqual(before);
  });

  it('SPLIT_CHATBOT_VALUE_UNREADABLE: a sealed row that does not open under the source key is refused, and nothing moves (F6)', async () => {
    const src = generateDataKey(); const other = generateDataKey(); const dst = generateDataKey();
    await seed('row-a-plain', '"plain first"');
    await seed('row-z-sealed', JSON.stringify(sealChatbotValue('sealed under another key', other)), { encrypted: true });
    const before = await snapshot();
    await expect(store({ sourceKey: src, destination: { isEncrypted: true, key: dst } })).rejects.toThrow('SPLIT_CHATBOT_VALUE_UNREADABLE');
    expect(await snapshot()).toEqual(before); // the plaintext row before it was rolled back with the transaction
  });

  it('SPLIT_CHATBOT_VALUE_UNREADABLE: with no source key a sealed row is unreadable, whatever it holds', async () => {
    const src = generateDataKey(); const dst = generateDataKey();
    await seed('row-sealed', JSON.stringify(sealChatbotValue('sealed', src)), { encrypted: true });
    await expect(store({ destination: { isEncrypted: true, key: dst } })).rejects.toThrow('SPLIT_CHATBOT_VALUE_UNREADABLE');
  });

  it('SPLIT_CHATBOT_VALUE_UNREADABLE: a row marked sealed whose value is no envelope is unreadable, not moved as it is', async () => {
    const src = generateDataKey(); const dst = generateDataKey();
    await seed('row-liar', '"not an envelope"', { encrypted: true });
    const before = await snapshot();
    await expect(store({ sourceKey: src, destination: { isEncrypted: true, key: dst } })).rejects.toThrow('SPLIT_CHATBOT_VALUE_UNREADABLE');
    expect(await snapshot()).toEqual(before);
  });

  it('SPLIT_DESTINATION_DOWNGRADE: a sealed row never lands in a plaintext destination, judged before the first write (F4, F2)', async () => {
    const src = generateDataKey();
    await seed('row-a-plain', '"plain first"'); // id order: written first, if the guard were in the loop
    await seed('row-z-sealed', JSON.stringify(sealChatbotValue('sealed last', src)), { encrypted: true });
    const before = await snapshot();
    const seen = await db.$transaction(async (tx) => {
      const err = await moveChatbotValuesOfSplitChat(tx, { channelId, fromMemoryId: from, toMemoryId: to, sourceKey: src, destination: { isEncrypted: false }, app: { from: a, to: b } })
        .then(() => null, (e: Error) => e);
      // Read in the SAME transaction: a guard that ran after the first write would show the plaintext row already moved.
      const first = await tx.chatbotValue.findUniqueOrThrow({ where: { id: 'row-a-plain' }, select: { memoryId: true, appId: true } });
      return { message: err?.message, first };
    });
    expect(seen.message).toBe('SPLIT_DESTINATION_DOWNGRADE');
    expect(seen.first).toEqual({ memoryId: from, appId: a });
    expect(await snapshot()).toEqual(before);
  });

  it('SPLIT_DESTINATION_DOWNGRADE is refused whether or not the source key is given (the flag, not the key, decides)', async () => {
    const src = generateDataKey();
    await seed('row-sealed', JSON.stringify(sealChatbotValue('sealed', src)), { encrypted: true });
    await expect(store({ destination: { isEncrypted: false } })).rejects.toThrow('SPLIT_DESTINATION_DOWNGRADE');
  });
});

describe('#10046 slice 2: the place index and the App fence', () => {
  it('SPLIT_CHATBOT_VALUE_PLACE_TAKEN: a row of the chat already at the destination place maps the 23505 to a code that names no column (F1)', async () => {
    await seed('row-1', '"moving"', { key: 'goal' });
    await seed('row-2', '"moving too"', { key: 'other' });
    // The chat's row kept with the destination memory, of the mapped App, at the same place the first row would take: the preview refuses this
    // (CHATBOT_VALUE_DESTINATION_OCCUPIED); here the preview is skipped, so the index is the only thing left.
    await seed('row-occupant', '"already there"', { key: 'goal', appId: b, memoryId: to });
    const before = await snapshot();
    const err = await store().then(() => null, (e: Error) => e);
    expect(err?.message).toBe('SPLIT_CHATBOT_VALUE_PLACE_TAKEN');
    expect(err?.message).not.toMatch(/uq_chatbot_values_place|app_id|channel_id|memory_id|key/); // the driver's detail names the key columns
    expect(await snapshot()).toEqual(before); // rolled back whole, the row that could move included
  });

  it('SPLIT_CHATBOT_VALUE_PLACE_TAKEN: an error that is not the place index is not turned into it', async () => {
    // A destination memory that does not exist is a foreign-key error (23503), not a 23505: it must come out as itself, so a real fault is never reported as an occupied place.
    await seed('row-1', '"moving"');
    const err = await db.$transaction(async (tx) => {
      return moveChatbotValuesOfSplitChat(tx, { channelId, fromMemoryId: from, toMemoryId: 'no-such-memory', destination: { isEncrypted: false }, app: { from: a, to: b } })
        .then(() => null, (e: Error) => e);
    });
    expect(err).not.toBeNull();
    expect(err?.message).not.toBe('SPLIT_CHATBOT_VALUE_PLACE_TAKEN');
  });

  it('SPLIT_CHATBOT_VALUE_APP_CONFLICT: a direct store call with a third App\'s row is refused and NOTHING moves (F3, P3-1, F2)', async () => {
    await seed('row-a-own', '"the source App\'s"');
    await seed('row-z-third', '"a third App\'s"', { appId: c });
    const before = await snapshot();
    const seen = await db.$transaction(async (tx) => {
      const err = await moveChatbotValuesOfSplitChat(tx, { channelId, fromMemoryId: from, toMemoryId: to, destination: { isEncrypted: false }, app: { from: a, to: b } })
        .then(() => null, (e: Error) => e);
      // Read in the same transaction: the source App's own row, first in id order, was not moved before the refusal.
      const rows = await tx.chatbotValue.findMany({ orderBy: { id: 'asc' }, select: { id: true, memoryId: true, appId: true } });
      return { message: err?.message, rows };
    });
    expect(seen.message).toBe('SPLIT_CHATBOT_VALUE_APP_CONFLICT');
    expect(seen.rows).toEqual([{ id: 'row-a-own', memoryId: from, appId: a }, { id: 'row-z-third', memoryId: from, appId: c }]);
    expect(await snapshot()).toEqual(before);
  });

  it('SPLIT_CHATBOT_VALUE_APP_CONFLICT: the App is judged before the seal, so an encrypted move refuses the same way and nothing is re-sealed', async () => {
    const src = generateDataKey(); const dst = generateDataKey();
    await seed('row-a-sealed', JSON.stringify(sealChatbotValue('mine', src)), { encrypted: true });
    await seed('row-z-third', '"a third App\'s"', { appId: c });
    const before = await snapshot();
    await expect(store({ sourceKey: src, destination: { isEncrypted: true, key: dst } })).rejects.toThrow('SPLIT_CHATBOT_VALUE_APP_CONFLICT');
    expect(await snapshot()).toEqual(before);
  });
});
