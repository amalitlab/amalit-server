/**
 * amalit-server#8376 (#2212 A4, cor:api:120:04): `chatHistoryPage`, the paged sibling of `chatHistory`.
 *
 * Driven through Apollo against the shipping schema and resolvers. Each pin names the gate clause it holds:
 * - paging: the newest `limit` first, `beforeSeq` = the lowest seq returned reads the rest, `total` is the whole chat;
 * - `total` is not narrowed by `beforeSeq` and counts with the read's own filter (deleted rows and other chats are out,
 *   null-seq rows are in);
 * - the null-seq rule (Vera's FIT, AT0.17876.1): `hasMore` is true only if the cursor the page offers would return a row
 *   this page did not, so a page that reaches the null-seq group says false and a cursor walk ends;
 * - the shared page bounds (default 20, 500 served as 200, 0 is count-only), where `chatHistory` stays uncapped;
 * - gate parity with `chatHistory` on each of its four refusals, a worker session included;
 * - the same projection, one read usage record per returned message, and SESSION_EXPIRED on a keyless encrypted chat.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { drainNodeUsage } from '../../../../../shared/lib/pendingUsageWrites.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

async function gql(query: string, ctx: Partial<Context>, variables: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return res.body.singleResult;
}

const PAGE = `query($chatId: String!, $limit: Int, $beforeSeq: Int) {
  chatHistoryPage(chatId: $chatId, limit: $limit, beforeSeq: $beforeSeq) {
    items { role content seq createdAt sentByApp { appId forUserId } }
    total
    hasMore
  }
}`;
const HISTORY = `query($chatId: String!, $limit: Int, $beforeSeq: Int) {
  chatHistory(chatId: $chatId, limit: $limit, beforeSeq: $beforeSeq) { role content seq createdAt sentByApp { appId forUserId } }
}`;

type Item = { role: string; content: string; seq: number | null; createdAt: string };
type Page = { items: Item[]; total: number; hasMore: boolean };

const CHAT = 'chats:202612240001-p4g1ng76-page';
let readerId: string;
let orgId: string;
let memoryId: string;

/** A message row of CHAT. Null-seq rows get a createdAt before every numbered row: they predate the counter. */
let made = 0;
async function message(seq: number | null, opts: { role?: 'user' | 'assistant'; chat?: string; deleted?: boolean } = {}) {
  made += 1;
  const name = `${String(made).padStart(4, '0')}-${opts.role ?? 'user'}`;
  const base = seq === null ? Date.UTC(2020, 0, 1) : Date.UTC(2026, 0, 1);
  return db.node.create({
    data: {
      id: generateId(), memoryId, loc: `${opts.chat ?? CHAT}:messages:${name}`, name, nodeType: 'message',
      content: `m${made}`, seq, createdAt: new Date(base + made * 1000),
      ...(opts.deleted ? { deletedAt: new Date() } : {}),
    },
  });
}

/** `numbered` messages seq 1..numbered and `nulls` counterless ones, in a chat the reader wrote. */
async function seed(numbered: number, nulls = 0) {
  for (let i = 0; i < nulls; i++) await message(null);
  await db.node.createMany({
    data: Array.from({ length: numbered }, (_, i) => {
      made += 1;
      const name = `${String(made).padStart(4, '0')}-${i % 2 ? 'assistant' : 'user'}`;
      return {
        id: generateId(), memoryId, loc: `${CHAT}:messages:${name}`, name, nodeType: 'message',
        content: `m${made}`, seq: i + 1, createdAt: new Date(Date.UTC(2026, 0, 1) + made * 1000),
      };
    }),
  });
}

beforeEach(async () => {
  await cleanDb(db);
  made = 0;
  const sfx = generateId().slice(-8);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: `page-${sfx}`, visibility: 'ORGANIZATION' });
  orgId = org.id;
  memoryId = graph.id;
  const reader = await db.user.create({ data: { handle: `reader-${sfx}`, roles: ['READER'] } });
  readerId = reader.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  await db.node.create({
    data: { id: generateId(), memoryId, loc: CHAT, name: 'page chat', nodeType: 'chat', createdBy: reader.id },
  });
});
afterEach(() => sessionKeyCache.clear());

