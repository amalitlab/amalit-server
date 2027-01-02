/**
 * amalit-server#10046 slice 1 (F7 of AT0.20109.1.90; the value move of the offline App-member split, #6332 A6): a plaintext row moving to a
 * plaintext destination changes its place (`memory_id`) and its App (`app_id`) and nothing else: the stored JSON is left byte for byte, not
 * rewritten through `JSON.stringify` and `::jsonb` (a number such as `1.50` or one past a double's range would come back changed). An encrypted
 * row still goes through the re-seal; a sealed row never lands in plaintext, and that is judged on every row before the first write. The branch
 * is the row's own `is_encrypted` and the destination, never what the value looks like. Direct calls of the store's move, in one transaction.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey, type EncryptionKey } from '../../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey } from '../../../core/lib/nodeCrypto.js';
import { moveChatbotValuesOfSplitChat, sealChatbotValue } from './store.js';

let a: string, b: string, from: string, to: string, channelId: string, owner: string;

beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { githubId: Math.floor(Math.random() * 10000000), githubUsername: generateId(), handle: `u-${generateId()}` } });
  owner = user.id;
  const org = await db.organization.create({ data: { name: 'Move', urn: `mv-${generateId()}.example` } });
  const app = async (n: string) => (await db.app.create({ data: { name: n, urn: `${org.urn}:${n}`, organizationId: org.id } })).id;
  a = await app('a'); b = await app('b');
  const memory = async (n: string) => (await db.memory.create({ data: { name: n, urn: `${org.urn}:${n}`, class: 'knowledge', organizationId: org.id, createdBy: owner } })).id;
  from = await memory('from'); to = await memory('to');
  const root = (await db.node.create({ data: { memoryId: from, loc: 'chat:c', name: 'chat', nodeType: 'chat', data: {}, createdBy: owner } })).id;
  channelId = (await db.channel.create({ data: { memoryId: from, loc: 'chat:c', name: 'c', chatRootNodeId: root, createdBy: owner } })).id;
});

/** A value row of the chat, its JSON given as raw text (so `1.50` and the like are stored as written). */
async function seed(id: string, jsonText: string, over: { encrypted?: boolean; key?: string; shape?: 'SINGLE' | 'LOG'; logNextSeq?: number | null } = {}) {
  await db.$executeRaw`INSERT INTO chatbot_values (id, app_id, scope, channel_id, memory_id, key, shape, value, is_encrypted, log_next_seq, written_by_kind, updated_at)
    VALUES (${id}, ${a}, 'CHANNEL', ${channelId}, ${from}, ${over.key ?? `k-${id}`}, ${over.shape ?? 'SINGLE'}::"ChatbotValueShape", ${jsonText}::jsonb,
      ${over.encrypted ?? false}, ${over.logNextSeq ?? null}, 'AGENT', '2026-12-01T10:00:00.000'::timestamp(3))`;
}
/** The row as the database has it: the raw JSON text and every column, so a move is judged on all of them. */
const raw = async (id: string) => {
  const [r] = await db.$queryRaw<Array<{ value_text: string; row: Record<string, unknown> }>>`
    SELECT value::text AS value_text, to_jsonb(cv) - 'memory_id' - 'app_id' AS row FROM chatbot_values cv WHERE id = ${id}`;
  return r!;
};
const place = async (id: string) => (await db.chatbotValue.findUniqueOrThrow({ where: { id } }));
const move = (dest: { isEncrypted: boolean; key?: EncryptionKey }, sourceKey?: EncryptionKey) =>
  db.$transaction((tx) => moveChatbotValuesOfSplitChat(tx, { channelId, fromMemoryId: from, toMemoryId: to, sourceKey, destination: dest, app: { from: a, to: b } }));
const open = (stored: unknown, key: EncryptionKey) => decryptNodeFieldsWithKey({ data: stored as never }, key).data;

const VALUES: Array<[string, string]> = [
  ['a string', '"gardening"'],
  ['a number that a round trip through JSON would change', '1.50'],
  ['a number past a double', '12345678901234567890.123456789'],
  ['null', 'null'],
  ['an object', '{"text": "grow tomatoes", "n": 1.0, "list": [1.10, null]}'],
  ['non-ASCII text', '"Gr\u00fc\u00dfe \u00e9\u00e8 \u65e5\u672c\u8a9e \ud83c\udf45"'],
];

