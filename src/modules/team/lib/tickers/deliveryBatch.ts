// S1 (#2017, cor:agt:080:22–:26) — the ready-to-deliver batches for the workers of ONE host.
//
// Loading and eligibility only. The text is src/modules/team/lib/messaging/renderBatch.ts's (the only renderer); the signed id and the
// acknowledgement are src/modules/team/lib/tickers/wakeProof.ts and acknowledge.ts (slice b); the host-key gate is the resolver's.
// Nothing here writes, and nothing here is a proof: a batch is DERIVED from the marks and the stored messages every time
// it is read (D-2026-10-16-001), so a crash before the acknowledgement re-derives the same ranges and text.
//
// WHO SEES WHAT (cor:agt:080:23): a worker is included only when it is registered, live, on this host's registration; a
// channel only when BOTH the worker's holder and the caller may read its memory; a channel of an ENCRYPTED memory is
// omitted entirely (Holger's ruling, decisions:2026-10-18-holger-rulings-to-vera): its text is never carried here. A
// message is eligible when it REACHES the worker (src/modules/platform/lib/mentionReach.ts, the one S4 predicate) and lies above both the
// read position and the delivered-through mark of the channel's current incarnation.

import { appUrnIfNameless, workerDisplayName } from '../../../platform/lib/workerDisplayName.js';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { getAccessibleMemoryIds } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { collectRegisterRows, collectWorkersRegisterRows } from '../../../platform/lib/resolveRegister.js';
import { mentionTokenOf } from '../../../platform/lib/mentionToken.js';
import { workerMentionTokens } from '../../../platform/lib/workerMentionTokens.js';
import { reachEnvelopeOf, mentionReachSql } from '../../../platform/lib/mentionReach.js';
import { renderBatch, type BatchMessage } from '../messaging/renderBatch.js';
import { Prisma } from '../../../../generated/prisma/index.js';
import { batchTiming, loadDeliverySettings } from './batchTiming.js';
import { holderAccess, mayRead, type AppLike } from './dueWakes.js';
import { batchKeyOf, type BatchProof } from './wakeProof.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

export const DELIVERY_BATCHES_PAGE_DEFAULT = 20;
export const DELIVERY_BATCHES_PAGE_MAX = 200;
/** A global batch selects at most ten; no channel can contribute an eleventh.
 * Count all reached rows before this cap so overflow is exact without loading their bodies. */
const ELIGIBLE_READ_LIMIT = 10;

export type LoadedBatchRange = { channelId: string; incarnation: number; fromSeq: number; throughSeq: number; seqs: number[] };

export type LoadedBatch = {
  workerId: string;
  workerName: string;
  text: string;
  renderHash: string;
  /** Stable across reads while the eligible messages are unchanged; NOT a proof (the signed id is slice b's). */
  batchKey: string;
  deliverAfter: Date;
  busyDeadline: Date;
  interrupt: false;
  ranges: LoadedBatchRange[];
  overflow: number;
};

export type LoadedBatchPage = { batches: LoadedBatch[]; nextAfter: string | null };

type Row = { seq: number; content: string | null; data: unknown; created_at: Date; oldest_posted_at: Date; total_eligible: bigint };

const oneLine = (s: string): string => s.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ');

/**
 * The batches due now for the workers registered on `hostId`. `ctx` is the caller (a host key); the caller's reading
 * right is one of the two readers a channel must pass.
 *
 * SELF MODE (R57, cor:agt:080:22): `hostId` null selects exactly one worker, `workerIds: [self]`, WITHOUT the host-registration
 * join (a worker no host launches is still entitled to its own batches). The caller's gate (a live session of that very
 * worker) is the resolver's and runs before this; every other rule is the same pipeline.
 */
export type DeliverySelectionArgs = {
  ctx: ContextBase; app: AppLike; hostId: string | null; now?: Date;
  workerIds?: string[] | null; first?: number | null; after?: string | null;
};
/** `lo` is the seq the channel's messages are read above (the higher of the read position and the delivered mark); `predicate`
 * is {@link reachedSql} for this worker from `lo`, over `n`. */
export type EligibleDeliveryChannel = { channelId: string; incarnation: number; mark: number; lo: number; predicate: Prisma.Sql };
export type EligibleDeliveryWorker = {
  workerId: string; workerName: string; token: string; channels: EligibleDeliveryChannel[];
};

