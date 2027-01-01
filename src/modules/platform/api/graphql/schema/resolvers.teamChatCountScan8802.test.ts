import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
/**
 * #8802 (cor:api:120:04) — a filtered team-chat read that selects `total` counts the matches without loading, projecting,
 * emitting a URN for or decrypting every message of the range (it did: one unbounded `node.findMany`, which spent a
 * request's whole URN text budget on a long channel and served `urn: null` past it).
 *
 *  - a mentions read on a plain channel counts in SQL and loads only its page's rows;
 *  - any other filtered read (an envelope filter, an encrypted channel) counts in keyset batches of CHAT_COUNT_SCAN.batch
 *    rows, never the whole range at once, and still returns the exact `total`;
 *  - the page's `urn`s are never null because the count spent the request's URN budget;
 *  - parity of items and exact `total` for every paging shape is held by resolvers.teamChatMentionsScan2980.test.ts, which
 *    runs against the same code.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parse, type FieldNode, type GraphQLResolveInfo, type OperationDefinitionNode, type FragmentDefinitionNode } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, suspendChatSeqUniqueness } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { encryptNodeFieldsWithKey } from '../../../../core/lib/nodeCrypto.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import * as teamChat from './resolvers.teamChat.js';
import { withUrnTextBudget, urnTextUsed } from '../../../../../shared/lib/urnTextBudget.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
// Passthrough spies on the URN emitters, to count the URNs a read emits (QA F1, #8816).
vi.mock('../../../../../shared/lib/urnEmit.js', async (orig) => {
  const m = await orig<typeof import('../../../../../shared/lib/urnEmit.js')>();
  return { ...m, safeNodeUrnV2: vi.fn(m.safeNodeUrnV2), nodeUrnRoundTrips: vi.fn(m.nodeUrnRoundTrips) };
});
import * as urnEmit from '../../../../../shared/lib/urnEmit.js';

const Q = resolvers.Query as any;
const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;

/** A resolve info for `doc`'s first top-level field, as graphql-js builds it. */
function infoFor(doc: string): GraphQLResolveInfo {
  const parsed = parse(doc);
  const op = parsed.definitions.find((d) => d.kind === 'OperationDefinition') as OperationDefinitionNode;
  const fragments = Object.fromEntries(
    parsed.definitions.filter((d): d is FragmentDefinitionNode => d.kind === 'FragmentDefinition').map((f) => [f.name.value, f]),
  );
  return { fieldNodes: [op.selectionSet.selections[0] as FieldNode], fragments } as unknown as GraphQLResolveInfo;
}
const WITH_TOTAL = infoFor('{ channelMessages(channelRef: "x") { items { seq } total } }');
const ITEMS_ONLY = infoFor('{ channelMessages(channelRef: "x") { items { seq } } }');

// The batch size of the counting scan; absent on main, where the count is one unbounded findMany.
const tuning = (teamChat as unknown as { CHAT_COUNT_SCAN?: { batch: number } }).CHAT_COUNT_SCAN;
const defaults = tuning ? { ...tuning } : undefined;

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
let rook: W;

async function mkUser(n: number) {
  return db.user.create({ data: { id: generateId(), githubId: 98_400 + n, githubUsername: `ms-${n}-${Date.now()}-${Math.floor(Math.random() * 1e5)}`, roles: ['READER'] }, select: { id: true } });
}
async function mkWorker(name: string, holder: string): Promise<W> {
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder, heldAt: new Date() }, select: { id: true, name: true } });
  await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: channel.id, attendeeWorkerId: w.id, role: 'BOTH' } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, userId: holder, workerId: w.id, agentId: agent.id, type: 'DEVELOPER', startedAt: new Date() } });
  return { ...w, holder, session: session.id };
}
const humanSays = (userId: string, body: string, replyToSeq: number | null = null) =>
  teamChat.teamChatMutations.createTeamChatMessage({}, { appRef: app.id, body, replyToSeq, sessionRef: null }, ctx(userId));
