/**
 * #7158 — the plain team-chat read (no mentions filter) is served through the #992 index
 * (`nodes_chat_message_seq_unique_idx`) instead of the loc prefix, which no index serves in newest-first order: on
 * production every head read walked the whole host memory twice.
 *
 * - Same answer: for every read form (head, no cursor, beforeSeq, sinceSeq, both, offset, limit 0), with `total`
 *   selected and without, `items` are those of the read as main made it (count + findMany under the loc prefix,
 *   reproduced below as the reference), and a selected `total` is its exact count. The fixture holds what the prefix
 *   read must leave out or keep: a second chat whose loc shares the prefix's start (`chats:team-retro`), soft-deleted
 *   messages, an off-road `record` row under the prefix, and a live message with no Channel stamp.
 * - Cost: a head read whose selection has no `total` makes no count, and reads the page by id.
 * - `chatIndexKey` refuses every root loc whose messages the index would key on another loc.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { parse, type FieldNode, type FragmentDefinitionNode, type GraphQLResolveInfo, type OperationDefinitionNode } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import * as teamChat from './resolvers.teamChat.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const Q = resolvers.Query as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

function infoFor(doc: string): GraphQLResolveInfo {
  const defs = parse(doc).definitions;
  const op = defs.find((d) => d.kind === 'OperationDefinition') as OperationDefinitionNode;
  const fragments = Object.fromEntries(defs.filter((d): d is FragmentDefinitionNode => d.kind === 'FragmentDefinition').map((f) => [f.name.value, f]));
  return { fieldNodes: [op.selectionSet.selections[0] as FieldNode], fragments } as unknown as GraphQLResolveInfo;
}
const WITH_TOTAL = infoFor('{ teamChatMessages(appRef: "x") { items { seq } total } }');
const ITEMS_ONLY = infoFor('{ teamChatMessages(appRef: "x") { items { seq } } }');
/** `total` asked for through a named fragment, an inline fragment and an alias: each must count exactly. */
const TOTAL_SELECTIONS: Array<[string, GraphQLResolveInfo]> = [
  ['named fragment', infoFor('{ teamChatMessages(appRef: "x") { ...Page } } fragment Page on TeamChatMessagePage { items { seq } total }')],
  ['inline fragment', infoFor('{ teamChatMessages(appRef: "x") { items { seq } ... on TeamChatMessagePage { total } } }')],
  ['alias', infoFor('{ teamChatMessages(appRef: "x") { items { seq } n: total } }')],
];