/** Shared authority/eligibility core for rendered batches and complete metadata enumeration.
 * Predicates are server-local SQL, never a transport DTO. Neither path may widen the selected channels or reparse reach.
 * Entry authentication and a consistent transaction/snapshot are the caller's responsibility.
 */
export async function loadDeliveryEligibility(args: DeliverySelectionArgs): Promise<{ workers: EligibleDeliveryWorker[]; nextAfter: string | null }> {
  const { ctx, app, hostId } = args;
  const db = ctx.db;
  const first = Math.min(Math.max(args.first ?? DELIVERY_BATCHES_PAGE_DEFAULT, 1), DELIVERY_BATCHES_PAGE_MAX);

  let registrationId: string | null = null;
  if (hostId === null) {
    if (!args.workerIds || args.workerIds.length !== 1) throw new Error('self mode selects exactly one worker');
  } else {
    const registration = await db.hostRegistration.findFirst({ where: { appId: app.id, hostId, lostAt: null }, select: { id: true } });
    if (!registration) return { workers: [], nextAfter: null };
    registrationId = registration.id;
  }
  const workers = await db.worker.findMany({
    where: {
      appId: app.id,
      retiredAt: null,
      ...(registrationId ? { launchableVia: { some: { registrationId } } } : {}),
      AND: [
        ...(args.workerIds ? [{ id: { in: args.workerIds } }] : []),
        ...(args.after ? [{ id: { gt: args.after } }] : []),
      ],
    },
    orderBy: { id: 'asc' },
    take: first + 1,
    select: { id: true, name: true, slug: true, heldByUserId: true },
  });
  const hasMore = workers.length > first;
  const page = workers.slice(0, first);
  const nextAfter = hasMore ? page[page.length - 1]!.id : null;
  if (page.length === 0) return { workers: [], nextAfter };
  const appUrn = await appUrnIfNameless(db, app.id, page); // #8827: a nameless Worker shows its URN

  // #7106: everything below is read once for the page, not once per worker: the caller's reading right and each holder's
  // (as before), the registers, the channels, the read positions and the delivered marks. Each worker then takes its own
  // rows from these, so its channels, marks and predicates are the ones its own reads gave.
  const readers = await readDeliveryReaders(ctx);
  const tokenOf = new Map(page.map((w) => [w.id, mentionTokenOf(w.name)]));
  // #8884: every token that reaches the worker, a name it gave up included until another takes it.
  const tokensOf = await workerMentionTokens(db, page);
  const named = page.filter((w) => tokenOf.get(w.id));
  const registers = await collectWorkersRegisterRows(db, named.map((w) => w.id));
  const channelIdsOf = new Map(named.map((w) => [w.id, [...new Set((registers.get(w.id) ?? []).filter((r) => r.role !== 'POST').map((r) => r.channelId))]]));
  const allChannelIds = [...new Set([...channelIdsOf.values()].flat())];
  const watching = named.filter((w) => channelIdsOf.get(w.id)!.length > 0).map((w) => w.id);
  const [channelRows, seenRows, deliveredRows] = allChannelIds.length === 0 ? [[], [], []] : await Promise.all([
    policyChannels(db, allChannelIds),
    db.channelReadState.findMany({ where: { workerId: { in: watching }, channelId: { in: allChannelIds } }, select: { workerId: true, channelId: true, lastSeenSeq: true } }),
    db.workerDeliveryChannel.findMany({ where: { workerId: { in: watching }, channelId: { in: allChannelIds } } }),
  ]);
  const seenOf = new Map(seenRows.map((r) => [`${r.workerId}:${r.channelId}`, r.lastSeenSeq]));
  const deliveredOf = new Map(deliveredRows.map((d) => [`${d.workerId}:${d.channelId}`, d]));
  const selected: EligibleDeliveryWorker[] = [];

  for (const w of named) {
    const token = tokenOf.get(w.id)!;
    const channelIds = channelIdsOf.get(w.id)!;
    if (channelIds.length === 0) continue;
    const mine = new Set(channelIds);
    const channels = await admitChannels(readers, app, w, channelRows.filter((c) => mine.has(c.id)));

    const eligibleChannels: EligibleDeliveryChannel[] = [];
    for (const ch of channels) {
      const d = deliveredOf.get(`${w.id}:${ch.id}`);
      const mark = d && d.channelIncarnation === ch.incarnation ? d.deliveredThroughSeq : 0;
      const lo = Math.max(seenOf.get(`${w.id}:${ch.id}`) ?? 0, mark);
      if (ch.lastSeq <= lo) continue;
      eligibleChannels.push({ channelId: ch.id, incarnation: ch.incarnation, mark, lo,
        predicate: Prisma.sql`n.message_channel_id = ${ch.id}
          AND n.node_type = 'chat-message' AND n.deleted_at IS NULL AND n.seq > ${lo}
          AND ${reachedSql(Prisma.sql`n.data`, Prisma.sql`${JSON.stringify(w.id)}::jsonb`, Prisma.sql`${tokensOf.get(w.id)!}::text[]`)}` });
    }
    selected.push({ workerId: w.id, workerName: workerDisplayName(w, appUrn), token, channels: eligibleChannels });
  }
  return { workers: selected, nextAfter };
}

