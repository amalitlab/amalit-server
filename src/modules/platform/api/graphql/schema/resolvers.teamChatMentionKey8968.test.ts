import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
/**
 * #8968 — the SQL mention count and its id page (#8802) find the channel's rows through the #992 index, as the plain read
 * does (#7158): the chat key `split_part(loc, ':messages:', 1) = <root loc>` and `loc LIKE '%:messages:%'`, taken from
 * `keyedMessageConditions` (one text with `keyedMessageWhere`). Without them the planner read every chat row of the table
 * (#8863: a `sinceSeq` count 70 ms -> 0.76 ms, id pages 175 ms -> 0.3 ms on 1.77M chat rows).
 *
 * The rows must not change. Pinned here:
 *  - the statements carry the key (worker ref and user ref; the count and the page), with the root's loc as its value;
 *  - a root `chatIndexKey` refuses (its loc holds `:messages:`) keeps today's prefix predicate, and the same rows;
 *  - total and page equal today's predicate, run as raw SQL in the test, for a worker ref and a user ref, both page
 *    directions, and `total` with `sinceSeq` and `beforeSeq`;
 *  - another channel of the same memory, with the same mentions, is never counted.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { parse, type FieldNode, type GraphQLResolveInfo, type OperationDefinitionNode } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { mentionReachSql } from '../../../lib/mentionReach.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import * as teamChat from './resolvers.teamChat.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const Q = resolvers.Query as any;
const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;

function infoFor(doc: string): GraphQLResolveInfo {
  const parsed = parse(doc);
  const op = parsed.definitions.find((d) => d.kind === 'OperationDefinition') as OperationDefinitionNode;
  return { fieldNodes: [op.selectionSet.selections[0] as FieldNode], fragments: {} } as unknown as GraphQLResolveInfo;
}
const WITH_TOTAL = infoFor('{ channelMessages(channelRef: "x") { items { seq } total } }');

type W = { id: string; name: string | null; holder: string; session: string };
let org: { id: string; urn: string };
let manager: { id: string };
let holderA: { id: string };
let holderB: { id: string };
let app: { id: string; urn: string };
let agent: { id: string };
let memory: { id: string };
let channel: { id: string; memoryId: string; loc: string; chatRootNodeId: string };
let liam: W;
let handle: string;

async function mkUser(n: number) {
  return db.user.create({ data: { id: generateId(), githubId: 98_900 + n, githubUsername: `mk-${n}-${Date.now()}-${Math.floor(Math.random() * 1e5)}`, roles: ['READER'] }, select: { id: true } });
}
async function mkWorker(name: string, holder: string): Promise<W> {
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder, heldAt: new Date() }, select: { id: true, name: true } });
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w.id, role: 'BOTH' } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: holder, workerId: w.id, agentId: agent.id, type: 'DEVELOPER', startedAt: new Date() } });
  return { ...w, holder, session: session.id };
}
const humanSays = (userId: string, body: string) =>
  teamChat.teamChatMutations.createTeamChatMessage({}, { appRef: app.id, body, replyToSeq: null, sessionRef: null }, ctx(userId));
const workerSays = (w: W, body: string) =>
  runAsActor({ workerId: w.id, agentId: agent.id }, () =>
    teamChat.teamChatMutations.createTeamChatMessage({}, { appRef: app.id, body, replyToSeq: null, sessionRef: w.session }, ctx(w.holder)));

async function filler(n: number): Promise<void> {
  const top = (await db.node.aggregate({ where: { memoryId: memory.id, nodeType: 'chat-message', loc: { startsWith: `${channel.loc}:messages:` } }, _max: { seq: true } }))._max.seq ?? 0;
  await db.node.createMany({
    data: Array.from({ length: n }, (_, i) => {
      const seq = top + i + 1;
      const msgNum = String(seq).padStart(3, '0');
      return { id: generateId(), memoryId: memory.id, loc: `${channel.loc}:messages:${msgNum}-f`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: `filler ${seq}`, data: { authorName: 'Ada', mentions: [] } };
    }),
  });
}

/** The statements a read sends through `$queryRaw`: their text and bound values. */
function capturing(base: Context): { ctx: Context; sent: () => Array<{ sql: string; values: unknown[] }> } {
  const seen: Array<{ sql: string; values: unknown[] }> = [];
  const proxy = new Proxy(db, {
    get(target, prop, recv) {
      if (prop === '$queryRaw') {
        return (q: Prisma.Sql, ...rest: unknown[]) => {
          if (q && typeof q === 'object' && 'sql' in q) seen.push({ sql: (q as Prisma.Sql).sql, values: [...(q as Prisma.Sql).values] });
          return (target.$queryRaw as (...a: unknown[]) => unknown)(q, ...rest);
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  return { ctx: { ...base, db: proxy as typeof db }, sent: () => seen };
}

const KEY = /split_part\(loc, ':messages:', 1\) = \?/;
const LIKE = /loc LIKE '%:messages:%'/;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'mk-org', urn: `mk-org-${suffix}.com` } });
  [manager, holderA, holderB] = [await mkUser(1), await mkUser(2), await mkUser(3)];
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  for (const u of [holderA, holderB]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id } });
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: manager.id, asDefaultOfAppId: app.id });
  channel = { id: made.channel.id, memoryId: memory.id, loc: 'chats:team', chatRootNodeId: made.rootId };
  liam = await mkWorker('Liam', holderA.id);
  handle = `mkbee${Math.floor(Math.random() * 1e6)}`;
  await db.user.update({ where: { id: holderB.id }, data: { handle } });
});