const workerSays = (w: W, body: string, replyToSeq: number | null = null) =>
  runAsActor({ workerId: w.id, agentId: agent.id }, () =>
    teamChat.teamChatMutations.createTeamChatMessage({}, { appRef: app.id, body, replyToSeq, sessionRef: w.session }, ctx(w.holder)));

/** `n` filler messages that mention nobody, written in one statement (seq continues from the current top). */
async function filler(n: number): Promise<void> {
  const top = (await db.node.aggregate({ where: { memoryId: memory.id, nodeType: 'chat-message' }, _max: { seq: true } }))._max.seq ?? 0;
  await db.node.createMany({
    data: Array.from({ length: n }, (_, i) => {
      const seq = top + i + 1;
      const msgNum = String(seq).padStart(3, '0');
      return { id: generateId(), memoryId: memory.id, loc: `${channel.loc}:messages:${msgNum}-f`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: `filler ${seq}`, data: { authorName: 'Ada', mentions: [] } };
    }),
  });
}

/**
 * A second row at an existing message's seq, as a pre-#919 backfill left them (same envelope, its own loc). By default
 * it copies the source's createdAt; pass `createdAt` and a `loc` to build a tie that orders on createdAt first.
 */
async function duplicateSeq(seq: number, opts: { createdAt?: Date; loc?: string } = {}): Promise<void> {
  // #992: such rows can no longer be written while the per-chat seq unique is installed; cleanDb reinstalls it.
  await suspendChatSeqUniqueness(db);
  const src = await db.node.findFirstOrThrow({ where: { memoryId: memory.id, nodeType: 'chat-message', seq }, orderBy: { createdAt: 'asc' } });
  const loc = opts.loc ?? `${src.loc}-dup`;
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc.split(':').pop()!, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: src.content, data: src.data as never, createdAt: opts.createdAt ?? src.createdAt } });
}

/** Message identity: two rows at one seq differ here, so a page that repeats one and drops its sibling cannot pass. */
const ids = (page: { items: Array<{ urn: string }> }): string[] => page.items.map((m) => m.urn);

/** Count every row `node.findMany` hands back while `fn` runs on the returned context. */
function countingCtx(base: Context): { ctx: Context; rows: () => number; widest: () => number } {
  let rows = 0;
  let widest = 0;
  const node = new Proxy(db.node, {
    get(target, prop, recv) {
      if (prop === 'findMany') {
        return async (args: unknown) => {
          const out = await (target.findMany as (a: unknown) => Promise<unknown[]>)(args);
          rows += out.length;
          widest = Math.max(widest, out.length);
          return out;
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  const counted = new Proxy(db, { get: (t, p, r) => (p === 'node' ? node : Reflect.get(t, p, r)) });
  return { ctx: { ...base, db: counted as typeof db }, rows: () => rows, widest: () => widest };
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'ms-org', urn: `ms-org-${suffix}.com` } });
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
  rook = await mkWorker('Rook', holderB.id);
});

afterEach(() => {
  if (tuning && defaults) Object.assign(tuning, defaults);
  sessionKeyCache.evict('ms-8802');
});


/** One chat message URN costs 117 UTF-16 code units of a request's URN text budget (measured in the #8797 finding). */
const URN_COST = 117;

/** Seal every chat message of the memory under a session key, as the encrypted-channel tests of #2980 do. */
async function seal(): Promise<void> {
  const key = generateDataKey();
  sessionKeyCache.set('ms-8802', memory.id, key, { memoryClass: 'private' });
  await db.memory.update({ where: { id: memory.id }, data: { isEncrypted: true } });
  for (const m of await db.node.findMany({ where: { memoryId: memory.id, nodeType: 'chat-message' } })) {
    const enc = encryptNodeFieldsWithKey({ content: m.content ?? null, data: (m.data ?? null) as unknown }, key);
    await db.node.update({ where: { id: m.id }, data: { content: enc.content ?? null, data: enc.data as never } });
  }
}

describe('#8802: a mentions read that selects total loads only its page', () => {
  it('reads one page of rows, not the range, and the total is exact', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(3000);
    await humanSays(manager.id, 'ping @liam');
    await filler(5);
    const last = await humanSays(manager.id, 'again @liam');
    await filler(5);
    const { ctx: counted, rows } = countingCtx(ctx(liam.holder));
    const page = await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 1 }, counted, WITH_TOTAL);
    expect(page.items.map((m: any) => m.seq)).toEqual([last.seq]);
    expect(page.total).toBe(3);
    // The old read loaded all ~3013 rows; the count is a query now and only the page's rows are loaded.
    expect(rows()).toBeLessThanOrEqual(5);
  }, 60_000);

  it('a pure count (limit 0) loads no message rows', async () => {
    await humanSays(manager.id, '@liam a');
    await filler(1500);
    await humanSays(manager.id, '@liam b');
    const { ctx: counted, rows } = countingCtx(ctx(liam.holder));
    const page = await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 0 }, counted, WITH_TOTAL);
    expect(page).toMatchObject({ items: [], total: 2 });
    expect(rows()).toBe(0);
  }, 60_000);

  it('does not spend the request\'s URN budget on rows it only counts: the newest message keeps its urn', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(1500);
    const last = await humanSays(manager.id, 'newest @liam');
    // Room for a few hundred URNs: the old scan projected all ~1500 rows and ran out of it before the newest.
    const budget = 300 * URN_COST;
    const { page, used } = await withUrnTextBudget(budget, async () => ({
      page: await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 1 }, ctx(liam.holder), WITH_TOTAL),
      used: urnTextUsed()!,
    }));
    expect(page.total).toBe(2);
    expect(page.items.map((m: any) => m.seq)).toEqual([last.seq]);
    expect(page.items[0].urn).toEqual(expect.stringContaining(':messages:'));
    expect(used).toBeLessThanOrEqual(10 * URN_COST);
  }, 60_000);
});