describe('#10046 slice 1: a plaintext-to-plaintext move leaves the stored value as it is', () => {
  it.each(VALUES)('%s: the raw column and every other column are equal after the move; the place and the App are the destination\'s', async (_name, json) => {
    await seed('row-1', json);
    const before = await raw('row-1');
    expect(await move({ isEncrypted: false })).toEqual({ moved: 1 });
    const after = await raw('row-1');
    expect(after.value_text).toBe(before.value_text);
    expect(after.row).toEqual(before.row); // updated_at, log_next_seq, is_encrypted, shape and the rest as they were
    expect(await place('row-1')).toMatchObject({ memoryId: to, appId: b, isEncrypted: false });
  });

  it('a log row keeps its log_next_seq and its entries', async () => {
    await seed('row-log', '{"entries": [{"seq": 1, "at": "2026-12-01T10:00:00.000Z", "value": 2.50}]}', { shape: 'LOG', logNextSeq: 2 });
    const before = await raw('row-log');
    await move({ isEncrypted: false });
    expect(await raw('row-log')).toEqual(before);
    expect((await place('row-log')).logNextSeq).toBe(2);
  });

  it('every row of the chat moves, one of another memory (a third one\'s) stays', async () => {
    const { organizationId } = await db.memory.findUniqueOrThrow({ where: { id: from }, select: { organizationId: true } });
    const third = (await db.memory.create({ data: { name: 'third', urn: `third-${generateId()}.example`, class: 'knowledge', organizationId, createdBy: owner } })).id;
    await seed('row-1', '"one"'); await seed('row-2', '2');
    await seed('row-3', '"third"');
    await db.$executeRaw`UPDATE chatbot_values SET memory_id = ${third} WHERE id = 'row-3'`;
    expect(await move({ isEncrypted: false })).toEqual({ moved: 2 });
    expect((await place('row-3')).memoryId).toBe(third);
    expect([(await place('row-1')).memoryId, (await place('row-2')).memoryId]).toEqual([to, to]);
  });
});

describe('#10046 slice 1: the other branches are as they were', () => {
  it('an encrypted row to an encrypted destination is opened under the source key and sealed under the destination\'s', async () => {
    const src = generateDataKey(); const dst = generateDataKey();
    const sealed = sealChatbotValue({ text: 'grow tomatoes' }, src);
    await seed('row-enc', JSON.stringify(sealed), { encrypted: true });
    expect(await move({ isEncrypted: true, key: dst }, src)).toEqual({ moved: 1 });
    const row = await place('row-enc');
    expect(row).toMatchObject({ memoryId: to, appId: b, isEncrypted: true });
    expect(open(row.value, dst)).toEqual({ text: 'grow tomatoes' });
    expect(() => open(row.value, src)).toThrow();
  });

  it('a plaintext row to an encrypted destination is sealed under the destination\'s key', async () => {
    const dst = generateDataKey();
    await seed('row-1', '"gardening"');
    await move({ isEncrypted: true, key: dst });
    const row = await place('row-1');
    expect(row.isEncrypted).toBe(true);
    expect(open(row.value, dst)).toBe('gardening');
  });

  it('an encrypted row to a plaintext destination is refused before ANY row is written, and the refusal is the same whichever row is sealed', async () => {
    const src = generateDataKey();
    await seed('row-a-plain', '"plain first"');
    await seed('row-z-sealed', JSON.stringify(sealChatbotValue('sealed last', src)), { encrypted: true });
    const seen = await db.$transaction(async (tx) => {
      const err = await moveChatbotValuesOfSplitChat(tx, { channelId, fromMemoryId: from, toMemoryId: to, sourceKey: src, destination: { isEncrypted: false }, app: { from: a, to: b } })
        .then(() => null, (e: Error) => e);
      // Read INSIDE the same transaction, after the refusal: the plaintext row before the sealed one (id order) was not moved first.
      const first = await tx.chatbotValue.findUniqueOrThrow({ where: { id: 'row-a-plain' }, select: { memoryId: true, appId: true } });
      return { message: err?.message, first };
    });
    expect(seen.message).toBe('SPLIT_DESTINATION_DOWNGRADE');
    expect(seen.first).toEqual({ memoryId: from, appId: a });
  });

  it('the branch is the row\'s own is_encrypted, not the shape of its value: a plaintext row shaped like a sealed value is moved untouched, or sealed again, as plaintext', async () => {
    const src = generateDataKey(); const dst = generateDataKey();
    const lookalike = sealChatbotValue('not really sealed', src);
    await seed('row-1', JSON.stringify(lookalike)); // is_encrypted = false
    const before = await raw('row-1');
    await move({ isEncrypted: false }, src); // the source key is given: the value would open under it, and the row still is not sealed
    expect(await raw('row-1')).toEqual(before);
    expect(await place('row-1')).toMatchObject({ isEncrypted: false, memoryId: to });
    // to an encrypted destination it is a plaintext value like any other: sealed once under the destination's key, the lookalike being the content
    await db.$executeRaw`UPDATE chatbot_values SET memory_id = ${from}, app_id = ${a} WHERE id = 'row-1'`;
    await move({ isEncrypted: true, key: dst }, src);
    expect(open((await place('row-1')).value, dst)).toEqual(lookalike);
  });

  it('after any move every row\'s is_encrypted is the destination\'s (a plaintext move cannot leave a flag and a value that disagree)', async () => {
    const src = generateDataKey();
    await seed('row-1', '"p"'); await seed('row-2', '3');
    await move({ isEncrypted: false });
    expect((await db.chatbotValue.findMany()).map((r) => r.isEncrypted)).toEqual([false, false]);
    await db.$executeRaw`UPDATE chatbot_values SET memory_id = ${from}, app_id = ${a}`;
    const dst = generateDataKey();
    await move({ isEncrypted: true, key: dst });
    expect((await db.chatbotValue.findMany()).every((r) => r.isEncrypted)).toBe(true);
    void src;
  });
});