const readerCtx = (): Partial<Context> => ({ userId: readerId, roles: ['READER'] });

async function page(vars: { limit?: number; beforeSeq?: number }, ctx: Partial<Context> = readerCtx()): Promise<Page> {
  const res = await gql(PAGE, ctx, { chatId: CHAT, ...vars });
  expect(res.errors).toBeUndefined();
  return (res.data as { chatHistoryPage: Page }).chatHistoryPage;
}
const seqs = (p: Page) => p.items.map((i) => i.seq);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('chatHistoryPage pages backward with total and hasMore (#8376)', () => {
  it('the newest limit first with hasMore, then beforeSeq = the lowest seq returned reads the rest', async () => {
    await seed(25);
    const first = await page({ limit: 15 });
    expect(seqs(first)).toEqual(range(11, 25));
    expect(first).toMatchObject({ total: 25, hasMore: true });
    const second = await page({ limit: 15, beforeSeq: first.items[0].seq! });
    expect(seqs(second)).toEqual(range(1, 10));
    expect(second).toMatchObject({ total: 25, hasMore: false });
  });

  it('a page that ends exactly at the oldest message says hasMore false', async () => {
    await seed(10);
    expect(await page({ limit: 10 })).toMatchObject({ total: 10, hasMore: false });
  });

  it('total is the whole chat: not narrowed by beforeSeq, without deleted rows or another chat, with null-seq rows', async () => {
    await seed(12, 3);
    await message(99, { deleted: true });
    await message(98, { chat: `${CHAT}-other` });
    for (const beforeSeq of [undefined, 12, 5, 1]) {
      expect((await page({ limit: 4, ...(beforeSeq === undefined ? {} : { beforeSeq }) })).total).toBe(15);
    }
  });

  it('items are chatHistory\'s projection for the same arguments', async () => {
    await seed(9, 2);
    for (const vars of [{ limit: 4 }, { limit: 4, beforeSeq: 6 }, { limit: 20, beforeSeq: 3 }]) {
      const old = await gql(HISTORY, readerCtx(), { chatId: CHAT, ...vars });
      expect(old.errors).toBeUndefined();
      expect((await page(vars)).items).toEqual((old.data as { chatHistory: Item[] }).chatHistory);
    }
  });
});