describe('#8802: every other filtered read counts in batches, never the whole range at once', () => {
  // Not red on main: on a plain channel the reply filter is already in the query, so only the replies are loaded. It guards
  // that the new count keeps honouring an envelope filter next to the mentions filter.
  it('a mentions read with a reply filter (an envelope filter on a plain channel) counts only the thread', async () => {
    const parent = await humanSays(manager.id, 'thread start');
    await humanSays(manager.id, 'reply one @liam', parent.seq);
    await humanSays(manager.id, 'outside the thread @liam'); // mentions Liam but is no reply: the reply filter excludes it
    await filler(1200);
    await humanSays(manager.id, 'reply two @liam', parent.seq);
    await filler(50);
    if (tuning) tuning.batch = 200;
    const { ctx: counted, widest } = countingCtx(ctx(liam.holder));
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, replyToSeq: parent.seq, limit: 1 }, counted, WITH_TOTAL);
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].seq).toBeGreaterThan(parent.seq);
    expect(widest()).toBeLessThanOrEqual(200);
  }, 60_000);

  it('an encrypted channel: exact total, each read at most one batch wide', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(900);
    await humanSays(manager.id, 'late @liam');
    await seal();
    if (tuning) tuning.batch = 150;
    const { ctx: counted, widest } = countingCtx(ctx(liam.holder));
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 1 }, counted, WITH_TOTAL);
    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(widest()).toBeLessThanOrEqual(150);
  }, 120_000);

  it('an encrypted channel counts without emitting a URN for rows it only counts', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(900);
    const last = await humanSays(manager.id, 'late @liam');
    await seal();
    const budget = 100 * URN_COST;
    const page = await withUrnTextBudget(budget, () =>
      Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 1 }, ctx(liam.holder), WITH_TOTAL));
    expect(page.total).toBe(2);
    expect(page.items.map((m: any) => m.seq)).toEqual([last.seq]);
    expect(page.items[0].urn).toEqual(expect.stringContaining(':messages:'));
  }, 120_000);
});

