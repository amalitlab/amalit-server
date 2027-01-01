import { createHash } from 'node:crypto';
import { effectiveLifecycle } from '../../../platform/lib/workerLifecycle.js';
import { resolveRoleAgentTickers } from './roleAgentSubscriptions.js';
import { mentionReach, mentionReachSql, reachEnvelopeOf } from '../../../platform/lib/mentionReach.js';
import { enrichTickWakes } from './tickActions.js';
// dueWakes — #1748, cor:agt:080:08–:15, :22, :23 (plan §4.2, §4.2a, §6.1).
//
// The loading around the pure rule in wakeRule.ts: who the caller may read, the
// two-reader channel gate (R1/B3), dormancy, the wake-rate ceiling and the daily
// budget. Reads only. NOTHING here moves ChannelReadState or the delivery
// record (cor:agt:080:16): `acknowledgeWakes` is the only writer.
//
// WHAT A READ DISCLOSES (cor:agt:080:23): counts and seq ranges, never a body,
// author or mention text. A channel is included only when BOTH the worker and
// the caller may read its host memory; one the caller cannot read is left out
// without a trace, and a wake none of whose channels the caller can read is not
// returned. A worker nobody holds has no reader of its own, so for it the
// caller's reading right is the whole gate.
//
// TASK REASONS (#1708, Task Management T5): task events are the second
// relevance source (src/lib/agentTasks/taskWakes.ts). One rides a wake only
// when the caller may read the App's tasks (cor:agt:050:21) and, for a held
// worker, its holder is still a participant of the App, the same holder test
// the channels pass. They wake at once like a mention, under the same floor
// and budget, and are acknowledged per event through the v2 proof.
//
// STOPPED SHORT-LIVED WORKERS (#4234): a SHORT_LIVED worker (#6211: its own lifecycle, else its Agent's) with no
// open session is not running, so it is due nothing (`isStoppedShortLived`).
// Nothing is moved: what was due stays due and is handed out once it runs.