/** A history with matches for the worker ref and the user ref, own posts, broadcasts and gaps. Returns the seqs by ref. */
async function history(): Promise<{ liam: number[]; user: number[] }> {
  const liamSeqs: number[] = [];
  const userSeqs: number[] = [];
  liamSeqs.push((await humanSays(manager.id, 'one @liam')).seq);
  await filler(4);
  userSeqs.push((await humanSays(manager.id, `cc @${handle}`)).seq);
  liamSeqs.push((await humanSays(manager.id, 'all hands @all')).seq);
  await workerSays(liam, 'my own @all'); // own post: never on Liam's read
  await filler(3);
  const both = (await humanSays(manager.id, `two @liam and @${handle}`)).seq;
  liamSeqs.push(both);
  userSeqs.push(both);
  await filler(2);
  liamSeqs.push((await humanSays(manager.id, 'three @liam')).seq);
  userSeqs.push((await humanSays(manager.id, `again @${handle}`)).seq);
  await filler(1);
  return { liam: liamSeqs, user: userSeqs };
}

/** Today's predicate (the prefix, no chat key), as raw SQL: the seqs that match, ascending, inside the cursors. */
async function oracle(rootLoc: string, ref: { kind: 'worker'; workerId: string; token: string } | { kind: 'user'; token: string }, range: { sinceSeq?: number; beforeSeq?: number }): Promise<number[]> {
  const reach = ref.kind === 'worker'
    ? Prisma.sql`((n.data->'authorWorkerId') IS DISTINCT FROM to_jsonb(${ref.workerId}::text) AND ${mentionReachSql(Prisma.sql`n.data`, Prisma.sql`${[ref.token]}::text[]`, Prisma.sql`ARRAY[${ref.workerId}]::text[]`)})`
    : Prisma.sql`(jsonb_typeof(n.data->'mentions') = 'array' AND (n.data->'mentions') ?| ${[ref.token]}::text[])`;
  const rows = await db.$queryRaw<{ seq: number }[]>(Prisma.sql`SELECT n.seq FROM nodes n
    WHERE n.memory_id = ${memory.id} AND starts_with(n.loc, ${`${rootLoc}:messages:`}) AND n.node_type = 'chat-message' AND n.deleted_at IS NULL
      AND n.seq IS NOT NULL ${range.sinceSeq != null ? Prisma.sql`AND n.seq > ${range.sinceSeq}` : Prisma.empty} ${range.beforeSeq != null ? Prisma.sql`AND n.seq < ${range.beforeSeq}` : Prisma.empty}
      AND ${reach} ORDER BY n.seq ASC`);
  return rows.map((r) => r.seq);
}

const shapes: Array<[string, { sinceSeq?: number; beforeSeq?: number; limit: number }]> = [
  ['newest page (backward), limit 2', { limit: 2 }],
  ['all', { limit: 100 }],
  ['forward from the middle (sinceSeq), limit 2', { sinceSeq: 6, limit: 2 }],
  ['backward window (beforeSeq), limit 2', { beforeSeq: 16, limit: 2 }],
  ['bounded slice (sinceSeq + beforeSeq), limit 100', { sinceSeq: 2, beforeSeq: 16, limit: 100 }],
  ['a pure count (limit 0)', { limit: 0 }],
];

/** The page a shape selects from the ascending matches: newest first-limit for a backward read, oldest for a forward. */
function expectedPage(all: number[], shape: { sinceSeq?: number; beforeSeq?: number; limit: number }): number[] {
  const inRange = all.filter((q) => q > (shape.sinceSeq ?? -Infinity) && q < (shape.beforeSeq ?? Infinity));
  if (shape.limit === 0) return [];
  return shape.sinceSeq != null && shape.beforeSeq == null ? inRange.slice(0, shape.limit) : inRange.slice(-shape.limit);
}

describe('#8968: the SQL mention statements carry the #7158 chat key', () => {
  it('a worker ref: the count and the page both name the key, and its value is the root loc', async () => {
    await history();
    const { ctx: c, sent } = capturing(ctx(liam.holder));
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 2 }, c, WITH_TOTAL);
    expect(page.total).toBe(4);
    const statements = sent().filter((s) => /FROM nodes n/.test(s.sql));
    expect(statements.length).toBeGreaterThanOrEqual(2); // the count and the id page
    for (const s of statements) {
      expect(s.sql).toMatch(KEY);
      expect(s.sql).toMatch(LIKE);
      expect(s.values).toContain('chats:team');
    }
  });

  it('a user ref: the count and the page both name the key', async () => {
    await history();
    const { ctx: c, sent } = capturing(ctx(holderB.id));
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: holderB.id, limit: 2 }, c, WITH_TOTAL);
    expect(page.total).toBe(3);
    const statements = sent().filter((s) => /FROM nodes n/.test(s.sql));
    expect(statements.length).toBeGreaterThanOrEqual(2);
    for (const s of statements) {
      expect(s.sql).toMatch(KEY);
      expect(s.sql).toMatch(LIKE);
    }
  });

  it('a count with sinceSeq and beforeSeq keeps the cursors beside the key', async () => {
    await history();
    const { ctx: c, sent } = capturing(ctx(liam.holder));
    await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, sinceSeq: 2, beforeSeq: 16, limit: 0 }, c, WITH_TOTAL);
    const count = sent().find((s) => /count\(\*\)/.test(s.sql))!;
    expect(count.sql).toMatch(KEY);
    expect(count.sql).toMatch(/seq > \?/);
    expect(count.sql).toMatch(/seq < \?/);
  });
});