let user: { id: string };
let app: { id: string };
let memory: { id: string };
let channel: { id: string };
let retro: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'kr-org', urn: `kr-org-${suffix}.com` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 97_158_000 + Math.floor(Math.random() * 1e5), githubUsername: `kr-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: app.id })).channel;
  retro = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team-retro', name: 'retro', createdBy: user.id })).channel;
  await fixture();
});

/** 60 team messages (seq 1..60: every 7th soft-deleted, seq 33 with no Channel stamp), 40 retro ones, an off-road row. */
async function fixture(): Promise<void> {
  const base = Date.parse('2026-12-01T00:00:00Z');
  const msg = (loc: string, chan: string | null, seq: number, deleted: boolean) => ({
    id: generateId(), memoryId: memory.id, loc: `${loc}:messages:${String(seq).padStart(3, '0')}-k`, name: String(seq),
    nodeType: 'chat-message', seq, messageChannelId: chan, content: `${loc} ${seq}`, data: { authorName: 'Ada', mentions: [] },
    createdAt: new Date(base + seq * 1000), deletedAt: deleted ? new Date() : null,
  });
  await db.node.createMany({
    data: [
      ...Array.from({ length: 60 }, (_, i) => msg('chats:team', i + 1 === 33 ? null : channel.id, i + 1, (i + 1) % 7 === 0)),
      ...Array.from({ length: 40 }, (_, i) => msg('chats:team-retro', retro.id, i + 1, false)),
    ],
  });
  // Off-road: under the prefix with a seq, but not a chat-message; no read may return it.
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'chats:team:messages:summary-1', name: 's', nodeType: 'record', seq: 61, content: 'summary' } });
}

type Args = { sinceSeq?: number; beforeSeq?: number; limit?: number; offset?: number };

/** The read as main made it: count and findMany under the loc prefix (readChannelRoot's plain branch before #7158). */
async function reference(args: Args): Promise<{ contents: string[]; total: number }> {
  const backward = args.beforeSeq != null || (args.sinceSeq == null && args.offset == null);
  const where = {
    memoryId: memory.id, loc: { startsWith: 'chats:team:messages:' }, nodeType: 'chat-message', deletedAt: null,
    seq: args.sinceSeq != null || args.beforeSeq != null
      ? { ...(args.sinceSeq != null ? { gt: args.sinceSeq } : {}), ...(args.beforeSeq != null ? { lt: args.beforeSeq } : {}) }
      : { not: null },
  };
  const dir = backward ? ('desc' as const) : ('asc' as const);
  const total = await db.node.count({ where });
  const take = clampListTake(args.limit);
  if (take === 0) return { contents: [], total };
  const rows = await db.node.findMany({
    where, orderBy: [{ seq: dir }, { createdAt: dir }, { loc: dir }], select: { content: true },
    ...(backward ? {} : { skip: Math.max(0, args.offset ?? 0) }), take,
  });
  if (backward) rows.reverse();
  return { contents: rows.map((r) => r.content ?? ''), total };
}

const FORMS: Array<[string, Args]> = [
  ['head (CLI check)', { beforeSeq: 2147483647, limit: 1 }],
  ['no cursor, default limit', {}],
  ['no cursor, limit 5', { limit: 5 }],
  ['beforeSeq page', { beforeSeq: 30, limit: 10 }],
  ['beforeSeq past the start', { beforeSeq: 4, limit: 10 }],
  ['sinceSeq page', { sinceSeq: 20, limit: 10 }],
  ['sinceSeq from 0, whole chat', { sinceSeq: 0, limit: 200 }],
  ['sinceSeq at the head', { sinceSeq: 60, limit: 10 }],
  ['both cursors', { sinceSeq: 20, beforeSeq: 40, limit: 50 }],
  ['explicit offset', { offset: 5, limit: 7 }],
  ['offset with sinceSeq', { sinceSeq: 10, offset: 3, limit: 4 }],
  ['limit 0 (a count)', { limit: 0 }],
  ['limit 0 with beforeSeq', { beforeSeq: 50, limit: 0 }],
];

describe('#7158 the keyed plain read returns what the prefix read returned', () => {
  it.each(FORMS)('%s', async (_name, args) => {
    const want = await reference(args);
    const withTotal = await Q.teamChatMessages({}, { appRef: app.id, ...args, advanceReadState: false }, ctx(user.id), WITH_TOTAL);
    expect(withTotal.items.map((m: { body: string }) => m.body)).toEqual(want.contents);
    expect(withTotal.total).toBe(want.total);
    const itemsOnly = await Q.teamChatMessages({}, { appRef: app.id, ...args, advanceReadState: false }, ctx(user.id), ITEMS_ONLY);
    expect(itemsOnly.items.map((m: { body: string }) => m.body)).toEqual(want.contents);
  });

  it('the fixture exercises what the key must not change: the retro chat, deleted rows, the off-road row, the unstamped message', async () => {
    const all = await reference({ sinceSeq: 0, limit: 200 });
    expect(all.contents).toContain('chats:team 33');
    expect(all.contents).not.toContain('chats:team 7');
    expect(all.contents.some((c) => c.startsWith('chats:team-retro'))).toBe(false);
    expect(all.contents).not.toContain('summary');
    expect(all.total).toBe(60 - 8);
  });

  it('channelMessages, the named-Channel door, answers the same, with total and without', async () => {
    for (const [, args] of FORMS) {
      const want = await reference(args);
      const page = await Q.channelMessages({}, { channelRef: channel.id, ...args, advanceReadState: false }, ctx(user.id), WITH_TOTAL);
      expect(page.items.map((m: { body: string }) => m.body)).toEqual(want.contents);
      expect(page.total).toBe(want.total);
      const itemsOnly = await Q.channelMessages({}, { channelRef: channel.id, ...args, advanceReadState: false }, ctx(user.id), ITEMS_ONLY);
      expect(itemsOnly.items.map((m: { body: string }) => m.body)).toEqual(want.contents);
    }
  });

  it.each(TOTAL_SELECTIONS)('a head read with total selected through a %s counts exactly', async (_name, info) => {
    const page = await Q.teamChatMessages({}, { appRef: app.id, beforeSeq: 2147483647, limit: 1, advanceReadState: false }, ctx(user.id), info);
    expect(page.total).toBe(52);
  });

  it('a LIKE metacharacter in the root loc matches itself only (starts_with, not LIKE)', async () => {
    const odd = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:t_am', name: 'odd', createdBy: user.id })).channel;
    await db.node.createMany({ data: [
      { id: generateId(), memoryId: memory.id, loc: 'chats:t_am:messages:001-k', name: '1', nodeType: 'chat-message', seq: 1, messageChannelId: odd.id, content: 'odd 1', data: { authorName: 'Ada', mentions: [] } },
      { id: generateId(), memoryId: memory.id, loc: 'chats:tXam:messages:002-k', name: '2', nodeType: 'chat-message', seq: 2, content: 'sibling 2', data: { authorName: 'Ada', mentions: [] } },
    ] });
    for (const info of [WITH_TOTAL, ITEMS_ONLY]) {
      const page = await Q.channelMessages({}, { channelRef: odd.id, advanceReadState: false }, ctx(user.id), info);
      expect(page.items.map((m: { body: string }) => m.body)).toEqual(['odd 1']);
    }
  });
});

describe('#7158 a message deleted between the two statements', () => {
  it('the head read selects again instead of returning a short page', async () => {
    let deleted = false;
    const node = new Proxy(db.node, {
      get(target, prop, recv) {
        if (prop === 'findMany') {
          return async (a: unknown) => {
            // The newest message goes away after its id was selected and before its row is read, once.
            if (!deleted) { deleted = true; await db.node.updateMany({ where: { memoryId: memory.id, seq: 60, nodeType: 'chat-message' }, data: { deletedAt: new Date() } }); }
            return (target.findMany as (x: unknown) => Promise<unknown[]>)(a);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    const racing = { ...ctx(user.id), db: new Proxy(db, { get: (t, p, r) => (p === 'node' ? node : Reflect.get(t, p, r)) }) as typeof db };
    const page = await Q.teamChatMessages({}, { appRef: app.id, beforeSeq: 2147483647, limit: 1, advanceReadState: false }, racing, ITEMS_ONLY);
    expect(page.items.map((m: { seq: number }) => m.seq)).toEqual([59]);
  });
});

describe('#7158 a keyed page that stays short', () => {
  it('after three short reads falls back to the prefix read, warns once, and returns the right page', async () => {
    // Every read by id loses one row, as a keyed predicate drifting from `where` would: the retry can never fill the page.
    let byId = 0;
    const node = new Proxy(db.node, {
      get(target, prop, recv) {
        if (prop === 'findMany') {
          return async (a: { where?: { AND?: Array<{ id?: { in?: string[] } }> } }) => {
            const out = await (target.findMany as (x: unknown) => Promise<unknown[]>)(a);
            if (a.where?.AND?.some((c) => c.id?.in)) { byId++; return out.slice(1); }
            return out;
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    const drifting = { ...ctx(user.id), db: new Proxy(db, { get: (t, p, r) => (p === 'node' ? node : Reflect.get(t, p, r)) }) as typeof db };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const page = await Q.teamChatMessages({}, { appRef: app.id, beforeSeq: 2147483647, limit: 3, advanceReadState: false }, drifting, ITEMS_ONLY);
      expect(page.items.map((m: { body: string }) => m.body)).toEqual((await reference({ beforeSeq: 2147483647, limit: 3 })).contents);
      expect(byId).toBe(3);
      expect(warn.mock.calls.filter(([m]) => String(m).startsWith('[readChannelRoot] keyed page short'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('#7158 the keyed statements can use the #992 index', () => {
  it('with sequential scans, bitmap scans and full sorts priced out, the newest-first page plans on nodes_chat_message_seq_unique_idx', async () => {
    const where = teamChat.keyedMessageWhere({ id: 'r', memoryId: memory.id, loc: 'chats:team' }, 'chats:team', { beforeSeq: 2147483647 });
    const plan = await db.$transaction(async (tx) => {
      // Statistics from the fixture alone, so the plan does not depend on when autovacuum last ran.
      await tx.$executeRawUnsafe('ANALYZE nodes');
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_bitmapscan = off');
      // A full sort priced out too: only an index that yields the chat's rows in seq order (finished by an incremental
      // sort on the tie-breaks) is left, so the choice does not hang on costs at fixture size (a CI run planned the
      // memory_id index plus a sort).
      await tx.$executeRawUnsafe('SET LOCAL enable_sort = off');
      const rows = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>(Prisma.sql`EXPLAIN SELECT id FROM nodes ${where} ORDER BY seq DESC, created_at DESC, loc DESC LIMIT 1`);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    // Only this index yields the chat's rows in seq order, so the page takes it whenever the predicate matches its
    // expression and partial predicate; one that drifts from either cannot use it at any price. (The count shares the
    // WHERE, so it is pinned with it; another partial index can serve a count as well, so its plan is not asserted.)
    expect(plan).toContain('nodes_chat_message_seq_unique_idx');
  });
});

describe('#7158 cost of the head read', () => {
  /** Record the node statements a read makes: Prisma counts, raw counts, and how many ids each page read names. */
  function recording(): { ctx: Context; counts: () => number; pageIds: () => number[] } {
    let counts = 0;
    const pageIds: number[] = [];
    const node = new Proxy(db.node, {
      get(target, prop, recv) {
        if (prop === 'count') return async (a: unknown) => { counts++; return (target.count as (x: unknown) => Promise<number>)(a); };
        if (prop === 'findMany') {
          return async (a: { where?: { AND?: Array<{ id?: { in?: string[] } }> } }) => {
            const ids = a.where?.AND?.find((c) => c.id?.in)?.id?.in;
            pageIds.push(ids ? ids.length : -1);
            return (target.findMany as (x: unknown) => Promise<unknown[]>)(a);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    const queryRaw = (sql: { strings?: readonly string[]; sql?: string }, ...rest: unknown[]) => {
      const text = sql.sql ?? (sql.strings ?? []).join('?');
      if (/count\(\*\)/i.test(text) && /FROM nodes/i.test(text)) counts++;
      return (db.$queryRaw as (...x: unknown[]) => Promise<unknown>)(sql, ...rest);
    };
    const counted = new Proxy(db, { get: (t, p, r) => (p === 'node' ? node : p === '$queryRaw' ? queryRaw : Reflect.get(t, p, r)) });
    return { ctx: { ...ctx(user.id), db: counted as typeof db }, counts: () => counts, pageIds: () => pageIds };
  }

  it('a head read without total makes no count and reads only its page by id', async () => {
    const { ctx: c, counts, pageIds } = recording();
    const page = await Q.teamChatMessages({}, { appRef: app.id, beforeSeq: 2147483647, limit: 1, advanceReadState: false }, c, ITEMS_ONLY);
    expect(page.items.map((m: { seq: number }) => m.seq)).toEqual([60]);
    expect(counts()).toBe(0);
    expect(pageIds()).toEqual([1]);
  });

  it('with total selected the head read counts exactly, once', async () => {
    const { ctx: c, counts } = recording();
    const page = await Q.teamChatMessages({}, { appRef: app.id, beforeSeq: 2147483647, limit: 1, advanceReadState: false }, c, WITH_TOTAL);
    expect(page.total).toBe(52);
    expect(counts()).toBe(1);
  });
});

describe('#7158 a root the key cannot serve keeps the prefix read', () => {
  it('a pre-guard Channel at a loc with a messages segment reads its own messages', async () => {
    // refuseReservedChatAddressSegment forbids this address today; a row from before the guard can still hold it.
    const root = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'old:messages', name: 'old', nodeType: 'chat', data: {} }, select: { id: true } });
    const old = await db.channel.create({ data: { memoryId: memory.id, loc: 'old:messages', name: 'old', chatRootNodeId: root.id, lastSeq: 3 }, select: { id: true } });
    await db.node.createMany({ data: [1, 2, 3].map((seq) => ({
      id: generateId(), memoryId: memory.id, loc: `old:messages:messages:00${seq}-k`, name: String(seq), nodeType: 'chat-message', seq,
      messageChannelId: old.id, content: `old ${seq}`, data: { authorName: 'Ada', mentions: [] },
    })) });
    for (const info of [WITH_TOTAL, ITEMS_ONLY]) {
      const head = await Q.channelMessages({}, { channelRef: old.id, beforeSeq: 2147483647, limit: 1, advanceReadState: false }, ctx(user.id), info);
      expect(head.items.map((m: { body: string }) => m.body)).toEqual(['old 3']);
      const all = await Q.channelMessages({}, { channelRef: old.id, sinceSeq: 0, advanceReadState: false }, ctx(user.id), info);
      expect(all.items.map((m: { body: string }) => m.body)).toEqual(['old 1', 'old 2', 'old 3']);
    }
  });
});

describe('#7158 plainReadKey', () => {
  it('keys only an unfiltered read without a reply exclusion', () => {
    expect(teamChat.plainReadKey('chats:team', false, null)).toBe('chats:team');
    expect(teamChat.plainReadKey('chats:team', false, undefined)).toBe('chats:team');
    expect(teamChat.plainReadKey('chats:team', true, null)).toBeNull();
    expect(teamChat.plainReadKey('chats:team', false, 4)).toBeNull();
    expect(teamChat.plainReadKey('chats:messages', false, null)).toBeNull();
  });
});

describe('#7158 chatIndexKey', () => {
  it.each([
    ['chats:team', 'chats:team'],
    ['chats:team-retro', 'chats:team-retro'],
    ['messages', 'messages'],
    ['chats:messagesx', 'chats:messagesx'],
    ['chats:xmessages', 'chats:xmessages'],
    ['chats:messages', null],
    ['chats:messages:team', null],
    ['a:messages:b:c', null],
  ])('%s → %s', (loc, key) => {
    expect(teamChat.chatIndexKey(loc)).toBe(key);
  });
});