describe('#8802: the SQL count selects exactly the rows the in-memory filter does', () => {
  /** A message row with a hand-made envelope, at the next seq. */
  async function raw(data: Record<string, unknown>, label: string): Promise<number> {
    const top = (await db.node.aggregate({ where: { memoryId: memory.id, nodeType: 'chat-message' }, _max: { seq: true } }))._max.seq ?? 0;
    const seq = top + 1;
    const n = String(seq).padStart(3, '0');
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: `${channel.loc}:messages:${n}-e`, name: n, nodeType: 'chat-message', seq, messageChannelId: channel.id, content: label, data: data as never } });
    return seq;
  }

  it('edge envelopes: a stamped and an unstamped broadcast, a string stamp, a team-tag broadcast, an own post, a non-array mentions', async () => {
    const env = (extra: Record<string, unknown>) => ({ authorWorkerId: rook.id, authorName: 'Rook', mentions: [], ...extra });
    const want: number[] = [];
    want.push(await raw(env({ mentions: ['liam'] }), 'direct'));
    await raw(env({ mentions: ['all'] }), 'unstamped broadcast');
    want.push(await raw(env({ mentions: ['all'], broadcastWakes: true }), 'stamped all'));
    want.push(await raw(env({ mentions: ['team'], broadcastWakes: true }), 'stamped team'));
    await raw(env({ mentions: ['team'], broadcastWakes: true, teamTagsVersion: 1 }), 'stamped team under v1 tags: not a broadcast');
    want.push(await raw(env({ mentions: ['all'], broadcastWakes: true, teamTagsVersion: 1 }), 'stamped all under v1 tags'));
    await raw(env({ mentions: ['all'], broadcastWakes: 'true' }), 'string stamp');
    want.push(await raw(env({ mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: [liam.id] }), 'v1 broadcast ids name Liam'));
    await raw(env({ mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: [rook.id] }), 'v1 broadcast ids name Rook');
    await raw({ authorWorkerId: liam.id, mentions: ['liam'] }, 'Liam\'s own post');
    await raw({ authorWorkerId: liam.id, mentions: ['all'], broadcastWakes: true }, 'Liam\'s own stamped broadcast');
    await raw({ mentions: 'liam' }, 'mentions is not an array');
    await raw({ mentions: [5, null, 'rook'] }, 'mentions holds non-strings');
    want.push(await raw({ mentions: [5, 'liam'] }, 'a string among non-strings'));
    want.push(await raw({ mentions: ['liam'] }, 'a human\'s post, no author'));
    await raw({}, 'no envelope fields');
    const sql = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 100 }, ctx(liam.holder), WITH_TOTAL);
    const memory_ = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 100 }, ctx(liam.holder), ITEMS_ONLY);
    expect(sql.items.map((m: any) => m.seq)).toEqual(want);
    expect(sql.total).toBe(want.length);
    expect(memory_.items.map((m: any) => m.seq)).toEqual(want);
  });
});