/**
 * Does the message whose envelope is `data` reach a worker: not its own post (`author`, the worker id as jsonb) and
 * addressed to its mention `tokens` ({@link mentionReachSql}). The one definition behind both a worker's own `predicate`
 * and the walk of a channel for several workers ({@link eligibleMessagesOfChannel}), so the two cannot differ.
 */
function reachedSql(data: Prisma.Sql, author: Prisma.Sql, tokens: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${data} -> 'authorWorkerId') IS DISTINCT FROM ${author}
          AND ${mentionReachSql(data, tokens)}`;
}

/**
 * The two readers a channel must pass (cor:agt:080:23): the caller's reading right and each holder's, read through the shared
 * gate. #7106: built once and used for every worker a call handles: once per page by a batch read, once per transaction by
 * an acknowledgement, never once per worker or per batch. `ctx` is the context the sets were read in.
 */
export type DeliveryReaders = { ctx: ContextBase; callerIds: string[]; holderCache: Map<string, Set<string> | 'all' | null> };

function readDeliveryReaders(ctx: ContextBase): Promise<DeliveryReaders> {
  return getAccessibleMemoryIds(ctx).then((callerIds) => ({ ctx, callerIds, holderCache: new Map() }));
}

/**
 * #7106: one call's reading rights, kept per context: the first ask in a context reads them, every later ask in that same
 * context gets them back, and a new context (a new transaction, so a retried one too) reads them again. An acknowledgement
 * makes one per call and asks it with each batch's transaction context. It keeps the promise, so a failed read stays failed
 * for that context: the transaction it belongs to has failed with it.
 */
export function deliveryReadersMemo(): (ctx: ContextBase) => Promise<DeliveryReaders> {
  const byCtx = new WeakMap<ContextBase, Promise<DeliveryReaders>>();
  return (ctx) => {
    let readers = byCtx.get(ctx);
    if (!readers) { readers = readDeliveryReaders(ctx); byCtx.set(ctx, readers); }
    return readers;
  };
}

type PolicyChannel = { id: string; memoryId: string; lastSeq: number; incarnation: number; memory: { isEncrypted: boolean } };

function policyChannels(db: DbClient, channelIds: string[]): Promise<PolicyChannel[]> {
  return db.channel.findMany({
    where: { id: { in: channelIds }, deletedAt: null },
    select: { id: true, memoryId: true, lastSeq: true, incarnation: true, memory: { select: { isEncrypted: true } } },
  });
}

/** The live channels of `channels` that are not encrypted and that both the caller and the worker's holder may read. */
async function admitChannels(readers: DeliveryReaders, app: AppLike, worker: { heldByUserId: string | null }, channels: PolicyChannel[]): Promise<PolicyChannel[]> {
  const holder = worker.heldByUserId ? await holderAccess(readers.ctx, app, worker.heldByUserId, readers.holderCache) : 'all';
  return channels.filter(c => !c.memory.isEncrypted && readers.callerIds.includes(c.memoryId) && mayRead(holder, c.memoryId));
}

/** Current channel policy shared by rendering and BOTH proof-ack arms.
 * Deliberately ignores read/delivery marks: a repeated ack still has authority
 * after its own mark moved. The caller supplies a fresh transaction context; `readersFor` gives the reading rights for it
 * (a {@link deliveryReadersMemo}, so the batches of one acknowledgement read them once); without it they are read here.
 */
export async function loadDeliveryChannelPolicy(
  ctx: ContextBase,
  app: AppLike,
  worker: { id: string; heldByUserId: string | null },
  readersFor: (ctx: ContextBase) => Promise<DeliveryReaders> = readDeliveryReaders,
) {
  const rows = (await collectRegisterRows(ctx.db, { workerId: worker.id }))?.rows ?? [];
  const channelIds = [...new Set(rows.filter(r => r.role !== 'POST').map(r => r.channelId))];
  if (!channelIds.length) return [];
  return admitChannels(await readersFor(ctx), app, worker, await policyChannels(ctx.db, channelIds));
}

export async function loadDeliveryBatches(args: DeliverySelectionArgs): Promise<LoadedBatchPage> {
  const { workers, nextAfter } = await loadDeliveryEligibility(args);
  if (!workers.length) return { batches: [], nextAfter };
  const now = args.now ?? new Date();
  const settings = await loadDeliverySettings(args.ctx.db, args.app.id);
  // #7172: each channel is walked once for every worker of the page that reads it, not once per worker.
  const readersOf = new Map<string, ChannelReader[]>();
  for (const w of workers) for (const ch of w.channels) {
    const list = readersOf.get(ch.channelId) ?? [];
    list.push({ workerId: w.workerId, token: w.token, lo: ch.lo });
    readersOf.set(ch.channelId, list);
  }
  const eligibleOf = new Map<string, EligibleOfChannel>();
  for (const [channelId, readers] of readersOf) {
    for (const [workerId, eligible] of await eligibleMessagesOfChannel(args.ctx.db, channelId, readers)) eligibleOf.set(`${workerId}:${channelId}`, eligible);
  }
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
      const eligible = eligibleOf.get(`${w.workerId}:${ch.channelId}`)!;
      messages.push(...eligible.messages);
      totalEligible += eligible.totalEligible;
      if (eligible.oldestPostedAt && (!oldestPostedAt || eligible.oldestPostedAt < oldestPostedAt)) {
        oldestPostedAt = eligible.oldestPostedAt;
      }
    }
    if (messages.length === 0) continue;

    // Timing follows every eligible post, not only the seq-prefix body sample.
    const timing = batchTiming(settings, { oldestPostedAt: oldestPostedAt! });
    if (timing.deliverAfter.getTime() > now.getTime()) continue;

    const out = renderBatch({ workerName: w.workerName, messages, totalEligible });
    // The range starts right after the delivered mark: the messages below the first rendered one that do not reach the worker
    // (its own posts, chatter) are covered by the acknowledgement, and no eligible one above the last rendered one is.
    const ranges: LoadedBatchRange[] = out.ranges.map((r) => ({
      ...r, incarnation: incarnationOf.get(r.channelId)!, fromSeq: markOf.get(r.channelId)! + 1,
    }));
    batches.push({
      workerId: w.workerId,
      workerName: w.workerName,
      text: out.text,
      renderHash: out.renderHash,
      batchKey: batchKeyOf({
        workerId: w.workerId, renderHash: out.renderHash,
        channels: ranges.map((r) => ({ channelId: r.channelId, incarnation: r.incarnation, from: r.fromSeq, through: r.throughSeq, seqs: r.seqs })),
      }),
      deliverAfter: timing.deliverAfter,
      busyDeadline: timing.busyDeadline,
      interrupt: false,
      ranges,
      overflow: out.overflow,
    });
  }
  return { batches, nextAfter };
}

/** One admission definition for exact counting; rendering applies the same rule through {@link reachedSql}. */
function admittedDeliveryPredicate(ch: EligibleDeliveryChannel): Prisma.Sql {
  return ch.predicate;
}

/** Exact pre-cap C7 total for one authorized self selection, at the caller's snapshot/asOf. Never renders or signs. */
export async function loadPendingDeliverySummary(args: DeliverySelectionArgs): Promise<number> {
  if (args.hostId !== null || args.workerIds?.length !== 1) throw new Error('Footer requires one self worker');
  const { workers, nextAfter } = await loadDeliveryEligibility({ ...args, first: 1 });
  if (nextAfter !== null) throw new Error('Incomplete footer selection');
  const now = args.now ?? new Date();
  const settings = await loadDeliverySettings(args.ctx.db, args.app.id);
  let total = 0;
  for (const worker of workers) {
    if (worker.channels.length === 0) continue;
    // Channel predicates are disjoint (each fixes n.message_channel_id); OR counts every reached row once.
    // One plain aggregate avoids per-channel round trips and windowing every row of a large backlog.
    const predicates = worker.channels.map(channel => Prisma.sql`(${admittedDeliveryPredicate(channel)})`);
    const [row] = await args.ctx.db.$queryRaw<Array<{ total: bigint; oldest: Date | null }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS total, MIN(n.created_at) AS oldest FROM nodes n
      WHERE ${Prisma.join(predicates, ' OR ')}`);
    const count = Number(row?.total);
    if (!Number.isSafeInteger(count) || count < 0) throw Object.assign(new Error('Unsafe footer count'), { code: 'FOOTER_UNSAFE_COUNT' });
    if (row.oldest && batchTiming(settings, { oldestPostedAt: row.oldest }).deliverAfter <= now) total += count;
    if (!Number.isSafeInteger(total)) throw Object.assign(new Error('Unsafe footer count'), { code: 'FOOTER_UNSAFE_COUNT' });
  }
  return total;
}