describe('chatHistoryPage and null-seq rows (Vera FIT AT0.17876.1, delta 1)', () => {
  it('a chat with more null-seq rows than limit: the page reaching them says hasMore false; total counts them', async () => {
    await seed(3, 7);
    const p = await page({ limit: 5 });
    // The numbered rows, then the newest two counterless ones: the page offers no cursor past them.
    expect(seqs(p)).toEqual([null, null, 1, 2, 3]);
    expect(p).toMatchObject({ total: 10, hasMore: false });
  });

  it('only null-seq rows: hasMore false on the first page', async () => {
    await seed(0, 7);
    const p = await page({ limit: 5 });
    expect(seqs(p)).toEqual([null, null, null, null, null]);
    expect(p).toMatchObject({ total: 7, hasMore: false });
  });

  it('a page above the null-seq group says hasMore true: the offered cursor reaches rows it did not return', async () => {
    await seed(5, 7);
    expect(await page({ limit: 5 })).toMatchObject({ hasMore: true });
    expect(seqs(await page({ limit: 5, beforeSeq: 1 }))).toEqual([null, null, null, null, null]);
  });

  it('a cursor walk ends and never returns a row twice', async () => {
    await seed(8, 7);
    const seen = new Set<string>();
    let beforeSeq: number | undefined;
    let calls = 0;
    for (;;) {
      const p = await page({ limit: 5, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
      calls += 1;
      for (const item of p.items) {
        expect(seen.has(item.content)).toBe(false);
        seen.add(item.content);
      }
      if (!p.hasMore) break;
      expect(calls).toBeLessThan(5);
      beforeSeq = p.items[0].seq!;
    }
    // 8 numbered rows and the newest two null-seq rows; five older null rows stay readable through chatHistory.
    expect(seen.size).toBe(10);
    expect(calls).toBe(2);
  });
});

describe('chatHistoryPage and legacy rows sharing a seq (#992; no tiebreak added)', () => {
  /** Two legacy rows at seq 3: the page holds one, the row past it holds the other. */
  it('hasMore stays true when rows below the shared seq remain', async () => {
    await seed(5);
    await message(3);
    const p = await page({ limit: 3 });
    expect(seqs(p)).toEqual([3, 4, 5]);
    expect(p.hasMore).toBe(true);
    expect(seqs(await page({ limit: 3, beforeSeq: 3 }))).toEqual([1, 2]);
  });

  it('hasMore is false when only the shared-seq sibling remains: the offered cursor would return nothing', async () => {
    for (const seq of [3, 3, 4, 5]) await message(seq);
    const p = await page({ limit: 3 });
    expect(seqs(p)).toEqual([3, 4, 5]);
    expect(p).toMatchObject({ total: 4, hasMore: false });
    expect(seqs(await page({ limit: 3, beforeSeq: 3 }))).toEqual([]);
  });

  it('a null-seq row past a shared seq still counts as more', async () => {
    await message(null);
    for (const seq of [3, 3, 4, 5]) await message(seq);
    expect(await page({ limit: 3 })).toMatchObject({ total: 5, hasMore: true });
  });
});

describe('chatHistoryPage page bounds (cor:api:120:04; Vera FIT delta 3)', () => {
  it('limit 500 is served as 200, never refused; chatHistory stays uncapped', async () => {
    await seed(205);
    const p = await page({ limit: 500 });
    expect(p.items).toHaveLength(200);
    expect(seqs(p)).toEqual(range(6, 205));
    expect(p).toMatchObject({ total: 205, hasMore: true });
    const old = await gql(HISTORY, readerCtx(), { chatId: CHAT, limit: 500 });
    expect((old.data as { chatHistory: Item[] }).chatHistory).toHaveLength(205);
  });

  it('the default page is 20', async () => {
    await seed(25);
    expect(seqs(await page({}))).toEqual(range(6, 25));
  });

  it('#8409: chatHistory with an explicit limit: null still defaults to 20 (the refactor kept limit ?? 20)', async () => {
    await seed(25);
    const old = await gql(HISTORY, readerCtx(), { chatId: CHAT, limit: null });
    expect(old.errors).toBeUndefined();
    expect((old.data as { chatHistory: Item[] }).chatHistory.map((i) => i.seq)).toEqual(range(6, 25));
  });

  it('limit 0 is count-only: no items, the total, and whether a read at this cursor has rows', async () => {
    await seed(6);
    expect(await page({ limit: 0 })).toEqual({ items: [], total: 6, hasMore: true });
    expect(await page({ limit: 0, beforeSeq: 1 })).toEqual({ items: [], total: 6, hasMore: false });
  });

  it('an empty chat: no items, total 0, hasMore false', async () => {
    expect(await page({ limit: 5 })).toEqual({ items: [], total: 0, hasMore: false });
  });
});

describe('chatHistoryPage refuses exactly as chatHistory does (gate parity)', () => {
  async function both(ctx: Partial<Context>, chatId = CHAT) {
    const old = await gql(HISTORY, ctx, { chatId });
    const neu = await gql(PAGE, ctx, { chatId });
    const shape = (r: typeof old) => r.errors?.map((e) => ({ message: e.message, code: e.extensions?.code }));
    expect(old.errors).toHaveLength(1);
    expect(shape(neu)).toEqual(shape(old));
    expect(neu.data).toBeNull();
    return neu.errors![0];
  }
  const impersonation = () => ({
    sessionId: generateId(), actorUserId: generateId(), orgId, expiresAt: new Date(Date.now() + 3_600_000),
  });

  beforeEach(async () => { await seed(3); });

  it('unauthenticated', async () => {
    expect((await both({ roles: [] })).message).toMatch(/authenticat/i);
  });

  it('an impersonated session: forbidden', async () => {
    expect((await both({ ...readerCtx(), impersonation: impersonation() })).message).toMatch(/^Forbidden/);
  });

  it('an impersonated worker session: forbidden', async () => {
    const err = await both({
      ...readerCtx(), impersonation: impersonation(),
      workerCredential: { id: generateId(), sessionId: generateId(), workerId: generateId() },
    });
    expect(err.message).toMatch(/^Forbidden/);
  });

  it('no entitled chat node matches: chat not found', async () => {
    const stranger = await db.user.create({ data: { handle: `stranger-${generateId().slice(-8)}` } });
    expect((await both({ userId: stranger.id, roles: ['READER'] })).message).toMatch(/not found/i);
    expect((await both(readerCtx(), 'chats:202612240002-n0n3x1st-none')).message).toMatch(/not found/i);
  });

  it('the host memory is not readable: forbidden', async () => {
    // The outsider wrote a chat root here (so the entitled pick finds it) but has no role in the memory's organization.
    const outsider = await db.user.create({ data: { handle: `outsider-${generateId().slice(-8)}` } });
    const chatId = 'chats:202612240003-0uts1d3r-out';
    await db.node.create({ data: { id: generateId(), memoryId, loc: chatId, name: 'out', nodeType: 'chat', createdBy: outsider.id } });
    expect((await both({ userId: outsider.id, roles: ['READER'] }, chatId)).message).toMatch(/^Forbidden/);
  });
});

describe('chatHistoryPage keeps chatHistory\'s side effects', () => {
  it('one read usage record per returned message, by the caller, and none for a message not returned', async () => {
    await seed(6);
    await drainNodeUsage(db);
    await db.usageEvent.deleteMany({});
    const p = await page({ limit: 4 });
    await drainNodeUsage(db);
    const rows = await db.node.findMany({ where: { memoryId, loc: { startsWith: `${CHAT}:messages:` } }, select: { id: true, loc: true, seq: true } });
    for (const row of rows) {
      const used = await db.usageEvent.findMany({ where: { nodeId: row.id }, select: { type: true, userId: true, nodeLoc: true } });
      expect(used).toEqual(seqs(p).includes(row.seq) ? [{ type: 'read', userId: readerId, nodeLoc: row.loc }] : []);
    }
  });

  it('an encrypted chat without a session key raises SESSION_EXPIRED, as chatHistory does', async () => {
    await seed(3);
    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true } });
    sessionKeyCache.clear();
    const old = await gql(HISTORY, readerCtx(), { chatId: CHAT });
    const neu = await gql(PAGE, readerCtx(), { chatId: CHAT });
    expect(old.errors?.[0]?.extensions?.code).toBe('SESSION_EXPIRED');
    expect(neu.errors?.[0]?.extensions?.code).toBe('SESSION_EXPIRED');
  });

  it('#8409: a keyless encrypted chat answers counts, not SESSION_EXPIRED, when no message is returned, as chatHistory(limit: 0) does', async () => {
    await seed(3);
    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true } });
    sessionKeyCache.clear();
    const old = await gql(HISTORY, readerCtx(), { chatId: CHAT, limit: 0 });
    expect(old.errors).toBeUndefined();
    expect((old.data as { chatHistory: Item[] }).chatHistory).toEqual([]);
    expect(await page({ limit: 0 })).toEqual({ items: [], total: 3, hasMore: true });
    expect(await page({ limit: 5, beforeSeq: 1 })).toEqual({ items: [], total: 3, hasMore: false });
  });
});