describe('#8802: the SQL count leaves out what a read never shows', () => {
  it('a deleted message is not counted and not returned', async () => {
    const a = await humanSays(manager.id, 'one @liam');
    const gone = await humanSays(manager.id, 'two @liam');
    const c = await humanSays(manager.id, 'three @liam');
    await db.node.updateMany({ where: { memoryId: memory.id, nodeType: 'chat-message', seq: gone.seq }, data: { deletedAt: new Date() } });
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 10 }, ctx(liam.holder), WITH_TOTAL);
    expect(page.items.map((m: any) => m.seq)).toEqual([a.seq, c.seq]);
    expect(page.total).toBe(2);
  });

  // SECURITY F1 (Leander, #8816): the count is raw SQL, so the tenant boundary is its own predicates, not the Prisma `where`
  // the page rows are fetched under. Each of the four below leaks another scope's mentions into `total` if dropped.
  it('counts only live chat messages of this channel in this memory: a clone elsewhere is not counted', async () => {
    const a = await humanSays(manager.id, 'one @liam');
    const b = await humanSays(manager.id, 'two @liam');
    const src = await db.node.findFirstOrThrow({ where: { memoryId: memory.id, nodeType: 'chat-message', seq: a.seq } });
    const otherMemory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared-b`, name: 'shared-b', class: 'knowledge' } });
    const clone = (over: Record<string, unknown>) => db.node.create({
      data: { id: generateId(), memoryId: memory.id, loc: `${channel.loc}:messages:clone-${generateId()}`, name: 'clone', nodeType: 'chat-message', seq: 900 + Math.floor(Math.random() * 1000), messageChannelId: channel.id, content: src.content, data: src.data as never, ...over },
    });
    await clone({ nodeType: 'info' });                                                    // not a chat message
    await clone({ loc: `team:other-channel:messages:${generateId()}` });                  // another channel's loc in the same memory
    await clone({ memoryId: otherMemory.id, messageChannelId: null });                    // another memory's row under the same loc prefix
    await clone({ deletedAt: new Date() });                                               // soft-deleted
    const page = await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 10 }, ctx(liam.holder), WITH_TOTAL);
    expect(page.items.map((m: any) => m.seq)).toEqual([a.seq, b.seq]);
    expect(page.total).toBe(2);
  });

  // QA F2 (P3, #8816): the SQL's `seq IS NOT NULL` floor for an unbounded range, as the Prisma `where` has it.
  it('an unbounded read does not count a message row with no seq', async () => {
    const a = await humanSays(manager.id, 'one @liam');
    const src = await db.node.findFirstOrThrow({ where: { memoryId: memory.id, nodeType: 'chat-message', seq: a.seq } });
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: `${channel.loc}:messages:noseq-${generateId()}`, name: 'noseq', nodeType: 'chat-message', seq: null, messageChannelId: channel.id, content: src.content, data: src.data as never } });
    const page = await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 10 }, ctx(liam.holder), WITH_TOTAL);
    expect(page.items.map((m: any) => m.seq)).toEqual([a.seq]);
    expect(page.total).toBe(1);
  });
});

// QA F1 (P2, #8816): since the URN text budget no longer charges emission from stored rows (main b6dfddc18), the budget
// pins above are regression pins only. What the PR still removes is the work: no URN is composed for a row that is only
// counted or scanned. Counted by spying on the emitters; red if the light read emits one.
describe('#8802: a URN is emitted only for the rows a read returns', () => {
  const emitted = () => (urnEmit.safeNodeUrnV2 as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    + (urnEmit.nodeUrnRoundTrips as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
  const reset = () => { (urnEmit.safeNodeUrnV2 as any).mockClear(); (urnEmit.nodeUrnRoundTrips as any).mockClear(); };

  it('the SQL count (plain channel)', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(600);
    await humanSays(manager.id, 'late @liam');
    reset();
    const page = await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 1 }, ctx(liam.holder), WITH_TOTAL);
    expect(page.total).toBe(2);
    expect(emitted()).toBeLessThanOrEqual(4); // one returned row: a round-trip check and an emit, with room for the channel's own URN
  }, 60_000);

  it('the keyset counting scan (encrypted channel)', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(600);
    await humanSays(manager.id, 'late @liam');
    await seal();
    reset();
    const page = await Q.channelMessages({}, { channelRef: channel.id, mentionsRef: liam.id, limit: 1 }, ctx(liam.holder), WITH_TOTAL);
    expect(page.total).toBe(2);
    expect(emitted()).toBeLessThanOrEqual(4);
  }, 120_000);

  it('the no-total batch scan (the CLI read)', async () => {
    await humanSays(manager.id, 'early @liam');
    await filler(600);
    await humanSays(manager.id, 'late @liam');
    reset();
    const page = await Q.teamChatMessages({}, { appRef: app.id, mentionsRef: liam.id, limit: 1 }, ctx(liam.holder), ITEMS_ONLY);
    expect(page.items).toHaveLength(1);
    expect(emitted()).toBeLessThanOrEqual(4);
  }, 60_000);
});
