/**
 * #7172 — `deliveryBatches` walks each channel once for all the workers of the page that read it.
 *
 * Each worker's eligible messages used to be one read per worker and channel, each counting every reached row above that
 * worker's mark (so the overflow and the timing are exact): a channel was scanned again for every worker watching it
 * (#7106's measure: 1,299 reads, 1.7 s at 130 workers). These pin that a page reads a channel's messages in the same
 * statements however many workers watch it, and that every batch (its text, ranges, overflow, timing and key) is the one
 * the per-worker read gave: `perWorker` below is that read, as it stood at #7174's head 60c4f994. Rows and timings are
 * measured on a production-shaped copy (the pull request), not here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { Prisma, PrismaClient } from '../../../../../generated/prisma/index.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureChannelWithRoot } from '../../../../platform/lib/channels.js';
import { appendChatMessage } from '../../../../platform/lib/chatRoot.js';
import { reachEnvelopeOf } from '../../../../platform/lib/mentionReach.js';
import { getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import {
  loadDeliveryBatches, loadDeliveryEligibility, type DeliverySelectionArgs, type EligibleDeliveryChannel, type LoadedBatch, type LoadedBatchRange,
} from '../../../lib/tickers/deliveryBatch.js';
import { renderBatch, type BatchMessage } from '../../../lib/messaging/renderBatch.js';
import { batchTiming, loadDeliverySettings } from '../../../lib/tickers/batchTiming.js';
import { batchKeyOf } from '../../../lib/tickers/wakeProof.js';
import type { AppLike } from '../../../lib/tickers/dueWakes.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { expandRulesToMembers } from '../../../../platform/test/expandRules.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let app: AppLike & { urn: string };
let agentId: string;
let manager: { id: string };
let hostKey: { id: string };

const userCtx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const keyCtx = (client: Context['db'] = db): Context =>
  ({ workerCredential: null, db: client, appId: app.id, appKeyId: hostKey.id, organizationId: org.id, roles: [] }) as Context;

type Ch = { id: string; memoryId: string; loc: string; chatRootNodeId: string };
const base = Date.now() - 3 * 3600_000;
async function say(ch: Ch, body: string, data: Record<string, unknown>): Promise<number> {
  const enc = await getMemoryEncryptionInfo(db, ch.memoryId);
  const { seq } = await appendChatMessage(db, { id: ch.chatRootNodeId, memoryId: ch.memoryId, loc: ch.loc }, enc, async ({ tx, seq, msgNum }) =>
    // Posting times rise with seq, so each worker's oldest eligible post is its own.
    tx.node.create({ data: { id: generateId(), memoryId: ch.memoryId, loc: `${ch.loc}:messages:${msgNum}`, name: msgNum, nodeType: 'chat-message', seq, messageChannelId: ch.id, content: body, createdAt: new Date(base + seq * 60_000), data: { authorName: 'Ada', ...data } } }),
    { asChannel: true });
  return seq;
}
async function worker(name: string) {
  const made = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: `${name.toLowerCase().replace(/[^a-z0-9]/g, '') || 'x'}-${generateId().slice(-6)}` }, select: { id: true, name: true } });
  await expandRulesToMembers(db); // #8887: a rule written before the Worker exists names it only once the member rows are made again
  return made;
}
async function register(workers: Array<{ id: string }>) {
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca 1', pollIntervalSeconds: 60, workers: workers.map((w) => ({ worker: w.id, family: 'claude', worktrees: [] })) } }, keyCtx());
}
let teamMemory: { id: string } | null = null;
/** A channel in the App's shared memory, or with `own` in another memory of the App's. */
async function channel(loc: string, shared: boolean, own = false): Promise<Ch> {
  const memory = own
    ? await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${loc.replace(/:/g, '-')}`, name: loc, class: 'app', appId: app.id } })
    : (teamMemory ??= await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agentId } }));
  const made = await ensureChannelWithRoot(db, { memoryId: memory.id, loc, name: loc, createdBy: manager.id });
  // A shared channel is the App's: every worker watches it. Any other is watched by the workers given a row of their own.
  if (shared) await db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: made.channel.id, role: 'BOTH' } });
  return { id: made.channel.id, memoryId: memory.id, loc, chatRootNodeId: made.rootId };
}
const watch = (ch: Ch, w: { id: string }) => db.registerEntry.create({ data: { id: generateId(), appId: app.id, channelId: ch.id, attendeeWorkerId: w.id, role: 'BOTH' } });

beforeEach(async () => {
  await cleanDb(db);
  teamMemory = null;
  const s = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'Walk', urn: `walk-${s}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 83_000_000 + Math.floor(Math.random() * 1_000_000), githubUsername: `wo-${s}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, userCtx(manager.id))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true, organizationId: true, ownerUserId: true } });
  await db.appAgent.create({ data: { appId: app.id, agentId } }); // #3628: a worker reads the App's register through an INSTALLED Agent
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  hostKey = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'attention:deliver' }, userCtx(manager.id));
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, userCtx(manager.id));
});

/** How many statements `run` sends to the database through the client it is given. */
async function statements(run: (client: PrismaClient) => Promise<unknown>): Promise<number> {
  const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  let count = 0;
  (client as any).$on('query', () => { count++; });
  try {
    await run(client);
    for (let seen = -1; seen !== count;) { seen = count; await new Promise((r) => setTimeout(r, 250)); }
    return count;
  } finally {
    await client.$disconnect();
  }
}

type Row = { seq: number; content: string | null; data: unknown; created_at: Date; oldest_posted_at: Date; total_eligible: bigint };
const oneLine = (s: string): string => s.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ');
const replyToOf = (data: unknown): number | null => {
  const v = data && typeof data === 'object' ? (data as Record<string, unknown>).replyToSeq : null;
  return typeof v === 'number' ? v : null;
};

/** One worker's read of one channel, as it stood at 60c4f994 (`eligibleMessages`): the oracle's per-worker read. */
async function eligibleOne(ch: EligibleDeliveryChannel) {
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`
    SELECT e.seq::int AS seq, n.content, n.data, e.created_at, e.oldest_posted_at, e.total_eligible
    FROM (SELECT n.id, n.seq, n.created_at, MIN(n.created_at) OVER() AS oldest_posted_at, COUNT(*) OVER() AS total_eligible
      FROM nodes n WHERE ${ch.predicate}) e JOIN nodes n ON n.id = e.id
    ORDER BY e.seq LIMIT 10`);
  const parentSeqs = [...new Set(rows.map((r) => replyToOf(r.data)).filter((s): s is number => s !== null))];
  const parents = parentSeqs.length === 0 ? [] : await db.$queryRaw<Array<{ seq: number; content: string | null; data: unknown }>>(Prisma.sql`
    SELECT n.seq::int AS seq, n.content, n.data FROM nodes n
    WHERE n.message_channel_id = ${ch.channelId} AND n.node_type = 'chat-message' AND n.deleted_at IS NULL
      AND n.seq IN (${Prisma.join(parentSeqs)})`);
  const parentOf = new Map(parents.map((p) => [p.seq, p]));
  const messages: BatchMessage[] = rows.map((r) => {
    const env = (r.data ?? {}) as Record<string, unknown>;
    const parentSeq = replyToOf(r.data);
    const p = parentSeq === null ? undefined : parentOf.get(parentSeq);
    const pEnv = (p?.data ?? {}) as Record<string, unknown>;
    return {
      channelId: ch.channelId, seq: r.seq, createdAt: r.created_at,
      authorName: typeof env.authorName === 'string' ? env.authorName : 'unknown', body: r.content ?? '', parentSeq,
      parent: p ? { seq: p.seq, authorName: typeof pEnv.authorName === 'string' ? pEnv.authorName : 'unknown', excerpt: oneLine(p.content ?? '') } : null,
      mentions: reachEnvelopeOf(r.data).mentions as string[],
    };
  });
  return { messages, totalEligible: Number(rows[0]?.total_eligible ?? 0), oldestPostedAt: rows[0]?.oldest_posted_at ?? null };
}

/** `loadDeliveryBatches` as it stood at 60c4f994: the same eligibility, then one read per worker and channel. The oracle. */
async function perWorker(args: DeliverySelectionArgs): Promise<LoadedBatch[]> {
  const { workers } = await loadDeliveryEligibility(args);
  const now = args.now ?? new Date();
  const settings = await loadDeliverySettings(db, args.app.id);
  const batches: LoadedBatch[] = [];
  for (const w of workers) {
    const messages: BatchMessage[] = [];
    let totalEligible = 0;
    let oldestPostedAt: Date | null = null;
    const incarnationOf = new Map<string, number>();
    const markOf = new Map<string, number>();
    for (const ch of w.channels) {
      incarnationOf.set(ch.channelId, ch.incarnation);
      markOf.set(ch.channelId, ch.mark);
      const eligible = await eligibleOne(ch);
      messages.push(...eligible.messages);
      totalEligible += eligible.totalEligible;
      if (eligible.oldestPostedAt && (!oldestPostedAt || eligible.oldestPostedAt < oldestPostedAt)) oldestPostedAt = eligible.oldestPostedAt;
    }
    if (messages.length === 0) continue;
    const timing = batchTiming(settings, { oldestPostedAt: oldestPostedAt! });
    if (timing.deliverAfter.getTime() > now.getTime()) continue;
    const out = renderBatch({ workerName: w.workerName, messages, totalEligible });
    const ranges: LoadedBatchRange[] = out.ranges.map((r) => ({ ...r, incarnation: incarnationOf.get(r.channelId)!, fromSeq: markOf.get(r.channelId)! + 1 }));
    batches.push({
      workerId: w.workerId, workerName: w.workerName, text: out.text, renderHash: out.renderHash,
      batchKey: batchKeyOf({ workerId: w.workerId, renderHash: out.renderHash, channels: ranges.map((r) => ({ channelId: r.channelId, incarnation: r.incarnation, from: r.fromSeq, through: r.throughSeq, seqs: r.seqs })) }),
      deliverAfter: timing.deliverAfter, busyDeadline: timing.busyDeadline, interrupt: false, ranges, overflow: out.overflow,
    });
  }
  return batches;
}

describe('#7172 — every batch is the one the per-worker read gave', () => {
  it('for workers above, at and below each other\'s marks, own posts, broadcasts, replies, overflow, and an encrypted channel left out', async () => {
    const team = await channel('chats:team', true);
    const side = await channel('chats:side', false);
    const sealed = await channel('chats:sealed', false, true);
    const kit = await worker('Kit');
    const mo = await worker('Mo');
    const ox = await worker('Ox');
    const ad = await worker('Ad');
    const zed = await worker('Zed');
    // Kit! shares Kit's mention token ('kit'), so one token names two readers; Kit's own posts reach Kit! and not Kit.
    const kit2 = await worker('Kit!');
    await watch(side, kit); await watch(side, mo); await watch(side, zed);
    await watch(sealed, kit); await watch(sealed, ox);

    // 36 team messages, six kinds in turn. Kit's own posts mention it; an unstamped 'all' reaches no one; a legacy stamped
    // 'team' reaches everyone; a v1 broadcast to Zed's id does not reach it here (delivery passes no worker ids).
    for (let i = 1; i <= 36; i++) {
      const kind = i % 6;
      if (kind === 0) await say(team, `stamped all ${i}`, { mentions: ['all'], broadcastWakes: true });
      if (kind === 1) await say(team, `kit and mo ${i}`, { mentions: ['kit', 'mo'] });
      if (kind === 2) await say(team, `by kit ${i}`, { mentions: ['kit', 'ox'], authorWorkerId: kit.id, authorName: 'Kit' });
      if (kind === 3) await say(team, `ox and ad, a reply ${i}`, { mentions: ['ox', 'ad'], replyToSeq: i === 33 ? 999 : i - 2 });
      if (kind === 4) await say(team, `unstamped all ${i}\nsecond line`, { mentions: ['all'] });
      if (kind === 5) await say(team, i === 11 ? `v1 to zed ${i}` : `team ${i}`, i === 11
        ? { mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: [zed.id] }
        : { mentions: ['team'], broadcastWakes: true });
    }
    // A deleted message that would reach Kit and Mo.
    await db.node.updateMany({ where: { messageChannelId: team.id, seq: 7 }, data: { deletedAt: new Date() } });
    for (let i = 1; i <= 6; i++) await say(side, `side ${i}`, { mentions: i % 2 ? ['kit', 'zed'] : ['mo'], ...(i === 4 ? { replyToSeq: 1 } : {}) });
    for (let i = 1; i <= 3; i++) await say(sealed, `sealed ${i}`, { mentions: ['kit', 'ox'] });
    await register([kit, mo, ox, ad, zed, kit2]);
    // Readable while plaintext, so it is the encryption that keeps it out below.
    const oxChannels = async () => (await loadDeliveryEligibility({ ctx: keyCtx(), app, hostId: 'orca1' })).workers.find((w) => w.workerId === ox.id)!.channels.map((c) => c.channelId);
    expect(await oxChannels()).toContain(sealed.id);
    await db.memory.update({ where: { id: sealed.memoryId }, data: { isEncrypted: true } });
    expect(await oxChannels()).toEqual([team.id]);

    // Marks on the team channel: Kit has read to 5; Mo was delivered through 12; Ox through 12 in an older incarnation (so 0)
    // but has read to 12, level with Mo; Ad has read to 30, above everyone; Zed has none. On the side channel Mo has read all.
    const read = (w: { id: string }, ch: Ch, seq: number) => db.channelReadState.create({ data: { id: generateId(), workerId: w.id, channelId: ch.id, lastSeenSeq: seq } });
    const delivered = (w: { id: string }, ch: Ch, seq: number, incarnation: number) =>
      db.workerDeliveryChannel.create({ data: { workerId: w.id, channelId: ch.id, channelIncarnation: incarnation, deliveredThroughSeq: seq, deliveredAt: new Date() } });
    await read(kit, team, 5);
    await delivered(mo, team, 12, 1);
    await delivered(ox, team, 12, 99);
    await read(ox, team, 12);
    await read(ad, team, 30);
    await read(kit2, team, 20);
    await read(mo, side, 6);

    const now = new Date();
    const walked = (await loadDeliveryBatches({ ctx: keyCtx(), app, hostId: 'orca1', now })).batches;
    const oracle = await perWorker({ ctx: keyCtx(), app, hostId: 'orca1', now });
    expect(walked).toEqual(oracle);

    // Not an empty or a uniform comparison: six workers with batches, overflow for some and not others, replies with their
    // parents, two channels in Kit's batch, and the sealed channel in none.
    const of = (w: { id: string }) => walked.find((b) => b.workerId === w.id);
    expect(walked.map((b) => b.workerName).sort()).toEqual(['Ad', 'Kit', 'Kit!', 'Mo', 'Ox', 'Zed']);
    expect(of(kit2)!.text).toContain('by kit 26');
    expect(of(kit)!.overflow).toBeGreaterThan(0);
    expect(of(ad)!.overflow).toBe(0);
    expect(new Set(walked.map((b) => b.overflow)).size).toBeGreaterThan(2);
    expect(of(kit)!.ranges.map((r) => r.channelId).sort()).toEqual([team.id, side.id].sort());
    expect(of(ox)!.ranges.map((r) => r.channelId)).toEqual([team.id]);
    expect(of(kit)!.text).not.toContain('by kit');
    expect(of(ox)!.text).toContain('by kit');
    expect(of(ox)!.text).toContain('ox and ad, a reply 15');
    expect(walked.some((b) => b.text.includes('unstamped all'))).toBe(false);
    expect(walked.some((b) => b.text.includes('sealed'))).toBe(false);
    expect(walked.some((b) => b.text.includes('v1 to zed'))).toBe(false);
    expect(new Set(walked.map((b) => b.deliverAfter.getTime())).size).toBeGreaterThan(2);

    // The same in self mode, one worker at a time.
    for (const w of [kit, mo, ox, ad, zed, kit2]) {
      const self = { ctx: keyCtx(), app, hostId: null, workerIds: [w.id], now };
      expect((await loadDeliveryBatches(self)).batches).toEqual(await perWorker(self));
    }
  });
});

describe('#7172 — the walk pairs a message with exactly the readers it reaches, on every reach path', () => {
  it('a worker named Constructor, and each branch of mentionReachSql, give the per-worker read', async () => {
    const team = await channel('chats:team', true);
    // 'constructor' is a key every plain object inherits: a token map must not find a reader under it that is not there.
    const con = await worker('Constructor');
    const kit = await worker('Kit');
    const posts: Array<[string, Record<string, unknown>]> = [
      ['direct', { mentions: ['constructor'] }],
      ['v1-all', { mentions: ['all'], broadcastWakes: true, teamTagsVersion: 1 }],
      ['v1-team', { mentions: ['team'], broadcastWakes: true, teamTagsVersion: 1 }],
      ['string-stamp', { mentions: ['all'], broadcastWakes: 'true' }],
      ['not-a-list', { mentions: 'kit', broadcastWakes: true }],
      ['non-string', { mentions: [5, 'kit'] }],
      ['twice', { mentions: ['kit', 'kit'] }],
      ['upper', { mentions: ['KIT'] }],
      ['v1-ids', { mentions: [], teamTagsVersion: 1, teamBroadcastWorkerIds: [kit.id], broadcastWakes: true }],
      ['no-mentions', { broadcastWakes: true }],
      ['v2-all', { mentions: ['all'], broadcastWakes: true, teamTagsVersion: 2 }],
      ['legacy-team', { mentions: ['team'], broadcastWakes: true }],
      ['by-constructor', { mentions: ['constructor', 'kit'], authorWorkerId: con.id, authorName: 'Constructor' }],
    ];
    for (const [label, data] of posts) await say(team, `[${label}]`, data);
    await register([con, kit]);

    const now = new Date();
    const walked = (await loadDeliveryBatches({ ctx: keyCtx(), app, hostId: 'orca1', now })).batches;
    expect(walked).toEqual(await perWorker({ ctx: keyCtx(), app, hostId: 'orca1', now }));
    // Fewer than ten each, so the text shows every reached message and the comparison misses none.
    const reached = (w: { id: string }) => posts.map(([l]) => l).filter((l) => walked.find((b) => b.workerId === w.id)!.text.includes(`[${l}]`));
    expect(reached(con)).toEqual(['direct', 'v1-all', 'v2-all', 'legacy-team']);
    expect(reached(kit)).toEqual(['v1-all', 'non-string', 'twice', 'v2-all', 'legacy-team', 'by-constructor']);
    expect(walked.find((b) => b.workerId === kit.id)!.overflow).toBe(0);
    for (const w of [con, kit]) {
      const self = { ctx: keyCtx(), app, hostId: null, workerIds: [w.id], now };
      expect((await loadDeliveryBatches(self)).batches).toEqual(await perWorker(self));
    }
  });
});

describe('#7172 — a page reads a channel\'s messages in the same statements however many workers watch it', () => {
  it('twelve workers watching two channels take as many statements as two', async () => {
    const team = await channel('chats:team', true);
    const side = await channel('chats:side', true);
    const names = Array.from({ length: 12 }, (_, i) => `W${i}`);
    for (const ch of [team, side]) {
      const first = await say(ch, `hello ${ch.loc}`, { mentions: names.map((x) => x.toLowerCase()) });
      // A reply, so the parent read is counted too.
      await say(ch, `reply ${ch.loc}`, { mentions: ['all'], broadcastWakes: true, replyToSeq: first });
    }
    const ws = [await worker(names[0]!), await worker(names[1]!)];
    await register(ws);
    const now = new Date();
    const two = await statements((c) => loadDeliveryBatches({ ctx: keyCtx(c), app, hostId: 'orca1', now }));
    for (const name of names.slice(2)) ws.push(await worker(name));
    await register(ws);
    const twelve = await statements((c) => loadDeliveryBatches({ ctx: keyCtx(c), app, hostId: 'orca1', now }));
    // Counted through the client the read was given, so never 0 = 0.
    expect(two).toBeGreaterThan(0);
    expect(twelve).toBe(two);
    const page = await loadDeliveryBatches({ ctx: keyCtx(), app, hostId: 'orca1', now });
    expect(page.batches).toHaveLength(12);
    expect(page.batches.every((b) => b.ranges.length === 2 && b.text.includes('reply'))).toBe(true);
  });
});