type ChannelReader = { workerId: string; token: string; lo: number };
type EligibleOfChannel = { messages: BatchMessage[]; totalEligible: number; oldestPostedAt: Date | null };
type WalkRow = Row & { i: number };

/**
 * #7172: for each of `readers`, the first {@link ELIGIBLE_READ_LIMIT} messages of a plaintext channel above its `lo` that
 * reach it, with their reply parent when it is in the channel, its exact count of such messages and the oldest one's
 * posting time. The channel is walked ONCE for all of them, from the lowest `lo`: the rows that reach any of their tokens
 * are kept (an exact superset: {@link mentionReachSql} over a token set is the union over its tokens). Each kept row is
 * paired with the readers its mention list names, and a row stamped `broadcastWakes` with every reader, each above that
 * reader's own `lo` (a superset again: with no worker ids, {@link mentionReachSql} holds for a token only when the list
 * holds it or the row is stamped). Testing every row against every reader instead cost 24 M pairs at 130 workers. Each
 * pair is then judged by {@link reachedSql}, the rule each worker's own `predicate` applies. Read per worker, each read counted
 * every reached row above its own mark, so a channel was scanned once for every worker watching it (#7106's measure:
 * 1,299 reads, 1.7 s for 130 workers).
 */
async function eligibleMessagesOfChannel(db: DbClient, channelId: string, readers: ChannelReader[]): Promise<Map<string, EligibleOfChannel>> {
  const probes = readers.map((r, i) => ({ i, lo: r.lo, author: JSON.stringify(r.workerId), tokens: [r.token] }));
  const tokens = [...new Set(readers.map((r) => r.token))];
  // Token -> [[reader, lo], ...]: a mention finds its readers by one key lookup per row, with no join for the planner to
  // misjudge (a materialized CTE is estimated at a row or two, and a join planned on that ran 2 s at 130 workers).
  // A Map, not a plain object: a token is a worker's name, and 'constructor' is a key every plain object already has.
  const readersByToken = new Map<string, Array<[number, number]>>();
  probes.forEach((r) => {
    const list = readersByToken.get(r.tokens[0]!) ?? [];
    list.push([r.i, r.lo]);
    readersByToken.set(r.tokens[0]!, list);
  });
  const rows = await db.$queryRaw<WalkRow[]>(Prisma.sql`
    WITH p AS MATERIALIZED (
      SELECT x.i, x.lo, x.author::jsonb AS author, x.tokens FROM jsonb_to_recordset(${JSON.stringify(probes)}::jsonb) AS x(i int, lo int, author text, tokens text[])),
    m AS MATERIALIZED (
      SELECT n.id, n.seq, n.created_at, n.data FROM nodes n
      WHERE n.message_channel_id = ${channelId} AND n.node_type = 'chat-message' AND n.deleted_at IS NULL
        AND n.seq > (SELECT min(lo) FROM p) AND ${mentionReachSql(Prisma.sql`n.data`, Prisma.sql`${tokens}::text[]`)}),
    pairs AS (
      SELECT (r.v ->> 0)::int AS i, m.id FROM m
        CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.data -> 'mentions') = 'array' THEN m.data -> 'mentions' ELSE '[]'::jsonb END) AS t(k)
        CROSS JOIN LATERAL jsonb_array_elements(${JSON.stringify(Object.fromEntries(readersByToken))}::jsonb -> t.k) AS r(v)
      WHERE m.seq > (r.v ->> 1)::int
      UNION
      SELECT p.i, m.id FROM m JOIN p ON m.seq > p.lo WHERE (m.data -> 'broadcastWakes') = 'true'::jsonb),
    hits AS (
      SELECT p.i, n.id, n.seq, n.created_at, row_number() OVER (PARTITION BY p.i ORDER BY n.seq) AS nth,
        MIN(n.created_at) OVER (PARTITION BY p.i) AS oldest_posted_at, COUNT(*) OVER (PARTITION BY p.i) AS total_eligible
      FROM pairs JOIN p ON p.i = pairs.i JOIN m n ON n.id = pairs.id
      -- Each reader's own lo again, so the judge alone keeps a reader to its own window, whatever the pairs let through.
      WHERE n.seq > p.lo AND ${reachedSql(Prisma.sql`n.data`, Prisma.sql`p.author`, Prisma.sql`p.tokens`)})
    SELECT h.i, h.seq::int AS seq, x.content, x.data, h.created_at, h.oldest_posted_at, h.total_eligible
    FROM hits h JOIN nodes x ON x.id = h.id
    WHERE h.nth <= ${ELIGIBLE_READ_LIMIT}
    ORDER BY h.i, h.seq`);
  const parentSeqs = [...new Set(rows.map((r) => replyToOf(r.data)).filter((s): s is number => s !== null))];
  const parents = parentSeqs.length === 0 ? [] : await db.$queryRaw<Array<{ seq: number; content: string | null; data: unknown }>>(Prisma.sql`
    SELECT n.seq::int AS seq, n.content, n.data FROM nodes n
    WHERE n.message_channel_id = ${channelId} AND n.node_type = 'chat-message' AND n.deleted_at IS NULL
      AND n.seq IN (${Prisma.join(parentSeqs)})`);
  const parentOf = new Map(parents.map((p) => [p.seq, p]));
  const out = new Map<string, EligibleOfChannel>(readers.map((r) => [r.workerId, { messages: [], totalEligible: 0, oldestPostedAt: null }]));
  for (const r of rows) {
    const eligible = out.get(readers[r.i]!.workerId)!;
    if (eligible.messages.length === 0) { eligible.totalEligible = Number(r.total_eligible); eligible.oldestPostedAt = r.oldest_posted_at; }
    const env = (r.data ?? {}) as Record<string, unknown>;
    const parentSeq = replyToOf(r.data);
    const p = parentSeq === null ? undefined : parentOf.get(parentSeq);
    const pEnv = (p?.data ?? {}) as Record<string, unknown>;
    eligible.messages.push({
      channelId,
      seq: r.seq,
      createdAt: r.created_at,
      authorName: typeof env.authorName === 'string' ? env.authorName : 'unknown',
      body: r.content ?? '',
      parentSeq,
      parent: p ? { seq: p.seq, authorName: typeof pEnv.authorName === 'string' ? pEnv.authorName : 'unknown', excerpt: oneLine(p.content ?? '') } : null,
      mentions: reachEnvelopeOf(r.data).mentions as string[],
    });
  }
  return out;
}

const replyToOf = (data: unknown): number | null => {
  const v = data && typeof data === 'object' ? (data as Record<string, unknown>).replyToSeq : null;
  return typeof v === 'number' ? v : null;
};

/** The payload the batch's signed id carries (slice b signs it: signBatchProof in wakeProof.ts). */
export function batchProofPayload(
  batch: LoadedBatch,
  who: { appId: string; hostId: string; appKeyId: string; now: Date },
): BatchProof {
  return {
    v: 1,
    kind: 'batch-proof',
    appId: who.appId,
    workerId: batch.workerId,
    hostId: who.hostId,
    requester: { appKeyId: who.appKeyId },
    channels: batch.ranges.map((r) => ({ channelId: r.channelId, incarnation: r.incarnation, from: r.fromSeq, through: r.throughSeq, seqs: r.seqs })),
    renderHash: batch.renderHash,
    batchKey: batch.batchKey,
    issuedAt: who.now.getTime(),
  };
}