import { coveringSignals, timeStoppedWorkers } from '../stopSignals/state.js';
import { pendingStopNotices, type PendingStopNotice } from '../stopSignals/delivery.js';
import { Prisma } from '../../../../generated/prisma/index.js';
import { batchTiming, loadDeliverySettings } from './batchTiming.js';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { getAccessibleMemoryIds } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from '../../../platform/lib/auth/appParticipantRead.js';
import { loadWorkersActivity } from '../../../platform/lib/workerActivity.js';
import { recordInEffect } from '../../../proj/lib/agentTasks/availability.js';
import { collectWorkersRegisterRows } from '../../../platform/lib/resolveRegister.js';
import { loadPendingReasons } from './checkPending.js';
import { decryptNodeFields } from '../../../core/lib/nodeCrypto.js';
import { BROADCAST_MENTION_TOKENS } from '../../../platform/lib/mentionToken.js';
import { workerMentionTokens } from '../../../platform/lib/workerMentionTokens.js';
import { currentTick, oldestUnackedTickAt, type TickerSchedule } from './ticks.js';
import { liveAlarmTypes } from './alarmReasons.js';
import { liveEventTypes } from './eventReasons.js';
import { lockWakeBudget } from '../../../platform/lib/agentTasks/appLocks.js';
import { isWorkerDormant, toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import {
  relevantMentionCount,
  workerWake,
  type ChannelInput,
  type RoutedMessage,
  type SubscriptionInput,
  type WorkerWake,
} from './wakeRule.js';
import { MAX_PROOF_CHARS, signWakeProof, wakeIdentity, WAKE_PROOF_MAX_AGE_MS, WAKE_PROOF_VERSION, type WakeRequester } from './wakeProof.js';
import { mayReadAppTasks } from '../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { withoutRequestCaches } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { liveTxContext } from '../../../auth/api/graphql/schema/authorizedTx.js';
import { lockAuthorityAnchors, type AuthorityAnchor } from '../../../auth/lib/auth/authorityAnchors.js';
import { pendingTaskWakes, pendingSubscribedAlarmWakes, pendingSubscribedEventWakes, WAKE_BUDGET_ALARM_HANDLE, type PendingTaskWake } from '../../../proj/lib/agentTasks/taskWakes.js';

/**
 * Messages read per channel per page, and the most one request reads from one channel. Scanning goes on past a
 * full page for each worker that still has nothing relevant in what was read (cor:agt:080:08), so a backlog
 * of messages that are not for a worker (its own posts, chatter in a mention-only channel) cannot hide the
 * message that is — see `scanChannel`. The ceiling bounds the rows, shared between the workers still waiting.
 */
export const WAKE_SCAN_ROWS_PER_CHANNEL = 5_000;
export const WAKE_SCAN_MAX_ROWS_PER_CHANNEL = 50_000;
/**
 * #7169: how a channel's mention searches find their rows. `index` (always, outside tests) reads the mention keys
 * (`chat_message_mention_keys`); `walk` searches each watcher on its own by walking the channel from its position, and is
 * kept as the reference the index must equal (src/modules/team/lib/agentTasks/stallPassCost7092.test.ts).
 */
type WakeScan = { pageRows: number; maxRows: number; mentionSearch?: 'index' | 'walk' };
/**
 * #6472: the bounds of the reservation transaction of a spending read. It had none of its own, so Prisma's 5000 ms default
 * applied, and a read that was only waiting for a lock failed (alpha, 2026-12-14: 7015 ms, `internal_fault`). Every worker host
 * polls this read and the reservation takes the App's `wakebudget:` lock, so a wait is expected under load.
 *
 *   - `lockWaitMs`: `lock_timeout`, set first in the transaction. It bounds EACH wait on a lock the transaction takes (an
 *     authority anchor, the budget lock or a row), not their sum: a wait that reaches it ends with Postgres' 55P03, whichever
 *     lock it was. Prisma's timeout does not interrupt a statement that is waiting on a lock
 *     (hrn:node:hadronmemory.com:hadron-server:findings:prisma-tx-timeout-does-not-bound-a-lock-wait), so this has to be the
 *     lower of the two.
 *   - `timeoutMs`: Prisma's bound on the whole transaction, above `lockWaitMs`. Two waits just under `lockWaitMs` can still
 *     pass the first bound and expire this one.
 *
 * Either expiry is an unexpected error: the caller reads INTERNAL_SERVER_ERROR and a request id (cor:api:260:01), not a typed
 * code. The transaction rolls back, so no reservation is written, and `computeDueWakes` throws, so `resolvers.wake.ts` writes no
 * budget notice, alarm, lane declaration or key audit row either; the wakes stay due for the next read (cor:agt:080:15).
 * A read that waited long and then committed hands its wake to a poller that may have given up: the reservation holds it, and the
 * next read hands the same wake out again until it is acknowledged or its proof lapses (below), so it is not lost.
 * Mutable only so a test can shorten the bounds; nothing else writes it.
 */
export const WAKE_RESERVATION_BOUNDS: { lockWaitMs: number; timeoutMs: number } = { lockWaitMs: 10_000, timeoutMs: 15_000 };
export const DUE_WAKES_PAGE_DEFAULT = 20;
export const DUE_WAKES_PAGE_MAX = 200;
/**
 * #1708 (Colin, Riana P2-2 on #1859): the most task reasons one wake carries. A worker with more pending gets the
 * oldest this many; the rest stay pending and are the next wake once this one is acknowledged (and the floor has
 * passed). Bounds the proof well under the verifier's MAX_PROOF_CHARS; a size guard below enforces the cap itself.
 */
export const WAKE_TASK_REASONS_MAX = 50;

export type DueWakeOut = {
  workerId: string;
  wake: WorkerWake;
  availability: { state: string; reason: string | null; until: Date | null; setAt: Date } | null;
  proof: string;
  tickText: string | null;
  /** R63 (#2017): when the wake may be typed and the latest a busy worker may be made to wait, from the earliest waiting reason. */
  timing: { anchorAt: Date; deliverAfter: Date; busyDeadline: Date };
  /**
   * #2790 (cor:agt:080:23): per TICK reason, that ticker's OLDEST unacknowledged tick up to the reason's tick, worked out in
   * this read from the subscription's acknowledged tick. It is the value `wakeRule` folds into `anchorAtMs`, so the
   * wake's anchor is at or before each of these. Never stored: the signed wake and its reservation do not carry it.
   */
  tickDueAt: Map<string, Date>;
};

export type DueWakesResult = {
  status: 'OK' | 'WAKE_BUDGET_EXHAUSTED';
  withheld: number;
  wakes: DueWakeOut[];
  dormant: Array<{ workerId: string; mentions: number }>;
  nextAfter: string | null;
  /** Set once per UTC day when the budget is spent: the caller posts the notice. */
  budgetNotice: { appId: string; day: Date; withheld: number } | null;
  /** #5900: workers a due, non-stop wake of which the cadence floor held back (possibly none: the pass still closes quiet episodes). The CALLER records them once its answer is admitted (never written here, so a refused read leaves no episode). */
  ceilingHolds: { appId: string; workerIds: string[]; floorMs: number; now: Date } | null;
};

/** #2069: the reasons a wake carries that a delivery must name: a mention, one tick of one ticker, one task event. */
const reasonKeys = (wake: WorkerWake): Set<string> =>
  new Set(wake.reasons.map((r) => (r.kind === 'MENTION' ? 'M' : r.kind === 'TICK' ? `T:${r.tickerId}:${r.k}` : r.kind === 'STOP' ? `S:${r.eventId}` : `K:${r.eventId}:${r.chainIndex}`)));
/** True when `fresh` carries a TICK or TASK reason the outstanding wake lacks. A grown mention range alone is not one. */
const absorbsNewReason = (outstanding: WorkerWake, fresh: WorkerWake): boolean => {
  const had = reasonKeys(outstanding);
  return [...reasonKeys(fresh)].some((k) => k !== 'M' && !had.has(k));
};

const tasksOf = (wake: WorkerWake) =>
  wake.reasons.flatMap((r) => (r.kind === 'TASK' ? [{ eventId: r.eventId, chainIndex: r.chainIndex }] : []));

/** #2022 — the wake's stop-signal notice, as the receipt it is acknowledged by (event id, chain position 0). */
const stopsOf = (wake: WorkerWake) =>
  wake.reasons.flatMap((r) => (r.kind === 'STOP' ? [{ eventId: r.eventId, chainIndex: 0 }] : []));
const hasStop = (wake: WorkerWake): boolean => wake.reasons.some((r) => r.kind === 'STOP');

const identityOf = (wake: WorkerWake) => ({
  channels: wake.channels.map((c) => ({ channelId: c.channelId, incarnation: c.incarnation, through: c.throughSeq })),
  ticks: wake.reasons.flatMap((r) => (r.kind === 'TICK' ? [{ tickerId: r.tickerId, k: r.k }] : [])),
  tasks: [...tasksOf(wake), ...stopsOf(wake)],
});

const taskKey = (t: { eventId: string; chainIndex: number }) => `${t.eventId}#${t.chainIndex}`;

/** The wake without its task reasons, or null when nothing else was in it. */
function withoutTasks(wake: WorkerWake): WorkerWake | null {
  const reasons = wake.reasons.filter((r) => r.kind !== 'TASK');
  return reasons.length === 0 ? null : { ...wake, reasons };
}

/**
 * #6571 (cor:agt:080:15 r17, S8): the daily budget alarm's own wake, alone. The alarm's task reason is the one the
 * budget-alarm route writes (`WAKE_BUDGET_ALARM_HANDLE`, `ALARM`); `exempt` covers a whole wake, so the exemption is carried by a wake
 * rebuilt from that reason ONLY: no channel, no tick, no other task, no stop. Whatever else the worker is due is not in it,
 * is never delivered by it and stays due. Null when the wake holds no budget alarm.
 */
function budgetAlarmOnly(wake: WorkerWake): WorkerWake | null {
  const alarm = wake.reasons.filter((r) => r.kind === 'TASK' && r.event === 'ALARM' && r.handle === WAKE_BUDGET_ALARM_HANDLE);
  if (alarm.length === 0) return null;
  return { reasons: alarm, channels: [], unread: 0, unreadMentions: 0, exempt: true, anchorAtMs: null };
}

const utcDay = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/**
 * #4234 (S11 of #4229): a SHORT_LIVED worker (#6211: its own lifecycle, else its Agent's) that holds no open session is not running (its stint ended, or
 * it has not started yet), so no wake can be delivered to it. "Open" is the matcher's reach (`holdsOpenSession`: not
 * ended, not past its hard expiry, however quiet), not liveness: a running worker deep in one long turn still has a
 * terminal. A LONG_LIVED worker is never stopped by this rule.
 */
export const isStoppedShortLived = (lifecycle: string, activity: { holdsOpenSession: boolean } | undefined): boolean =>
  lifecycle === 'SHORT_LIVED' && !(activity?.holdsOpenSession ?? false);

/**
 * #8152: where a worker stands in one due-wakes pass, in the order the per-worker loop applies the checks: a stopped
 * short-lived worker is handed nothing and counts nothing (#4234), before the dormant check; a dormant worker is never due
 * but its mentions are counted, before either pause; then the worker's own pause; then the team pause (#2138), which
 * still lets a stop notice through alone (#2022, R105).
 */
export type WorkerStanding = 'stopped' | 'dormant' | 'paused' | 'team-paused' | 'due';

export function workerStanding(s: { stopped: boolean; dormant: boolean; ownPaused: boolean; teamPaused: boolean }): WorkerStanding {
  if (s.stopped) return 'stopped';
  if (s.dormant) return 'dormant';
  if (s.ownPaused) return 'paused';
  if (s.teamPaused) return 'team-paused';
  return 'due';
}

/**
 * #8152: does the loop read the scanned messages for a worker of this standing? Only for a dormant one (its count) and a
 * due one (its wake). A team-paused worker's only possible wake is its stop notice, which carries no channel.
 */
export const readsMessages = (s: WorkerStanding): boolean => s === 'dormant' || s === 'due';

/**
 * #8876 (#6382 W3, plan 5.5; cor:agt:080:05): the roster the default budget counts: the App's staffed Workers (not retired, run
 * by a HOST). A nameless PLATFORM Worker an install makes adds nothing, so installing Agents does not raise the budget.
 */
export const wakeBudgetRosterWhere = (appId: string) => ({ appId, retiredAt: null, runBy: 'HOST' as const });

/** The default daily wake budget: roster × (86,400 ÷ default self-subscribe cadence) × 2 (Q11). */
export function defaultWakeBudget(roster: number, selfSubscribeCadenceSeconds: number): number {
  return Math.floor(roster * (86_400 / selfSubscribeCadenceSeconds) * 2);
}

type Reader = { manager: boolean; userId: string | null };

export type AppLike = { id: string; organizationId: string | null; ownerUserId: string | null };

/** Workers of the App the caller may read wakes for: all of them for a manager, else the ones the caller holds. */
async function readableWorkers(
  ctx: Context,
  app: AppLike,
  reader: Reader,
  only: string[] | null,
  after: string | null,
  take: number,
  workerWhere?: Prisma.WorkerWhereInput,
) {
  const where: Prisma.WorkerWhereInput = {
    appId: app.id,
    retiredAt: null,
    ...(reader.manager ? {} : { heldByUserId: reader.userId ?? '__none__' }),
    ...(only ? { id: { in: only } } : {}),
    AND: [...(after ? [{ id: { gt: after } }] : []), ...(workerWhere ? [workerWhere] : [])],
  };
  return ctx.db.worker.findMany({
    where,
    orderBy: { id: 'asc' },
    take,
    select: { id: true, name: true, agentId: true, createdAt: true, heldByUserId: true, lifecycleOverride: true, agent: { select: { lifecycle: true } } },
  });
}

/** Is the holder a live user who still participates in the App (the register's attendee rule)? */
async function holderParticipates(ctx: ContextBase, app: AppLike, holderId: string): Promise<{ id: string; roles: string[] } | null> {
  const holder = await ctx.db.user.findFirst({ where: { id: holderId, deletedAt: null }, select: { id: true, roles: true } });
  if (!holder) return null;
  // The grant's HOLDER is judged, another person than the caller: no worker credential (#8140).
  const actor: ContextBase = { workerCredential: null, db: ctx.db, userId: holder.id, roles: holder.roles };
  return (await isAppParticipant(actor, app)) ? holder : null;
}

export async function holderAccess(
  ctx: ContextBase,
  app: AppLike,
  holderId: string,
  cache: Map<string, Set<string> | 'all' | null>,
): Promise<Set<string> | 'all' | null> {
  if (cache.has(holderId)) return cache.get(holderId)!;
  let result: Set<string> | 'all' | null = null;
  const holder = await ctx.db.user.findFirst({ where: { id: holderId, deletedAt: null }, select: { id: true, roles: true } });
  if (holder) {
    // The HOLDER is judged, another person than the caller: no worker credential (#8140).
    const actor: ContextBase = { workerCredential: null, db: ctx.db, userId: holder.id, roles: holder.roles };
    // The holder must still be an eligible driver of this App's workers (the register's attendee rule).
    if (await isAppParticipant(actor, app)) {
      const ids = await getAccessibleMemoryIds(actor);
      result = new Set(ids);
    }
  }
  cache.set(holderId, result);
  return result;
}

export const mayRead = (set: Set<string> | 'all' | null, memoryId: string): boolean => set === 'all' || (set !== null && set.has(memoryId));

function envelopeOf(data: unknown): RoutedMessage | null {
  if (!data || typeof data !== 'object') return null;
  const e = data as Record<string, unknown>;
  return {
    seq: 0,
    ...reachEnvelopeOf(e),
    managerPost: e.managerPost === true,
  };
}

type PlainRow = { seq: number; data: unknown; bw: boolean | null; mp: boolean | null; at: Date };
const inChannel = (channelId: string, head: number) =>
  Prisma.sql`n.message_channel_id = ${channelId} AND n.node_type = 'chat-message' AND n.deleted_at IS NULL AND n.seq <= ${head}`;
/** What routing needs of a plaintext message `n`. */
const plainColumns = Prisma.sql`n.id, n.seq::int AS seq,
  jsonb_build_object('authorWorkerId', n.data->'authorWorkerId', 'mentions', n.data->'mentions', 'broadcastWakes', n.data->'broadcastWakes', 'teamTagsVersion', n.data->'teamTagsVersion', 'teamBroadcastWorkerIds', n.data->'teamBroadcastWorkerIds') AS data,
  (n.data->>'broadcastWakes') = 'true' AS bw, (n.data->>'managerPost') = 'true' AS mp, n.created_at AS at`;
function routedPlain(r: PlainRow): RoutedMessage {
  const reach = reachEnvelopeOf(r.data);
  return {
    seq: r.seq,
    ...reach,
    // Preserve the existing plaintext loader for legacy envelopes; S3 stamps are strict.
    broadcastWakes: reach.teamTagsVersion === 1 ? reach.broadcastWakes : r.bw === true,
    managerPost: r.mp === true,
    postedAtMs: new Date(r.at).getTime(),
  };
}

/** The routing view of messages `(lo, head]` of one channel: plaintext in SQL, encrypted decrypted row by row. */
async function loadMessages(
  db: Context['db'],
  channel: { id: string; memoryId: string; encrypted: boolean },
  lo: number,
  head: number,
  limit: number,
): Promise<RoutedMessage[]> {
  if (head <= lo) return [];
  if (!channel.encrypted) {
    const rows = await db.$queryRaw<PlainRow[]>(Prisma.sql`
      SELECT ${plainColumns} FROM nodes n WHERE ${inChannel(channel.id, head)} AND n.seq > ${lo} ORDER BY n.seq LIMIT ${limit}`);
    return rows.map(routedPlain);
  }
  const rows = await db.$queryRaw<Array<{ seq: number; data: unknown; at: Date }>>(Prisma.sql`
    SELECT n.seq::int AS seq, n.data, n.created_at AS at
    FROM nodes n
    WHERE n.message_channel_id = ${channel.id}
      AND n.node_type = 'chat-message'
      AND n.deleted_at IS NULL
      AND n.seq > ${lo}
      AND n.seq <= ${head}
    ORDER BY n.seq
    LIMIT ${limit}
  `);
  const out: RoutedMessage[] = [];
  for (const r of rows) {
    let data: unknown = r.data;
    try {
      data = decryptNodeFields({ data: r.data }, { id: channel.memoryId, isEncrypted: true }).data;
    } catch {
      // No session key to read the envelope with: the message counts as unread
      // and nothing more (no author, no mention) — it cannot be routed as a mention.
      data = {};
    }
    const m = envelopeOf(data) ?? { seq: 0, authorWorkerId: null, mentions: [], broadcastWakes: false, managerPost: false };
    out.push({ ...m, seq: r.seq, postedAtMs: new Date(r.at).getTime() });
  }
  return out;
}

/**
 * Someone a channel's messages are read for, with exactly the ways a message can wake them (src/lib/tickers/wakeRule.ts):
 *   immediate  — a direct mention wakes at once, and so does a broadcast the server stamped `broadcastWakes`;
 *   subCovers  — an enabled ticker covers the channel, so any mention (direct or broadcast) counts at the next tick;
 *   subAll     — and an ALL ticker covers it on an entry that is not mention-only, so any message not their own counts.
 * A worker for whom none holds is not watched.
 */
type Watcher = { floor: number; workerId: string; tokens: string[]; immediate: boolean; subCovers: boolean; subAll: boolean };

const BROADCAST = BROADCAST_MENTION_TOKENS as readonly string[];

/** One way a message can wake a watcher; `mention` takes in an unstamped broadcast, which only a ticker subscriber is due for. */
type ReachedBy = 'immediate' | 'mention' | 'any';
/** One watcher's search, from its own position, for the rows that reach it one way. */
type Probe = { from: number; workerId: string; tokens: string[]; by: ReachedBy };

const waysOf = (w: Watcher): ReachedBy[] => [
  ...(w.immediate ? ['immediate' as const] : []), ...(w.subCovers ? ['mention' as const] : []), ...(w.subAll ? ['any' as const] : []),
];

/** Could `m` become (part of) a wake for this watcher in this way? It must be a real path to one, not a superset. */
function reaches(m: RoutedMessage, w: Watcher, by: ReachedBy): boolean {
  if (m.authorWorkerId === w.workerId) return false;
  if (by === 'any') return true;
  if (m.teamTagsVersion === 1) return mentionReach(m, w.tokens, [w.workerId]) !== null;
  if (m.mentions.some((t) => w.tokens.includes(t))) return true;
  return m.mentions.some((t) => BROADCAST.includes(t)) && (by === 'mention' || m.broadcastWakes);
}

/** The SQL twin of {@link reaches}, for a message `n` and a probe `p`. */
const probeMatches = Prisma.sql`(
  (n.data->>'authorWorkerId') IS DISTINCT FROM p."workerId" AND CASE
    WHEN p.by = 'any' THEN TRUE
    WHEN (n.data->'teamTagsVersion') = '1'::jsonb THEN ${mentionReachSql(Prisma.sql`n.data`, Prisma.sql`p.tokens`, Prisma.sql`ARRAY[p."workerId"]`)}
    ELSE jsonb_typeof(n.data->'mentions') = 'array' AND (jsonb_exists_any(n.data->'mentions', p.tokens)
      OR (jsonb_exists_any(n.data->'mentions', ${[...BROADCAST]}::text[]) AND (p.by = 'mention' OR (n.data->>'broadcastWakes') = 'true'))) END)`;

/**
 * #7169: the names of the triggers on `nodes` that keep `chat_message_mention_keys` (prisma/chat-message-mention-key-invariants.sql).
 * The search trusts the keys only while all three are live; see {@link assertMentionKeysLive}.
 */
export const MENTION_KEY_TRIGGERS = ['chat_message_mention_keys_delete', 'chat_message_mention_keys_insert', 'chat_message_mention_keys_update'] as const;

/**
 * #7169: refuse to search the mention keys unless the triggers that keep them are present and fire in an ordinary session
 * (`tgenabled` O or A; a trigger enabled for replicas only, R, does not). A key table that missed a write would hide a
 * mention without a trace, so a read never falls back to the walk or answers from it: it fails, naming the triggers. A
 * missing table fails on its own, in the search. The table is filled in the transaction that creates the triggers (the
 * migration, and post-push.sql's refill), so live triggers mean a filled table.
 */
async function assertMentionKeysLive(db: Context['db']): Promise<void> {
  const live = await db.$queryRaw<{ tgname: string }[]>(Prisma.sql`
    SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.nodes'::regclass AND tgname IN (${Prisma.join([...MENTION_KEY_TRIGGERS])}) AND tgenabled IN ('O', 'A')`);
  if (live.length !== MENTION_KEY_TRIGGERS.length) {
    const have = new Set(live.map((t) => t.tgname));
    throw new Error(`MENTION_KEYS_NOT_LIVE: the triggers on nodes that keep chat_message_mention_keys are missing or disabled (${MENTION_KEY_TRIGGERS.filter((t) => !have.has(t)).join(', ')}); the wake read refuses rather than miss a mention`);
  }
}

/**
 * #7169: a t: or w: key as the table stores it (`hadron_chat_message_mention_key` in
 * prisma/chat-message-mention-key-invariants.sql): the value up to 512 bytes, its md5 beyond, so no value makes a key too
 * long for the btree and fails a message's write. The bound is in UTF-8 bytes on both sides (the database is UTF-8).
 */
export const mentionKeyOf = (kind: 't' | 'w', v: string): string =>
  Buffer.byteLength(v, 'utf8') <= 512 ? `${kind}:${v}` : `${kind}#${createHash('md5').update(v, 'utf8').digest('hex')}`;

/** #7169: the mention keys a probe reads, one per way a message can reach it that way (prisma/chat-message-mention-key-invariants.sql). */
const keysOfProbe = (p: Probe): string[] => [...p.tokens.map((t) => mentionKeyOf('t', t)), mentionKeyOf('w', p.workerId), p.by === 'immediate' ? 'b:immediate' : 'b:mention'];

/**
 * Each probe's own first `perProbe` messages of a plaintext channel, together, each message once.
 *   - An `any` probe walks the channel from its position: any message not its own reaches it, so it has its rows within
 *     the first few it reads.
 *   - A mention probe (#7169) reads the mention keys: for each of its keys, the first `perProbe` rows past its position
 *     that the whole predicate (`probeMatches`) admits, then the first `perProbe` of those together. A message among the
 *     probe's first `perProbe` has fewer than `perProbe` before it under any of its keys, so this is exactly what the walk
 *     finds, and it reads no more than that plus the probe's own posts. A watcher nobody mentions costs an index probe, where
 *     the walk read the channel from its position to the head (178,048 rows for 5,678 on a production-sized copy).
 * `mentionSearch: 'walk'` walks for the mention probes too; it is the reference the tests compare the index with.
 */
async function searchMessages(db: Context['db'], channelId: string, head: number, probes: Probe[], perProbe: number, mentionSearch: 'index' | 'walk'): Promise<RoutedMessage[]> {
  const viaKeys = mentionSearch === 'index' ? probes.filter((x) => x.by !== 'any') : [];
  if (viaKeys.length > 0) await assertMentionKeysLive(db);
  const walked = mentionSearch === 'index' ? probes.filter((x) => x.by === 'any') : probes;
  const recordset = (list: Probe[]) => Prisma.sql`SELECT row_number() OVER () AS i, x.* FROM jsonb_to_recordset(${JSON.stringify(list.map((x) => ({ ...x, keys: keysOfProbe(x) })))}::jsonb)
      AS x("from" int, "workerId" text, tokens text[], by text, keys text[])`;
  const parts: Prisma.Sql[] = [];
  if (walked.length > 0) parts.push(Prisma.sql`
    SELECT h.* FROM (${recordset(walked)}) p CROSS JOIN LATERAL (
      SELECT ${plainColumns} FROM nodes n WHERE ${inChannel(channelId, head)} AND n.seq > p."from" AND ${probeMatches}
      ORDER BY n.message_channel_id, n.seq LIMIT ${perProbe}) h`);
  // The key rows drive: each is looked up in `nodes` by its id alone, in seq order, until the probe has its rows; the
  // predicate is applied to the row found. `OFFSET 0` keeps the lookup a lookup, and naming only the id leaves the primary
  // key the one index it can use: with the predicate inside, the planner took a partial index on chat messages (it did, on
  // a table without statistics) and filtered it by id, which reads the channel's messages once per key row.
  if (viaKeys.length > 0) parts.push(Prisma.sql`
    SELECT r.id, r.seq, r.data, r.bw, r.mp, r.at FROM (
      SELECT h.*, row_number() OVER (PARTITION BY h.i ORDER BY h.seq) AS nth FROM (
        SELECT DISTINCT ON (p.i, f.id) p.i, f.* FROM (${recordset(viaKeys)}) p CROSS JOIN LATERAL unnest(p.keys) AS k(key) CROSS JOIN LATERAL (
          SELECT ${plainColumns} FROM chat_message_mention_keys x CROSS JOIN LATERAL (SELECT * FROM nodes n WHERE n.id = x.node_id OFFSET 0) n
          WHERE x.channel_id = ${channelId} AND x.key = k.key AND x.seq > p."from" AND x.seq <= ${head}
            AND ${inChannel(channelId, head)} AND n.seq > p."from" AND ${probeMatches}
          ORDER BY x.seq LIMIT ${perProbe}) f) h) r
    WHERE r.nth <= ${perProbe}`);
  const rows = await db.$queryRaw<PlainRow[]>(Prisma.sql`
    SELECT DISTINCT ON (q.seq, q.id) q.* FROM (${Prisma.join(parts, ' UNION ALL ')}) q ORDER BY q.seq, q.id`);
  return rows.map(routedPlain);
}

/**
 * Read a channel from `lo`. The first page is everything. If it comes back full, each watcher is then asked for on its
 * own: for every way a message can wake it that nothing read so far has met, the first rows past the page and past its
 * OWN position that reach it that way. So a backlog of unrelated chatter cannot hide the message that matters (Diego
 * P2-5), and neither can another watcher (#7092): read as one shared stream, the rows for a few readers far behind used
 * up `maxRows` before the scan came to what the others were waiting for. `maxRows` bounds the rows returned, shared
 * evenly between the searches, at least one each. An encrypted channel can't be searched in SQL: it is read page by page
 * until every watcher is met or `maxRows` rows are read.
 */
async function scanChannel(
  db: Context['db'],
  channel: { id: string; memoryId: string; encrypted: boolean },
  lo: number,
  head: number,
  watchers: Watcher[],
  scan: WakeScan,
): Promise<RoutedMessage[]> {
  const out: RoutedMessage[] = [];
  const unmet = (): Probe[] => watchers.flatMap((w) => waysOf(w)
    .filter((by) => !out.some((m) => m.seq > w.floor && reaches(m, w, by)))
    .map((by) => ({ from: Math.max(w.floor, out[out.length - 1]!.seq), workerId: w.workerId, tokens: w.tokens, by })));
  let cursor = lo;
  for (;;) {
    const page = await loadMessages(db, channel, cursor, head, scan.pageRows);
    out.push(...page);
    if (page.length < scan.pageRows) return out;
    const probes = unmet();
    if (probes.length === 0) return out;
    if (!channel.encrypted) {
      const perProbe = Math.max(1, Math.floor(scan.maxRows / probes.length));
      return out.concat(await searchMessages(db, channel.id, head, probes, perProbe, scan.mentionSearch ?? 'index'));
    }
    if (out.length >= scan.maxRows) return out;
    cursor = Math.max(page[page.length - 1]!.seq, Math.min(...probes.map((p) => p.from)));
  }
}

/**
 * #7092: one instant per worker, in ms, from `probe`: a one-row, newest-first subquery on `w.id`. One index step per
 * worker, where a grouped maximum read the whole table (one row per delivery ever made) on every wake read. The probe's
 * worker key is a range, as in `loadWorkersActivity` (#4397): with an equality the planner may drop it from the order.
 */
async function latestPerWorker(db: Context['db'], workerIds: string[], probe: Prisma.Sql): Promise<Map<string, number>> {
  const rows = await db.$queryRaw<{ id: string; at: Date }[]>(Prisma.sql`
    SELECT w.id, l.at FROM unnest(${workerIds}::text[]) AS w(id) CROSS JOIN LATERAL (${probe}) l`);
  return new Map(rows.map((r) => [r.id, r.at.getTime()]));
}

// #7497: the lock lives in platform (one advisory-lock statement keyed by the App); this path keeps its name.
export { lockWakeBudget };

/** One wake reservation to write: the worker's wake, its identity key, and the keys the reservation absorbed (#2069). */
export type WakeReservationRow = { workerId: string; key: string; wake: WorkerWake; absorbed?: string[] };

/**
 * #7187: writes every reservation of one poll in ONE statement (cor:agt:080:12 one wake per worker, cor:agt:080:15 the daily
 * budget's reservations). It was one `INSERT … ON CONFLICT` per woken worker, the only per-worker term left in the wake poll's
 * statement count. Same rows, same values and same transaction as before; the caller's `lock_timeout` (#6472) still bounds it.
 * Nothing is sent for an empty list.
 *
 * Rows go in `worker_id` order, so two overlapping writers take the row locks in one order. A `worker_id` listed twice refuses
 * loudly: Postgres would refuse it anyway ("cannot affect row a second time"), and a silent de-duplication would drop a wake.
 */
export async function upsertWakeReservations(
  tx: Prisma.TransactionClient,
  appId: string,
  reservedAt: string,
  reserve: readonly WakeReservationRow[],
): Promise<void> {
  if (reserve.length === 0) return;
  const seen = new Set<string>();
  for (const r of reserve) {
    if (seen.has(r.workerId)) throw new Error(`upsertWakeReservations: worker ${r.workerId} is listed twice for one poll`);
    seen.add(r.workerId);
  }
  const rows = reserve.map((r) => ({ worker_id: r.workerId, wake_key: r.key, wake: r.wake, absorbed: r.absorbed ?? [] }));
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO app_wake_reservations (worker_id, app_id, reserved_at, wake_key, wake, absorbed_keys)
    SELECT r.v->>'worker_id', ${appId}, ${reservedAt}::timestamp, r.v->>'wake_key', r.v->'wake',
           ARRAY(SELECT jsonb_array_elements_text(r.v->'absorbed'))
    FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) AS r(v)
    ORDER BY r.v->>'worker_id'
    ON CONFLICT (worker_id) DO UPDATE SET reserved_at = EXCLUDED.reserved_at, app_id = EXCLUDED.app_id,
      wake_key = EXCLUDED.wake_key, wake = EXCLUDED.wake, absorbed_keys = EXCLUDED.absorbed_keys`);
}

export async function computeDueWakes(args: {
  ctx: Context;
  app: AppLike;
  reader: Reader;
  requester: WakeRequester;
  workerIds?: string[] | null;
  first?: number | null;
  after?: string | null;
  now?: Date;
  /** Page size and per-channel ceiling of the message scan (tests lower them). */
  scan?: WakeScan;
  /**
   * Re-decides the caller's right to be handed wakes at all, first in the transaction that issues them (before the
   * budget lock). An App key's scope is checked here, under the App's authority anchor, so a revocation either
   * committed before this read or waits for it (N4, #1749).
   */
  authorize?: (tx: Prisma.TransactionClient, workerIds: string[]) => Promise<void>;
  /** App-key registration prefilter; the deciding authorize checks the whole selected page again. */
  workerWhere?: Prisma.WorkerWhereInput;
  /** #2169: the reason kinds this call can deliver. A STOP notice is offered only to a call that lists STOP. */
  acceptsStop?: boolean;
  onWorkersSelected?: (workerIds: string[]) => void;
  /** #2755: derive the due wakes and return them without reserving, charging the budget or writing anything. */
  preview?: boolean;
  /**
   * #3455: a preview made on a CALLER's behalf (the GraphQL `dueWakes(preview: true)`). It reads what the caller may read, exactly as
   * the spending read does: the platform's own preview (#2755, the dark-worker alarm) skips the caller's memory and task reading rights,
   * which a caller's read must never inherit. Meaningful only with `preview`.
   */
  callerBounded?: boolean;
}): Promise<DueWakesResult> {
  const { ctx, app, reader, requester } = args;
  const now = args.now ?? new Date();
  const first = Math.min(Math.max(args.first ?? DUE_WAKES_PAGE_DEFAULT, 1), DUE_WAKES_PAGE_MAX);
  const db = ctx.db;

  const settings = await db.app.findUniqueOrThrow({
    where: { id: app.id },
    select: { tickerMinCadenceSeconds: true, tickerSelfSubscribeCadenceSeconds: true, wakeDailyBudget: true, sessionDormancyDays: true },
  });

  const page = await readableWorkers(ctx, app, reader, args.workerIds ?? null, args.after ?? null, first + 1, args.workerWhere);
  args.onWorkersSelected?.(page.map(w => w.id));
  const hasMore = page.length > first;
  const workers = page.slice(0, first);
  const empty: DueWakesResult = { status: 'OK', withheld: 0, wakes: [], dormant: [], nextAfter: null, budgetNotice: null, ceilingHolds: null };
  if (workers.length === 0) return empty;
  const nextAfter = hasMore ? workers[workers.length - 1]!.id : null;
  const ids = workers.map((w) => w.id);

  const [wakeSettings, availability, activity, subs, deliveryChannels, deliveryTicks, readStates, taskDeliveredOf, wakeAckedOf] = await Promise.all([
    db.workerWakeSettings.findMany({ where: { workerId: { in: ids } } }),
    db.workerAvailability.findMany({ where: { workerId: { in: ids } } }),
    loadWorkersActivity(ctx.db, ids, now),
    db.tickerSubscription.findMany({
      where: { workerId: { in: ids }, endedAt: null, ticker: { appId: app.id, deletedAt: null, enabled: true } },
      include: { ticker: true },
    }),
    db.workerDeliveryChannel.findMany({ where: { workerId: { in: ids } } }),
    db.workerDeliveryTick.findMany({ where: { workerId: { in: ids } } }),
    db.channelMember.findMany({ where: { workerId: { in: ids } }, select: { workerId: true, channelId: true, lastSeenSeq: true, lastCheckedAt: true } }),
    // #1708: the latest task-event delivery per worker, for the floor (cor:agt:080:13).
    latestPerWorker(db, ids, Prisma.sql`
      SELECT d.delivered_at AS at FROM worker_delivery_task_events d
      WHERE d.worker_id >= w.id AND d.worker_id <= w.id AND d.delivered_at IS NOT NULL
      ORDER BY d.worker_id DESC, d.delivered_at DESC LIMIT 1`),
    // #2072 (R53): the latest acknowledged wake per worker. A textless wake moves no mark, so its receipt is the floor's clock.
    latestPerWorker(db, ids, Prisma.sql`
      SELECT a.acked_at AS at FROM worker_wake_acks a
      WHERE a.worker_id >= w.id AND a.worker_id <= w.id
      ORDER BY a.worker_id DESC, a.acked_at DESC LIMIT 1`),
  ]);
  const roleSubs = await resolveRoleAgentTickers(db, app.id, workers);
  // #5899 (cor:agt:080:20): a worker's own end of a ticker suppresses BOTH sources for that worker and ticker, the list
  // included. Read here, after the subscriptions, so a committed end is seen by this evaluation and a committed
  // subscribe (which ends the exclusion in its own transaction) is not suppressed by a stale read of it.
  const excluded = new Set(
    (await db.workerTickerExclusion.findMany({ where: { workerId: { in: ids }, endedAt: null }, select: { workerId: true, tickerId: true } }))
      .map(e => `${e.workerId}:${e.tickerId}`),
  );
  const settingsOf = new Map(wakeSettings.map((s) => [s.workerId, s]));
  const availabilityOf = new Map(availability.map((a) => [a.workerId, a]));
  type WakeSubscription = { workerId: string; tickerId: string; ticker: (typeof subs)[number]['ticker']; createdAt: Date };
  const subsOf = new Map<string, WakeSubscription[]>();
  const effectiveSubs = [...subs, ...roleSubs].filter(s => !excluded.has(`${s.workerId}:${s.tickerId}`));
  const tickersForAnnotations = new Map(effectiveSubs.map(s => [s.tickerId, s.ticker]));
  for (const s of effectiveSubs) {
    const current = subsOf.get(s.workerId) ?? [];
    const existing = current.find(entry => entry.tickerId === s.tickerId);
    if (!existing) current.push({ ...s });
    else if (s.createdAt < existing.createdAt) existing.createdAt = s.createdAt;
    subsOf.set(s.workerId, current);
  }
  const deliveredOf = new Map(deliveryChannels.map((d) => [`${d.workerId}:${d.channelId}`, d]));
  const tickAckOf = new Map(deliveryTicks.map((d) => [`${d.workerId}:${d.tickerId}`, d]));
  const seenOf = new Map(readStates.map((r) => [`${r.workerId}:${r.channelId}`, r.lastSeenSeq]));
  // #2138 §3.1/§3.3: when each worker last CHECKED each channel, and which workers are PENDING (not expected to check).
  const checkedOf = new Map(readStates.map((r) => [`${r.workerId}:${r.channelId}`, r.lastCheckedAt?.getTime() ?? null]));
  const pendingOf = await loadPendingReasons(db, app.id, workers.map((w) => w.id), now);
  // #2022 (R68): a worker a `pause` or `halt` covers is due no tick. Live coverage, worked out in this read.
  const tickStopped = timeStoppedWorkers(await coveringSignals(db, app.id, ids, now));
  // #2022 (cor:agt:090:04): the one stop notice each worker is due, offered only to a call that declared it takes them (#2169).
  const stopOf = args.acceptsStop ? await pendingStopNotices(db, app.id, ids) : new Map<string, PendingStopNotice>();

  // Registers: the channels each worker watches (not POST-only).
  const registers = await collectWorkersRegisterRows(db, ids);
  const channelIds = [...new Set(ids.flatMap((id) => (registers.get(id) ?? []).filter((r) => r.role !== 'POST').map((r) => r.channelId)))];
  const channelRows = channelIds.length === 0 ? [] : await db.channel.findMany({
    where: { id: { in: channelIds }, deletedAt: null },
    select: { id: true, memoryId: true, lastSeq: true, incarnation: true, memory: { select: { isEncrypted: true } } },
  });
  const channelOf = new Map(channelRows.map((c) => [c.id, c]));

  // R1/B3: the caller's reading right, and each distinct holder's.
  // #2755: a PREVIEW is the platform's own read (the dark-worker alarm), which may read every channel and every task; the
  // holder's right, below, still applies.
  const platformRead = args.preview === true && args.callerBounded !== true;
  const callerIds = platformRead ? null : await getAccessibleMemoryIds(ctx);
  const callerCan = (memoryId: string) => callerIds === null || callerIds.includes(memoryId);
  const holderCache = new Map<string, Set<string> | 'all' | null>();
  const holderOf = new Map<string, Set<string> | 'all' | null>();

  // #1708: task reasons, only for a caller who may read the App's tasks (cor:agt:050:21). App-wide, so one check.
  const taskReader = platformRead ? true : await mayReadAppTasks(ctx, app.id);
  const pendingTasks = taskReader ? await pendingTaskWakes(db, ids, now) : new Map<string, PendingTaskWake[]>();
  if (taskReader) {
    // #5794: alarms a worker is subscribed to as a ticker reason, for each ticker due at a tick now (live, enabled, a tick newer
    // than the last acknowledged, the worker not stopped). The same reader gate as every task reason, rechecked in the issue
    // transaction below; a chain wake of the same alarm already pending is the worker's one wake for it.
    const forSubs = workers.filter((w) => !tickStopped.has(w.id)).map((w) => ({
      workerId: w.id,
      subscriptions: (subsOf.get(w.id) ?? []).flatMap((s) => {
        const k = currentTick(s.ticker, now);
        const types = liveAlarmTypes(s.ticker.reasons);
        if (k === null || k <= (tickAckOf.get(`${w.id}:${s.ticker.id}`)?.lastAckedTick ?? 0) || types.length === 0) return [];
        return [{ types, since: s.createdAt }];
      }),
    }));
    for (const [workerId, list] of await pendingSubscribedAlarmWakes(db, app.id, forSubs, now)) {
      const have = pendingTasks.get(workerId) ?? [];
      const seen = new Set(have.map((p) => p.eventId));
      const merged = [...have, ...list.filter((p) => !seen.has(p.eventId))];
      merged.sort((a, b) => a.at.getTime() - b.at.getTime() || a.eventId.localeCompare(b.eventId) || a.chainIndex - b.chainIndex);
      pendingTasks.set(workerId, merged);
    }
  }
  if (taskReader) {
    // #6311: task and assignment event codes a worker is subscribed to as a ticker reason: the same due-ticker gate and the same
    // reader gate as the alarms above. An event the worker already has as a built-in task wake (one pending event id) is one wake.
    const forEventSubs = workers.filter((w) => !tickStopped.has(w.id)).map((w) => ({
      workerId: w.id,
      subscriptions: (subsOf.get(w.id) ?? []).flatMap((s) => {
        const k = currentTick(s.ticker, now);
        const types = liveEventTypes(s.ticker.eventReasons);
        if (k === null || k <= (tickAckOf.get(`${w.id}:${s.ticker.id}`)?.lastAckedTick ?? 0) || types.length === 0) return [];
        const since = s.ticker.eventSince && s.ticker.eventSince.getTime() > s.createdAt.getTime() ? s.ticker.eventSince : s.createdAt;
        return [{ types, since, tag: s.ticker.eventTag, assigneeRole: s.ticker.eventAssigneeRole, ownTasksOnly: s.ticker.eventOwnTasksOnly }];
      }),
    }));
    for (const [workerId, list] of await pendingSubscribedEventWakes(db, app.id, forEventSubs)) {
      const have = pendingTasks.get(workerId) ?? [];
      const seen = new Set(have.map((p) => p.eventId));
      const merged = [...have, ...list.filter((p) => !seen.has(p.eventId))];
      merged.sort((a, b) => a.at.getTime() - b.at.getTime() || a.eventId.localeCompare(b.eventId) || a.chainIndex - b.chainIndex);
      pendingTasks.set(workerId, merged);
    }
  }
  /** A held worker's task reasons need its holder to be a participant still (the channels' holder test). */
  const tasksFor = (workerId: string): PendingTaskWake[] => (holderOf.get(workerId) === null ? [] : pendingTasks.get(workerId) ?? []);

  // Per worker: the channels it counts that BOTH readers may read.
  type Counted = { channelId: string; mentionOnly: boolean; seen: number; delivered: number; head: number; checkedAtMs: number | null };
  const countedOf = new Map<string, Counted[]>();
  for (const w of workers) {
    const rows = registers.get(w.id) ?? [];
    const holder = w.heldByUserId ? await holderAccess(ctx, app, w.heldByUserId, holderCache) : 'all';
    holderOf.set(w.id, holder);
    const list: Counted[] = [];
    for (const r of rows) {
      if (r.role === 'POST') continue;
      const ch = channelOf.get(r.channelId);
      if (!ch) continue;
      if (!callerCan(ch.memoryId) || !mayRead(holder, ch.memoryId)) continue;
      const d = deliveredOf.get(`${w.id}:${ch.id}`);
      // A channel recreated since the delivery was recorded starts over (its seqs restarted).
      const delivered = d && d.channelIncarnation === ch.incarnation ? d.deliveredThroughSeq : 0;
      list.push({ channelId: ch.id, mentionOnly: r.mentionOnly, seen: seenOf.get(`${w.id}:${ch.id}`) ?? 0, delivered, head: ch.lastSeq, checkedAtMs: checkedOf.get(`${w.id}:${ch.id}`) ?? null });
    }
    countedOf.set(w.id, list);
  }

  // #8152 (#7127 item 5): each worker's standing, judged once, before the scan, in the order the loop below applies it.
  // Only a worker whose result the loop uses is searched for: a stopped short-lived worker and a paused one (its own pause or
  // a team pause) that is not dormant use no scanned message (a team-paused worker's stop-only wake reads none). A dormant
  // worker stays in the scan, paused or not: its `dormant` count is read from the scanned messages (cor:agt:080:08, :14). A
  // ticker that is not due is not a skip: a mention can still wake the worker.
  const standingOf = new Map<string, WorkerStanding>();
  for (const w of workers) {
    standingOf.set(w.id, workerStanding({
      stopped: isStoppedShortLived(effectiveLifecycle(w.lifecycleOverride, w.agent.lifecycle), activity.get(w.id)),
      dormant: isWorkerDormant(activity.get(w.id)?.lastActiveAt, settings.sessionDormancyDays, now),
      ownPaused: !!settingsOf.get(w.id)?.pausedUntil && settingsOf.get(w.id)!.pausedUntil!.getTime() > now.getTime(),
      teamPaused: pendingOf.get(w.id) === 'TEAM_PAUSED',
    }));
  }
  const scanned = (workerId: string) => readsMessages(standingOf.get(workerId)!);

  // One read per channel, from the lowest floor any scanned worker needs.
  const floorOf = new Map<string, number>();
  for (const [workerId, list] of countedOf) {
    if (!scanned(workerId)) continue;
    for (const c of list) {
      const lo = Math.max(c.seen, c.delivered);
      if (c.head > lo) floorOf.set(c.channelId, Math.min(floorOf.get(c.channelId) ?? Infinity, lo));
    }
  }
  // #8884: every token that reaches each worker, a name it gave up included until another takes it.
  const tokensOf = await workerMentionTokens(db, workers);
  const watchersOf = new Map<string, Watcher[]>();
  for (const w of workers) {
    if (!scanned(w.id)) continue;
    const subsHere = subsOf.get(w.id) ?? [];
    const mentionsImmediate = (settingsOf.get(w.id)?.mentions ?? 'IMMEDIATE') === 'IMMEDIATE';
    for (const c of countedOf.get(w.id) ?? []) {
      if (c.head <= Math.max(c.seen, c.delivered)) continue;
      const covers = (s: (typeof subsHere)[number]) => s.ticker.channelIds.length === 0 || s.ticker.channelIds.includes(c.channelId);
      const subCovers = subsHere.some(covers);
      const subAll = !c.mentionOnly && subsHere.some((s) => s.ticker.relevance !== 'MENTIONS' && covers(s));
      if (!mentionsImmediate && !subCovers) continue;
      watchersOf.set(c.channelId, [
        ...(watchersOf.get(c.channelId) ?? []),
        { floor: Math.max(c.seen, c.delivered), workerId: w.id, tokens: tokensOf.get(w.id)!, immediate: mentionsImmediate, subCovers, subAll },
      ]);
    }
  }
  const scan = args.scan ?? { pageRows: WAKE_SCAN_ROWS_PER_CHANNEL, maxRows: WAKE_SCAN_MAX_ROWS_PER_CHANNEL };
  const messagesOf = new Map<string, RoutedMessage[]>();
  await Promise.all([...floorOf].map(async ([channelId, lo]) => {
    const ch = channelOf.get(channelId)!;
    messagesOf.set(
      channelId,
      await scanChannel(db, { id: ch.id, memoryId: ch.memoryId, encrypted: ch.memory.isEncrypted }, lo, ch.lastSeq, watchersOf.get(channelId) ?? [], scan),
    );
  }));

  const floorMs = settings.tickerMinCadenceSeconds * 1000;
  const signFor = (workerId: string, wake: WorkerWake): string =>
    signWakeProof({
      v: WAKE_PROOF_VERSION,
      kind: 'wake-proof',
      appId: app.id,
      workerId,
      requester,
      // #2072 (R53): no channel range. The display channels stay on the wake; the proof carries the wake's identity.
      channels: [],
      ticks: wake.reasons.flatMap((r) => (r.kind === 'TICK' ? [{ tickerId: r.tickerId, k: r.k }] : [])),
      tasks: [...tasksOf(wake), ...stopsOf(wake)],
      exempt: wake.exempt,
      issuedAt: now.getTime(),
      wakeKey: wakeIdentity(identityOf(wake)),
    });
  const issued: Array<Omit<DueWakeOut, 'timing' | 'tickText' | 'tickDueAt'> & { exempt: boolean }> = [];
  const dormant: Array<{ workerId: string; mentions: number }> = [];
  /** #5900: the workers whose due, non-stop wake the cadence floor held in this pass. */
  const heldByCeiling: string[] = [];

  for (const w of workers) {
    const ws = settingsOf.get(w.id);
    const workerTokens = tokensOf.get(w.id)!;
    const inputs: ChannelInput[] = (countedOf.get(w.id) ?? []).map((c) => {
      const lo = Math.max(c.seen, c.delivered);
      return {
        channelId: c.channelId,
        incarnation: channelOf.get(c.channelId)!.incarnation,
        mentionOnly: c.mentionOnly,
        lastCheckedAtMs: c.checkedAtMs,
        messages: (messagesOf.get(c.channelId) ?? []).filter((m) => m.seq > lo && m.seq <= c.head),
      };
    });

    // #4234 (S11 of #4229): a SHORT_LIVED worker with no open session is stopped between tasks and has no terminal to
    // type into, so it is handed nothing. Its mentions wait in the channel for its next run to read; a task starts that
    // run through the desired state (only a task starts it, G8), with the task as its first prompt.
    // #6211: the worker's own lifecycle when it has one, else its Agent's.
    // #8152: the standing judged before the scan (workerStanding), so the scan and this loop cannot disagree on who is skipped.
    const standing = standingOf.get(w.id)!;
    if (standing === 'stopped') continue;
    if (standing === 'dormant') {
      const n = relevantMentionCount(inputs, w.id, workerTokens);
      if (n > 0) dormant.push({ workerId: w.id, mentions: n });
      continue; // never due
    }
    // A worker's own pause holds a stop notice too (cor:agt:080:11, Decided; Vera's receipt §4): it waits.
    if (standing === 'paused') continue; // a pause silences ticks AND mentions (Q2)
    const stop = stopOf.get(w.id);
    // #2138 §3.6: a TEAM pause silences EVERY reason (ticks of every kind, mentions, task events), exactly as a worker's own pause does.
    // #2022: except one stop-signal notice (Holger R105), which then travels alone.
    const teamPaused = standing === 'team-paused';
    if ((teamPaused) && !stop) continue;
    const stopReason = (n: PendingStopNotice) => ({ kind: 'STOP' as const, eventId: n.eventId, signalId: n.signalId, level: n.level, notice: n.notice, interrupt: n.interrupt });
    if (teamPaused) {
      const only: WorkerWake = { reasons: [stopReason(stop!)], channels: [], unread: 0, unreadMentions: 0, exempt: false, anchorAtMs: stop!.at.getTime() };
      issued.push({ workerId: w.id, wake: only, availability: null, proof: signFor(w.id, only), exempt: false });
      continue;
    }

    const subscriptions: SubscriptionInput[] = (tickStopped.has(w.id) ? [] : subsOf.get(w.id) ?? []).map((s) => ({
      ticker: {
        id: s.ticker.id,
        anchorAt: s.ticker.anchorAt,
        cadenceSeconds: s.ticker.cadenceSeconds,
        quietHours: s.ticker.quietHours,
        enabled: s.ticker.enabled,
        deletedAt: s.ticker.deletedAt,
        relevance: s.ticker.relevance === 'MENTIONS' ? 'MENTIONS' : 'ALL',
        channelIds: s.ticker.channelIds,
        reasons: s.ticker.reasons,
      },
      lastAckedTick: tickAckOf.get(`${w.id}:${s.ticker.id}`)?.lastAckedTick ?? 0,
    }));
    let wake = workerWake({
      workerId: w.id,
      workerTokens,
      mentionsImmediate: (ws?.mentions ?? 'IMMEDIATE') === 'IMMEDIATE',
      channels: inputs,
      subscriptions,
      checkPending: (pendingOf.get(w.id) ?? null) !== null,
      tasks: tasksFor(w.id)
        .slice(0, WAKE_TASK_REASONS_MAX)
        .map(({ taskId, eventId, chainIndex, event, title, handle, at, questionCode, rejectionCode, eventType }) => ({ taskId, eventId, chainIndex, event, title, handle, atMs: at.getTime(), ...(questionCode != null ? { questionCode } : {}), ...(rejectionCode != null ? { rejectionCode } : {}), ...(eventType !== undefined ? { eventType } : {}) })),
      now,
    });
    // #2022: the stop notice rides ahead of everything else in the wake (cor:agt:090:04), or is the wake.
    if (stop) {
      if (wake) wake.reasons.unshift(stopReason(stop));
      else wake = { reasons: [stopReason(stop)], channels: [], unread: 0, unreadMentions: 0, exempt: false, anchorAtMs: stop.at.getTime() };
    }
    if (!wake) continue;

    // cor:agt:080:13 — at most one wake per worker per floor, for every caller; a wake inside the window waits.
    // #2022: a stop notice skips the floor (cor:agt:090:04, D-2026-10-16-002).
    const last = Math.max(
      0,
      ...deliveryChannels.filter((d) => d.workerId === w.id).map((d) => d.deliveredAt.getTime()),
      ...deliveryTicks.filter((d) => d.workerId === w.id).map((d) => d.ackedAt.getTime()),
      taskDeliveredOf.get(w.id) ?? 0,
      wakeAckedOf.get(w.id) ?? 0,
    );
    if (last > 0 && now.getTime() - last < floorMs && !hasStop(wake)) {
      // #5900 (cor:agt:080:13): held by the ceiling. Recorded after the decision, never here; a stop notice never gets here.
      heldByCeiling.push(w.id);
      continue;
    }

    const a = availabilityOf.get(w.id);
    let proof = signFor(w.id, wake);
    // The proof must verify (MAX_PROOF_CHARS) or the wake could never be acknowledged and would wedge the worker:
    // shed the NEWEST task reasons until it fits. They stay pending for the next wake.
    while (proof.length > MAX_PROOF_CHARS && tasksOf(wake).length > 0) {
      const lastTask = wake.reasons.map((r) => r.kind).lastIndexOf('TASK');
      wake.reasons.splice(lastTask, 1);
      proof = signFor(w.id, wake);
    }
    if (wake.reasons.length === 0) continue;
    issued.push({
      workerId: w.id,
      wake,
      availability: a && recordInEffect(a, now, activity.get(w.id)?.lastActiveAt ?? null) ? { state: a.state, reason: a.reason, until: a.until, setAt: a.setAt } : null,
      proof,
      exempt: wake.exempt,
    });
  }

  // cor:agt:080:15 — the daily budget. Exempt wakes always pass; a withheld wake stays due. A wake that passes
  // RESERVES its slot until it is acknowledged or its proof expires, under one lock per App, so readers running
  // at the same time cannot hand out more than the budget (Diego P2-4).
  const day = utcDay(now);
  let withheld = 0;
  const wakes: DueWakeOut[] = [];
  const deliverySettings = await loadDeliverySettings(db, app.id);
  // #2790 (Diego P2-1): a re-handed TICK reason can outlive its subscription (unsubscribed, disabled, deleted), so its
  // schedule is read from the ticker row itself, read-only, for any reason the live-subscription map does not cover.
  const tickerOf = new Map<string, TickerSchedule>();
  for (const s of subs) tickerOf.set(s.ticker.id, s.ticker);
  const loadTickers = async (reader: Pick<typeof db, 'ticker'>, wakeList: Array<{ reasons: WorkerWake['reasons'] }>) => {
    const missing = [...new Set(wakeList.flatMap((w) => w.reasons.flatMap((r) => (r.kind === 'TICK' && !tickerOf.has(r.tickerId) ? [r.tickerId] : []))))];
    if (missing.length === 0) return;
    for (const t of await reader.ticker.findMany({ where: { id: { in: missing }, appId: app.id } })) tickerOf.set(t.id, t);
  };
  await loadTickers(db, issued.map((i) => i.wake));
  const passes = (i: (typeof issued)[number]) => {
    const { exempt: _e, ...out } = i;
    const anchorMs = i.wake.anchorAtMs ?? now.getTime();
    // #2022: a stop notice waits for no batching window and no busy delay (cor:agt:090:04; cor:agt:080:27, Proposed).
    const timing = hasStop(i.wake)
      ? { anchorAt: new Date(anchorMs), deliverAfter: now, busyDeadline: now }
      : { anchorAt: new Date(anchorMs), ...batchTiming(deliverySettings, { oldestPostedAt: new Date(anchorMs) }) };
    const tickDueAt = new Map<string, Date>();
    for (const r of i.wake.reasons) {
      if (r.kind !== 'TICK') continue;
      const ticker = tickerOf.get(r.tickerId);
      if (ticker) tickDueAt.set(r.tickerId, oldestUnackedTickAt(ticker, tickAckOf.get(`${i.workerId}:${r.tickerId}`)?.lastAckedTick ?? 0, r.k));
    }
    wakes.push({ ...out, timing, tickDueAt, tickText: null });
  };
  // #2755: a PREVIEW is the pure derivation above and nothing else: no reservation, no budget slot, no proof
  // acknowledgement state touched. The dark-worker alarm reads it as the platform, so it must not spend the budget.
  if (args.preview) {
    for (const i of issued) passes(i);
    const annotations = await enrichTickWakes(ctx, app, wakes, new Set(wakes.map(w => w.workerId)), tickersForAnnotations);
    for (const w of wakes) {
      const a = annotations.get(w.workerId);
      if (a) { w.wake = a.visible; w.tickText = a.tickText; }
    }
    return { status: 'OK', withheld: 0, wakes, dormant: [], nextAfter, budgetNotice: null, ceilingHolds: null };
  }
  const budget = settings.wakeDailyBudget ?? defaultWakeBudget(
    await db.worker.count({ where: wakeBudgetRosterWhere(app.id) }),
    settings.tickerSelfSubscribeCadenceSeconds,
  );
  if (issued.length > 0) {
    const bounds = { ...WAKE_RESERVATION_BOUNDS };
    await db.$transaction(async (tx) => {
      // #6472: first, so every lock wait below is bounded (WAKE_RESERVATION_BOUNDS).
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${bounds.lockWaitMs}ms`}, true)`;
      // #1708 (Riana P2-1 on #1859): task reasons are decided again HERE, under the authority anchors a revoker takes
      // exclusively (removeAppMember: the App, its org and owner, the removed user), so a revocation either committed
      // before these locks and is seen, or waits for this issue. One sorted call, before any other lock (the key's
      // `authorize` re-takes the App's anchors, which this transaction already holds). The reader decided before the
      // transaction is only a pre-filter; the answer rests on `taskOk`.
      const holderIdOf = new Map(workers.map((w) => [w.id, w.heldByUserId]));
      let taskReaderNow = false;
      const holderNow = new Map<string, boolean>();
      if (taskReader) {
        const holders = [...new Set(workers.map((w) => w.heldByUserId).filter((h): h is string => !!h))];
        const anchors: AuthorityAnchor[] = [
          { kind: 'app', id: app.id },
          ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
          ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
          ...(ctx.userId ? [{ kind: 'user' as const, id: ctx.userId }] : []),
          ...holders.map((id) => ({ kind: 'user' as const, id })),
        ];
        await lockAuthorityAnchors(tx, anchors, 'shared');
        // The caller's platform roles are re-read under its user anchor (updateUserRoles takes it exclusively), so a
        // demotion that committed first is seen (Riana, #1859 delta); a deleted caller or revoked key reads no task.
        const txCtx = withoutRequestCaches(ctx, tx);
        const liveCtx = await liveTxContext(ctx, tx).catch((e: unknown) => {
          if (e instanceof Error && e.message === 'Forbidden') return null; // the shared gates' denial; anything else is loud
          throw e;
        });
        taskReaderNow = liveCtx !== null && (await mayReadAppTasks(liveCtx, app.id));
        for (const h of holders) holderNow.set(h, (await holderParticipates(txCtx, app, h)) !== null);
      }
      const taskOk = (workerId: string): boolean => {
        if (!taskReaderNow) return false;
        const h = holderIdOf.get(workerId);
        return !h || holderNow.get(h) === true;
      };
      // A fresh wake whose task reasons are no longer the caller's to see keeps only its other reasons, re-signed.
      for (let n = issued.length - 1; n >= 0; n--) {
        const i = issued[n]!;
        if (tasksOf(i.wake).length === 0 || taskOk(i.workerId)) continue;
        const rest = withoutTasks(i.wake);
        if (!rest) { issued.splice(n, 1); continue; }
        i.wake = rest;
        i.proof = signFor(i.workerId, rest);
      }
      await args.authorize?.(tx, page.map(w => w.id));
      await lockWakeBudget(tx, app.id);
      // #5899: a self-end holds this same lock through its commit. An opt-out set that changed since the prefilter read
      // makes that worker's derived wake stale (its channel reasons too may have rested on the ended subscription), so it
      // is dropped; the next evaluation derives it afresh.
      const nowExcluded = new Set(
        (await tx.workerTickerExclusion.findMany({ where: { workerId: { in: ids }, endedAt: null }, select: { workerId: true, tickerId: true } }))
          .map(e => `${e.workerId}:${e.tickerId}`),
      );
      const changedWorkers = new Set([...excluded].filter(k => !nowExcluded.has(k)).concat([...nowExcluded].filter(k => !excluded.has(k))).map(k => k.split(':')[0]!));
      for (let n = issued.length - 1; n >= 0; n--) if (changedWorkers.has(issued[n]!.workerId)) issued.splice(n, 1);
      const used = (await tx.appWakeDay.findUnique({ where: { appId_day: { appId: app.id, day } } }))?.wakes ?? 0;
      const cutoff = toNaiveUtc(new Date(now.getTime() - WAKE_PROOF_MAX_AGE_MS));
      const rows = await tx.$queryRaw<Array<{ worker_id: string; wake_key: string; wake: WorkerWake; absorbed_keys: string[] }>>(Prisma.sql`
        SELECT worker_id, wake_key, wake, absorbed_keys FROM app_wake_reservations WHERE app_id = ${app.id} AND reserved_at > ${cutoff}::timestamp`);
      const live = new Map(rows.map((r) => [r.worker_id, r]));
      await loadTickers(tx, rows.map((r) => r.wake));
      let consumed = used + live.size;
      const reserve: WakeReservationRow[] = [];
      const refreshTicks = new Set<string>();
      wakes.length = 0;
      withheld = 0;
      for (const i of issued) {
        // An outstanding wake is only this reader's to see if every channel of it is one they may read (R1/B3). For a
        // reader who cannot, it does not exist: they get their own view of what is due, outside that reservation (it
        // is not refreshed and no slot is charged, so only an exempt wake reaches them; the holder's router still owes the
        // outstanding one).
        let stored = live.get(i.workerId);
        // A channel recreated since the wake was issued restarted its seqs: the stored wake can no longer be
        // acknowledged (WAKE_PROOF_STALE), so it is void, not outstanding. Dropped here, or re-issuing it would wedge
        // the worker for as long as a router polls (Rook, #1751 cycle 3).
        // #1708: so is one carrying a task event that no longer asks anything of the worker (the task ended, the alarm's
        // episode passed, the worker acted): re-handing it would deliver exactly what the pre-delivery re-checks refuse.
        // Judged only by a reader of the App's tasks; for anyone else the stored wake is not theirs to see (below).
        const stillPending = new Set([...tasksFor(i.workerId).map(taskKey), ...(stopOf.has(i.workerId) ? [taskKey({ eventId: stopOf.get(i.workerId)!.eventId, chainIndex: 0 })] : [])]);
        // #2022 (Diego #2166 P2-1): so is one carrying a TICK for a worker a `pause` or `halt` now covers (R68), or a
        // stop notice that is no longer the one due: re-handing it would deliver what the stop forbids.
        const staleTask = !!stored && ((taskOk(i.workerId) && tasksOf(stored.wake).some((t) => !stillPending.has(taskKey(t))))
          || stopsOf(stored.wake).some((t) => !stillPending.has(taskKey(t)))
          || (tickStopped.has(i.workerId) && stored.wake.reasons.some((r) => r.kind === 'TICK')));
        if (stored && (staleTask || !stored.wake.channels.every((c) => channelOf.get(c.channelId)?.incarnation === c.incarnation))) {
          await tx.$executeRaw`DELETE FROM app_wake_reservations WHERE worker_id = ${i.workerId}`;
          live.delete(i.workerId);
          consumed--;
          stored = undefined;
        }
        const readable = new Set((countedOf.get(i.workerId) ?? []).map((c) => c.channelId));
        const have = stored && stored.wake.channels.every((c) => readable.has(c.channelId)) && (taskOk(i.workerId) || tasksOf(stored.wake).length === 0)
          ? stored
          : undefined;
        if (stored && !have) {
          // Another wake for the worker is outstanding, and a reservation holds one wake per worker. A second
          // non-exempt wake here would be a delivery no slot paid for (and, with room, a second inside one floor),
          // so it waits for the first to be acknowledged or to lapse; it is not "withheld" by the budget, so no
          // notice is raised. An exempt wake never takes a slot and still passes (Diego, #1751 cycle 4).
          // #2022: a stop notice is never left behind another wake (cor:agt:090:04).
          if (i.exempt || hasStop(i.wake)) passes(i);
          continue;
        }
        if (have) {
          // A wake for this worker is already outstanding. It is handed out AGAIN, exactly, until it is acknowledged
          // or its proof lapses: a second, different wake would be a second delivery against one allowance (and
          // inside one floor), which no acknowledgement-side refusal can undo once the nudge is sent (Diego cycle 3,
          // P2-1). What arrived since stays due, and is the next wake after this one is consumed.
          // #2069: but a reason that fell due AFTER the outstanding wake was issued (a tick, a task event) is not "what
          // arrived since" to wait on a consumer that may never come: an unacknowledged MENTION wake would otherwise hide
          // every later TICK and TASK for as long as it stays outstanding (a dark team). The reservation is rewritten to
          // the current wake: still ONE reservation and ONE slot for the worker, and the old proof still acknowledges
          // exactly what it names.
          if (absorbsNewReason(have.wake, i.wake)) {
            const had = reasonKeys(have.wake);
            if ([...reasonKeys(i.wake)].some(k => k.startsWith('T:') && !had.has(k))) refreshTicks.add(i.workerId);
            else {
              // A task/stop join does not re-resolve tick guidance already issued.
              i.wake = { ...i.wake, reasons: i.wake.reasons.map(r => {
                if (r.kind !== 'TICK') return r;
                const old = have.wake.reasons.find(old => old.kind === 'TICK' && old.tickerId === r.tickerId);
                return { ...r, action: old?.kind === 'TICK' ? old.action : undefined };
              }) };
            }
            // The descendant remembers every key it absorbed: that lineage, not "some reservation exists", is what lets an
            // earlier proof of the same wake be acknowledged without a second charge (acknowledge.ts).
            reserve.push({ workerId: i.workerId, key: wakeIdentity(identityOf(i.wake)), wake: i.wake, absorbed: [...new Set([...have.absorbed_keys, have.wake_key])] });
            passes(i);
            continue;
          }
          if (have.wake_key !== wakeIdentity(identityOf(i.wake))) {
            // A reservation made before R63 carries no anchor: it takes the fresh one. One that has it keeps it (never restarted).
            have.wake.anchorAtMs ??= i.wake.anchorAtMs ?? null;
            i.wake = have.wake;
            i.exempt = have.wake.exempt;
            i.proof = signFor(i.workerId, have.wake);
          }
          else {
            // Guidance is issued once, while same-identity display metadata stays fresh.
            i.wake = { ...i.wake, reasons: i.wake.reasons.map(r => {
              if (r.kind !== 'TICK') return r;
              const old = have.wake.reasons.find(old => old.kind === 'TICK' && old.tickerId === r.tickerId);
              return { ...r, action: old?.kind === 'TICK' ? old.action : undefined };
            }) };
          }
          reserve.push({ workerId: i.workerId, key: have.wake_key, wake: i.wake, absorbed: have.absorbed_keys });
          passes(i);
          continue;
        }
        if (!i.exempt) {
          // #2022 (R89): a stop notice counts against the budget but is never withheld by it.
          if (consumed >= budget && !hasStop(i.wake)) {
            // #6571: the budget alarm's own wake gets through the spent budget, alone and uncounted (no slot, no
            // reservation); the rest of the bundle is withheld as ever. The cadence floor was applied above.
            const alarmOnly = budgetAlarmOnly(i.wake);
            if (alarmOnly) {
              if (i.wake.reasons.length > alarmOnly.reasons.length || i.wake.channels.length > 0) withheld++;
              i.wake = alarmOnly;
              i.exempt = true;
              i.proof = signFor(i.workerId, alarmOnly);
              passes(i);
            } else withheld++;
            continue;
          }
          consumed++;
          reserve.push({ workerId: i.workerId, key: wakeIdentity(identityOf(i.wake)), wake: i.wake });
        }
        refreshTicks.add(i.workerId);
        passes(i);
      }
      const annotations = await enrichTickWakes(ctx, app, wakes, refreshTicks, tickersForAnnotations);
      for (const w of wakes) {
        const a = annotations.get(w.workerId);
        if (a) { w.wake = a.visible; w.tickText = a.tickText; }
      }
      for (const r of reserve) {
        const a = annotations.get(r.workerId);
        if (a) r.wake = a.stored;
      }
      await upsertWakeReservations(tx, app.id, toNaiveUtc(now), reserve);
    }, { timeout: bounds.timeoutMs });
  }
  return {
    status: withheld > 0 ? 'WAKE_BUDGET_EXHAUSTED' : 'OK',
    withheld,
    wakes,
    dormant,
    nextAfter,
    budgetNotice: withheld > 0 ? { appId: app.id, day, withheld } : null,
    ceilingHolds: { appId: app.id, workerIds: heldByCeiling, floorMs, now },
  };
}