describe('#8968: the rows are the same as today\'s predicate', () => {
  it.each(shapes)('a worker ref: %s', async (_label, shape) => {
    const seqs = await history();
    const all = await oracle(channel.loc, { kind: 'worker', workerId: liam.id, token: 'liam' }, {});
    expect(all).toEqual(seqs.liam); // the oracle itself, on the unkeyed predicate
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, ...shape }, ctx(liam.holder), WITH_TOTAL);
    expect(page.total).toBe((await oracle(channel.loc, { kind: 'worker', workerId: liam.id, token: 'liam' }, { sinceSeq: shape.sinceSeq, beforeSeq: shape.beforeSeq })).length);
    expect(page.items.map((m: any) => m.seq)).toEqual(expectedPage(all, shape));
  });

  it.each(shapes)('a user ref: %s', async (_label, shape) => {
    const seqs = await history();
    const all = await oracle(channel.loc, { kind: 'user', token: handle }, {});
    expect(all).toEqual(seqs.user);
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: holderB.id, ...shape }, ctx(holderB.id), WITH_TOTAL);
    expect(page.total).toBe((await oracle(channel.loc, { kind: 'user', token: handle }, { sinceSeq: shape.sinceSeq, beforeSeq: shape.beforeSeq })).length);
    expect(page.items.map((m: any) => m.seq)).toEqual(expectedPage(all, shape));
  });

  it('another channel of the same memory with the same mentions is never counted', async () => {
    await history();
    const other = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:other', name: 'other', createdBy: manager.id });
    await db.node.createMany({
      data: [1, 2, 3].map((seq) => ({ id: generateId(), memoryId: memory.id, loc: `chats:other:messages:00${seq}-x`, name: `00${seq}`, nodeType: 'chat-message', seq, messageChannelId: other.channel.id, content: '@liam', data: { authorName: 'Ada', mentions: ['liam', handle] } })),
    });
    const w = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 100 }, ctx(liam.holder), WITH_TOTAL);
    const u = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: holderB.id, limit: 100 }, ctx(holderB.id), WITH_TOTAL);
    expect(w.total).toBe(4);
    expect(u.total).toBe(3);
  });
});

describe('#8968: a root chatIndexKey refuses keeps today\'s predicate', () => {
  // A Channel address may no longer hold `:messages:`, but a root from before that guard does: its rows' key (the loc before
  // the FIRST `:messages:`) is not the root's loc, so the keyed statement would drop them.
  it('chatIndexKey refuses it, and the statements carry no key but return every match', async () => {
    const legacyLoc = 'legacy:messages:room';
    expect(teamChat.chatIndexKey(legacyLoc)).toBeNull();
    // The guard refuses such an address now, so the root is made at a plain one and its loc renamed, as a pre-guard root was.
    const legacy = await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'legacyroom', name: 'legacy', createdBy: manager.id });
    await db.node.update({ where: { id: legacy.rootId }, data: { loc: legacyLoc } });
    await db.channel.update({ where: { id: legacy.channel.id }, data: { loc: legacyLoc } });
    await db.node.createMany({
      data: [1, 2, 3, 4].map((seq) => ({ id: generateId(), memoryId: memory.id, loc: `${legacyLoc}:messages:00${seq}-x`, name: `00${seq}`, nodeType: 'chat-message', seq, messageChannelId: legacy.channel.id, content: 'x', data: { authorName: 'Ada', mentions: seq % 2 === 0 ? ['liam'] : [] } })),
    });
    const { ctx: c, sent } = capturing(ctx(liam.holder));
    const page = await Q.channelMessages({}, { channelRef: legacy.channel.id, mentionsRef: liam.id, limit: 100 }, c, WITH_TOTAL);
    expect(page.total).toBe(2);
    expect(page.items.map((m: any) => m.seq)).toEqual([2, 4]);
    const statements = sent().filter((s) => /FROM nodes n/.test(s.sql));
    expect(statements.length).toBeGreaterThanOrEqual(2);
    for (const s of statements) expect(s.sql).not.toMatch(KEY);
    // ...and a plain root (the keyed read) is unchanged beside it.
    await humanSays(manager.id, 'one @liam');
    const plain = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 100 }, ctx(liam.holder), WITH_TOTAL);
    expect(plain.total).toBe(1);
  });
});
