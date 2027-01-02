import { resolveAppInstallation, listAppInstallations } from './appInstallations.js';
/**
 * Spec 049 Phase 6 — `resolveRegister` (plan §4.3, D5 local / D-2026-09-13-007)
 * and `renderDerivedBlocks` (the ONE composition point for the briefing's
 * register block, ahead of the shared-prompt-blocks D11 composer).
 *
 * One resolver, every consumer: the boot briefing (`Worker.prompt`, which
 * `amalit_start_session` and `amalit_get_worker` both render through),
 * `amalit_whoami`, the headless-run snapshot at mint (`AppRun.registerSnapshot`)
 * and the GraphQL `attendeeRegister` query the relay reads instead of its
 * configured `appRef`.
 *
 * What a view row is: the register rows that APPLY to an attendee — rows
 * naming the Worker; rows naming the Worker's Agent in this App (a Worker
 * inherits its Agent-in-App rows); rows with no attendee owned by this App or
 * by the org — collapsed to ONE row per Channel by precedence: App › org per
 * owner (namespaced, never unioned — the winning owner's `role` / `mentionOnly`
 * stand), and within an owner the most specific attendee wins (Worker › Agent
 * › everyone). Joined with the Channel's watermark (`lastSeq`,
 * `lastMessageAt`) and the attendee's read-state (Phase 7 — null until then).
 *
 * The register NEVER grants (D-008): `canRead` / `canPost` use the EXISTING
 * host-memory gates (`getAccessibleMemoryIds`, `requireMemoryWriteAccess`,
 * `isAppParticipant`). Operational callers evaluate their authenticated actor;
 * attendee-facing projections may supply a separate access subject. The host
 * memory's identity is disclosed only when the VIEWER may read it (§8.2).
 */

import { Prisma, type RegisterEntry } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Context, ContextBase } from '../../core/api/graphql/schema/resolvers.helpers.js';
import {
  getAccessibleMemoryIds,
  requireMemoryWriteAccess,
} from '../../core/api/graphql/schema/resolvers.helpers.js';
import { isAppParticipant } from './auth/appParticipantRead.js';
import { composeWorkerUrn } from '../../../shared/lib/entityRef/workerUrn.js';
import { normalizeUrnForLookup } from '../../../shared/lib/urn.js';
import { emitEntityUrnV2 } from '../../../shared/lib/urnEmit.js';
import { markWorkerOf, readStatesFor } from './channelReadState.js';
import { openSessionPlacement } from './sessionPlacement.js';
import { collapseLineBreaks } from '../../../shared/lib/collapseLineBreaks.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

/** v2 entity URN for display; falls back to the bare urn (display strings never throw). */
function safeEmitEntityUrnV2(type: 'memory' | 'agent', bareUrn: string): string {
  try {
    return emitEntityUrnV2(type, bareUrn);
  } catch {
    return bareUrn;
  }
}

/** S5 — the closed disclosure vocabulary, rendered identically by every consumer. */
export type RegisterDisclosure =
  | 'HOST_MEMORY_NOT_READABLE'
  | 'HOST_MEMORY_NOT_WRITABLE'
  | 'CHANNEL_DELETED'
  | 'DRIVER_NOT_PARTICIPANT'
  | 'UNKNOWN_ACTOR'
  | 'IMPERSONATION';

export type RegisterAttendee = { workerId: string } | { agentId: string; appId: string };

export interface RegisterViewRow {
  entry: {
    id: string;
    ownerType: 'ORGANIZATION' | 'APP';
    ownerId: string;
    role: 'WATCH' | 'POST' | 'BOTH';
    mentionOnly: boolean;
    installDefault: boolean;
    description: string | null;
    /** Which attendee column the winning row named: the Worker, the Agent, or nobody. */
    namedBy: 'WORKER' | 'AGENT' | 'EVERYONE';
  };
  channel: {
    id: string;
    name: string;
    kind: string;
    loc: string;
    /** The host memory's URN — only when the viewer may read it (§8.2); else null. */
    hostMemoryUrn: string | null;
    hostMemoryId: string | null;
    lastSeq: number;
    lastMessageAt: Date | null;
    deleted: boolean;
  };
  /** Phase 7 — the attendee's cursor; null until read-state lands. */
  readState: { lastSeenSeq: number } | null;
  canRead: boolean;
  /**
   * Whether the VIEWER (not the attendee) may read the host memory: the gate the outward projection puts on the Channel's name, loc and activity,
   * as it is on `hostMemoryUrn` and `hostMemoryId`. Internal callers act as their own viewer and read the channel whole.
   */
  viewerCanRead: boolean;
  /** `UNKNOWN` when no access subject was supplied. */
  canPost: boolean | 'UNKNOWN';
  /** S5 — why the access subject cannot act, when it cannot. */
  disclosure: RegisterDisclosure | null;
  attendeeUrn: string | null;
  /** The winning register row itself — what the GraphQL `entry` field serves. */
  raw: RegisterEntry;
}

export interface RegisterView {
  attendee: RegisterAttendee;
  attendeeUrn: string | null;
  rows: RegisterViewRow[];
}

type EntryRow = RegisterEntry;

/** The attendee as columns: the Worker and its Agent-in-App, or a bare Agent-in-App. */
async function attendeeColumns(
  db: Prisma.TransactionClient,
  attendee: RegisterAttendee,
  actingSessionId?: string | null,
): Promise<{ workerId: string | null; agentId: string; appId: string; organizationId: string | null; attendeeUrn: string | null; heldByUserId: string | null } | null> {
  if ('workerId' in attendee) {
    const w = await db.worker.findUnique({
      where: { id: attendee.workerId },
      select: { id: true, agentId: true, appId: true, slug: true, heldByUserId: true, app: { select: { urn: true, organizationId: true } } },
    });
    if (!w) return null;
    let urn: string | null = null;
    try {
      urn = composeWorkerUrn(normalizeUrnForLookup(w.app.urn), w.slug);
    } catch {
      urn = null;
    }
    // #2458 (cor:dmo:050:11): the worker's OWN open session finishes under the agent it was bound with; any other reader
    // sees the live row.
    const placed = actingSessionId ? await openSessionPlacement(db, w.id, actingSessionId) : null;
    const agentId = placed?.agentId ?? w.agentId;
    // #3628 (item 3, cor:dmo:090:04): a worker survives an uninstall (cor:agt:020:02) but reads the App's data only through an INSTALLED Agent, the one whose columns are
    // taken here (the placed one for the worker's own open session). Without an installation its rows are inert, as they are for a bare Agent attendee below: read by no one (the real doors delete such rows; this is a defensive state).
    if (!(await resolveAppInstallation(db, w.appId, agentId))) return null;
    return { workerId: w.id, agentId, appId: w.appId, organizationId: w.app.organizationId, attendeeUrn: urn, heldByUserId: w.heldByUserId };
  }
  // An Agent-in-App attendee EXISTS only as a live install: without the
  // AppAgent row the pair is fabricated, and resolving it would hand the
  // caller the App's EVERYONE rows plus a foreign Agent's URN (Codex P1 on
  // PR #1167) — the same relationship the register-write and run-mint gates
  // require.
  const [agent, app, install] = await Promise.all([
    db.agent.findFirst({ where: { id: attendee.agentId, deletedAt: null }, select: { urn: true } }),
    db.app.findFirst({ where: { id: attendee.appId, deletedAt: null }, select: { organizationId: true } }),
    resolveAppInstallation(db, attendee.appId, attendee.agentId),
  ]);
  if (!agent || !app || !install) return null;
  return {
    workerId: null,
    agentId: attendee.agentId,
    appId: attendee.appId,
    organizationId: app.organizationId,
    attendeeUrn: safeEmitEntityUrnV2('agent', agent.urn),
    heldByUserId: null,
  };
}

/** A Worker has no credential: its durable holder is the driver to evaluate. */
async function attendeeAccessActor(
  db: DbClient,
  columns: NonNullable<Awaited<ReturnType<typeof attendeeColumns>>>,
  share?: RegisterPageShare,
): Promise<{ actor: ContextBase; unavailableReason: null } | { actor: null; unavailableReason: RegisterDisclosure }> {
  if (!columns.workerId) return { actor: { workerCredential: null, db, appId: columns.appId }, unavailableReason: null };
  if (!columns.heldByUserId) return { actor: null, unavailableReason: 'UNKNOWN_ACTOR' };
  const holder = await db.user.findFirst({
    where: { id: columns.heldByUserId, deletedAt: null },
    select: { id: true, roles: true },
  });
  if (!holder) return { actor: null, unavailableReason: 'UNKNOWN_ACTOR' };
  // The worker's HOLDER is judged here, another person than the caller: no worker credential (#8140).
  const actor: ContextBase = { workerCredential: null, db, userId: holder.id, roles: holder.roles };
  // A holder can lose participation while retaining independent access to a
  // Channel. Then they cannot act AS this Worker even if they can read it as
  // themselves (the same current-App gate as Worker cursor ownership, #1353).
  const app = await db.app.findFirst({
    where: { id: columns.appId, deletedAt: null, uninstalledAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  const holderKey = `holder:${holder.id}:${[...holder.roles].sort().join(',')}`;
  if (!app || !(await sharedParticipant(share, `${holderKey}:app:${app.id}`, () => isAppParticipant(actor, app)))) {
    // The holder is no longer an eligible Worker driver. No actor can be
    // supplied for this projection; HOST/DRIVER_NOT_PARTICIPANT would claim
    // something about the Channel's host App that may be false.
    return { actor: null, unavailableReason: 'UNKNOWN_ACTOR' };
  }
  return { actor, unavailableReason: null };
}

/**
 * #8887 (#6382 C3b): the register view is built from MEMBER rows: a Worker is shown the Channels it is a member of, and no others. A
 * member row is shown as the live rule that made it when one still covers the Worker on that Channel (its role, description and install
 * flag, the rank `resolveRegister` always used: App over organization, then Worker over Agent over everyone, then the earliest), else as an
 * entry made from the member row itself (a Worker added by a cast, or whose rule is gone). Until C8 both homes are written, so the two agree.
 * `notify` NONE is a post-only row, MENTIONS is mention-only, and a row that cannot post is watch-only.
 */
type MemberRow = { id: string; channelId: string; workerId: string; notify: 'ALL' | 'MENTIONS' | 'NONE'; canPost: boolean; addedBy: string | null; createdAt: Date; updatedAt: Date };
type Principal = { appId: string; organizationId: string | null; agentId: string; workerId: string | null };

function entryOfMember(m: MemberRow, who: Principal): EntryRow {
  return {
    id: m.id,
    organizationId: null,
    appId: who.appId,
    channelId: m.channelId,
    attendeeWorkerId: who.workerId,
    attendeeAgentId: who.workerId ? null : who.agentId,
    role: !m.canPost ? 'WATCH' : m.notify === 'NONE' ? 'POST' : 'BOTH',
    mentionOnly: m.notify === 'MENTIONS',
    description: null,
    installDefault: false,
    createdAt: m.createdAt,
    createdBy: m.addedBy,
    updatedAt: m.updatedAt,
    updatedBy: null,
    deletedAt: null,
    deletedBy: null,
  };
}

/** Precedence: App › org; within an owner Worker › Agent › everyone. Lower is stronger. */
function rank(e: EntryRow): number {
  const owner = e.appId ? 0 : 10;
  const specificity = e.attendeeWorkerId ? 0 : e.attendeeAgentId ? 1 : 2;
  return owner + specificity;
}

const covers = (e: EntryRow, who: Principal): boolean =>
  (e.appId === who.appId || (e.organizationId !== null && e.organizationId === who.organizationId))
  && ((e.attendeeWorkerId === null && e.attendeeAgentId === null)
    || (e.attendeeAgentId !== null && e.attendeeAgentId === who.agentId)
    || (e.attendeeWorkerId !== null && e.attendeeWorkerId === who.workerId));

/** A member row is counted when it is an active, current membership that does something (a row that neither wakes nor posts is none). */
const LIVE_MEMBER = { removedAt: null, active: true, OR: [{ canPost: true }, { notify: { not: 'NONE' as const } }] };
const MEMBER_SELECT = { id: true, channelId: true, workerId: true, notify: true, canPost: true, addedBy: true, createdAt: true, updatedAt: true } as const;

/** One entry row per member row: the winning live rule when one covers the principal on that Channel, else the member row itself. */
function viewRows(members: MemberRow[], who: Principal, rules: EntryRow[]): EntryRow[] {
  const winners = new Map<string, EntryRow>();
  for (const r of rules) {
    if (!covers(r, who)) continue;
    const held = winners.get(r.channelId);
    if (!held || rank(r) < rank(held)) winners.set(r.channelId, r);
  }
  // What the member row holds (notify, can post) is what is shown; the rule adds only what the row does not hold (its owner, description, install flag).
  return members.map((m) => {
    const own = entryOfMember(m, who);
    const w = winners.get(m.channelId);
    return w ? { ...w, role: own.role, mentionOnly: own.mentionOnly } : own;
  });
}

const liveRulesOn = (db: Prisma.TransactionClient, channelIds: string[], appIds: string[], orgIds: string[]) =>
  channelIds.length === 0 ? Promise.resolve([] as EntryRow[]) : db.registerEntry.findMany({
    where: { deletedAt: null, channelId: { in: channelIds }, OR: [{ appId: { in: appIds } }, ...(orgIds.length ? [{ organizationId: { in: orgIds } }] : [])] },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

/**
 * The Channels an attendee is a member of, one row per Channel, in the entry shape. Rows only: no gates, no watermarks; what the run
 * snapshot stores and `resolveRegister` builds its view from. An Agent-in-App attendee reads the member rows of that Agent's first
 * Worker in the App (the home of its read cursor, #8886).
 */
export async function collectRegisterRows(db: Prisma.TransactionClient, attendee: RegisterAttendee, actingSessionId?: string | null): Promise<{ columns: NonNullable<Awaited<ReturnType<typeof attendeeColumns>>>; rows: EntryRow[] } | null> {
  const columns = await attendeeColumns(db, attendee, actingSessionId);
  if (!columns) return null;
  const memberWorkerId = await markWorkerOf(db, attendee);
  if (memberWorkerId === null) return { columns, rows: [] };
  const members = await db.channelMember.findMany({
    where: { workerId: memberWorkerId, ...LIVE_MEMBER },
    select: MEMBER_SELECT,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const who: Principal = { appId: columns.appId, organizationId: columns.organizationId ?? null, agentId: columns.agentId, workerId: columns.workerId ?? null };
  const rules = await liveRulesOn(db, members.map((m) => m.channelId), [who.appId], who.organizationId ? [who.organizationId] : []);
  return { columns, rows: viewRows(members.map((m) => ({ ...m, workerId: m.workerId! })), who, rules) };
}

/**
 * #7092: {@link collectRegisterRows} for many Workers, by Worker id, in a few statements however many there are. A wake
 * read asks for every worker of an App, and one query each was most of its cost in the server process. A Worker that does not
 * exist is absent. The live Agent only: the single read's acting session is not taken.
 */
export async function collectWorkersRegisterRows(db: Prisma.TransactionClient, workerIds: string[]): Promise<Map<string, EntryRow[]>> {
  if (workerIds.length === 0) return new Map();
  const workers = await db.worker.findMany({ where: { id: { in: workerIds } }, select: { id: true, appId: true, agentId: true } });
  if (workers.length === 0) return new Map();
  const apps = await db.app.findMany({ where: { id: { in: [...new Set(workers.map((w) => w.appId))] } }, select: { id: true, organizationId: true } });
  const orgOf = new Map(apps.map((a) => [a.id, a.organizationId] as const));
  // #3628 (item 3): a worker whose Agent has no installation in its App reads, and is woken by, nothing. This read takes no session, so the Agent judged is `worker.agentId` (the
  // single read judges the placed Agent of the worker's own open session). Statements do not follow the Agents (#7092): ONE read of the physical installations of every (App, Agent)
  // pair, and one read of the installations of the Apps the pairs that read left out belong to (an Agent installed only by derivation).
  const pairs = [...new Map(workers.map((w) => [`${w.appId}\u0000${w.agentId}`, { appId: w.appId, agentId: w.agentId }] as const)).values()];
  const physical = await db.appAgent.findMany({ where: { OR: pairs, agent: { deletedAt: null } }, select: { appId: true, agentId: true } });
  const installed = new Map<string, boolean>(physical.map((r) => [`${r.appId}\u0000${r.agentId}`, true]));
  // The pairs the physical read left out (an Agent installed only by derivation is normal: the roles an Agent imports): ONE read of the installations of those Apps, judged in memory.
  const missed = pairs.filter((pair) => !installed.has(`${pair.appId}\u0000${pair.agentId}`));
  if (missed.length > 0) {
    const derived = await listAppInstallations(db, [...new Set(missed.map((pair) => pair.appId))]);
    const have = new Set(derived.map((i) => `${i.appId}\u0000${i.agentId}`));
    for (const pair of missed) installed.set(`${pair.appId}\u0000${pair.agentId}`, have.has(`${pair.appId}\u0000${pair.agentId}`));
  }
  const live = workers.filter((w) => installed.get(`${w.appId}\u0000${w.agentId}`));
  const members = await db.channelMember.findMany({
    where: { workerId: { in: live.map((w) => w.id) }, ...LIVE_MEMBER },
    select: MEMBER_SELECT,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const rules = await liveRulesOn(db, [...new Set(members.map((m) => m.channelId))], [...orgOf.keys()], [...new Set([...orgOf.values()].filter((o): o is string => !!o))]);
  return new Map(workers.map((w) => [
    w.id,
    !installed.get(`${w.appId}\u0000${w.agentId}`) ? [] : viewRows(
      members.filter((m) => m.workerId === w.id).map((m) => ({ ...m, workerId: w.id })),
      { appId: w.appId, organizationId: orgOf.get(w.appId) ?? null, agentId: w.agentId, workerId: w.id },
      rules,
    ),
  ] as const));
}

/**
 * #6398: insert only missing positions. Lock channel rows so the head and attendance have one ordering with posts.
 * #7448: the seeding is ONE statement for any number of pairs, so the seeding needs one round trip and not one per 500 rows. The head is
 * read in that statement, under the lock. The lock is taken just before it but is held to the end of the caller's transaction, so it also
 * covers whatever the caller does after (for a register entry, the `registerEntry.create` and the commit); it is not short by itself.
 * The channel ids bind as one array parameter, whatever their number.
 */
export async function seedWorkerChannelHeads(db: Prisma.TransactionClient, pairs: Array<{ workerId: string; channelId: string }>): Promise<void> {
  const channels = [...new Set(pairs.map(p => p.channelId))].sort();
  if (!channels.length) return;
  await db.$queryRaw`SELECT id FROM channels WHERE id = ANY(${channels}::text[]) ORDER BY id FOR UPDATE`;
  await db.$executeRaw`
    INSERT INTO channel_read_states (id, worker_id, channel_id, last_seen_seq, channel_incarnation, updated_at)
    SELECT v.id, v.worker_id, c.id, c.last_seq, c.incarnation, (now() AT TIME ZONE 'UTC')
    FROM unnest(${pairs.map(() => generateId())}::text[], ${pairs.map(p => p.workerId)}::text[], ${pairs.map(p => p.channelId)}::text[])
      AS v(id, worker_id, channel_id)
    JOIN channels c ON c.id = v.channel_id WHERE c.deleted_at IS NULL
    ON CONFLICT (worker_id, channel_id) WHERE worker_id IS NOT NULL DO NOTHING`;
}

/**
 * #8887 (#6382 C3b, plan B7): casting a Worker, and first naming an install-made nameless one, makes it a member of the App's default
 * Channel with its mark at the head, under the Channel's row lock, in the caller's transaction. Nothing else adds it: an install adds
 * no one, a nameless Worker joins nothing, and the rules a Worker's Agent has are not read (they were, until the step). The member
 * starts with the Agent's declared defaults (`Agent.registerDefaults.mentionOnly`, as the install row had). The read-state backup
 * (`channel_read_states`, dual-written until C8) gets the head first, so a rollback finds the same position.
 */
export async function initializeCastChannelHeads(db: Prisma.TransactionClient, workerId: string, actorUserId: string | null = null): Promise<void> {
  const w = await db.worker.findUnique({
    where: { id: workerId },
    select: { name: true, retiredAt: true, app: { select: { defaultChannelId: true } }, agent: { select: { registerDefaults: true } } },
  });
  const channelId = w?.app.defaultChannelId;
  if (!w || w.name === null || w.retiredAt || !channelId) return;
  const live = await db.channel.findFirst({ where: { id: channelId, deletedAt: null }, select: { id: true } });
  if (!live) return;
  await seedWorkerChannelHeads(db, [{ workerId, channelId }]);
  const raw = w.agent.registerDefaults;
  const mentionOnly = !!raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as Record<string, unknown>).mentionOnly === true;
  await db.$executeRaw`SELECT channel_member_add(${workerId}, ${channelId}, ${mentionOnly ? 'MENTIONS' : 'ALL'}::"ChannelNotify", true, true, false, ${actorUserId})`;
}

/** Before inserting a register row, initialize workers for whom this is their first applicable row on the channel. */
export async function initializeNewRegisterHeads(db: Prisma.TransactionClient, entry: {
  appId: string | null; organizationId: string | null; channelId: string;
  attendeeWorkerId: string | null; attendeeAgentId: string | null;
}): Promise<void> {
  // Mirrors collectRegisterRows: a Worker-specific row applies by Worker ID; Agent and everyone rows
  // also need the Worker's App or organization. Retain deleted rows from the Worker's lifetime so a
  // legacy attendee with no stored row keeps its zero position when the entry is removed and re-added.
  const candidates = await db.$queryRaw<Array<{ id: string }>>`
    SELECT w.id FROM workers w JOIN apps a ON a.id = w.app_id
    WHERE a.deleted_at IS NULL
      AND ((${entry.appId}::text IS NOT NULL AND w.app_id = ${entry.appId})
        OR (${entry.organizationId}::text IS NOT NULL AND a.organization_id = ${entry.organizationId}))
      AND (${entry.attendeeWorkerId}::text IS NULL OR w.id = ${entry.attendeeWorkerId})
      AND (${entry.attendeeAgentId}::text IS NULL OR w.agent_id = ${entry.attendeeAgentId})
      AND NOT EXISTS (
        SELECT 1 FROM register_entries r WHERE (r.deleted_at IS NULL OR r.deleted_at >= w.created_at) AND r.channel_id = ${entry.channelId}
          AND (r.attendee_worker_id = w.id OR (
            (r.app_id = w.app_id OR r.organization_id = a.organization_id)
            AND (r.attendee_agent_id = w.agent_id
              OR (r.attendee_worker_id IS NULL AND r.attendee_agent_id IS NULL))
          ))
      ) ORDER BY w.id`;
  await seedWorkerChannelHeads(db, candidates.map(w => ({ workerId: w.id, channelId: entry.channelId })));
}

export interface ResolveRegisterArgs {
  attendee: RegisterAttendee;
  /** The authenticated viewer. Also decides canRead / canPost by default. */
  actor?: ContextBase | null;
  /** Display-only override; ATTENDEE resolves a Worker's holder or an Agent's App principal. */
  accessActor?: ContextBase | null | 'ATTENDEE';
  /** Rows already collected (a run's snapshot) — otherwise collected live. */
  rows?: EntryRow[];
  /**
   * #2971 — accessible-memory sets shared by the registers of ONE `workers` page. Only the two INPUTS of the gates are
   * shared, never a register view: the viewer's set (every worker of the page is read by the same caller) and a
   * holder's set (workers held by one person are judged as that person). Each register is still resolved for its own
   * worker, and the sets live and die with the page's memo (cor:agt:020:01: nothing here outlives the page).
   */
  shared?: RegisterPageShare;
}

/** The accessible-memory sets of one page; `viewer` is the page's caller, shared only when `actor` is that same object. */
export interface RegisterPageShare {
  viewer: ContextBase;
  sets: Map<string, Promise<string[]>>;
  /** Gate answers for one (principal, App) or (principal, host memory): the same question asked of the same principal for each worker. */
  participant: Map<string, Promise<boolean>>;
}

function sharedParticipant(share: RegisterPageShare | undefined, key: string | null, ask: () => Promise<boolean>): Promise<boolean> {
  if (!share || !key) return ask();
  let held = share.participant.get(key);
  if (!held) {
    held = ask();
    share.participant.set(key, held);
    held.catch(() => share.participant.delete(key));
  }
  return held;
}

/**
 * The attendee's register as a VIEW: one row per Channel, the watermark, and
 * the access subject's real read/post standing on the host memory with S5's
 * reason when it cannot act. Null when the attendee does not exist.
 */
export async function resolveRegister(db: DbClient, args: ResolveRegisterArgs): Promise<RegisterView | null> {
  const collected = args.rows
    ? await (async () => {
        const columns = await attendeeColumns(db, args.attendee, args.actor?.sessionId);
        return columns ? { columns, rows: args.rows! } : null;
      })()
    : await collectRegisterRows(db, args.attendee, args.actor?.sessionId);
  if (!collected) return null;
  const { columns, rows } = collected;
  const viewer = args.actor ?? null;
  const attendeeAccess = args.accessActor === 'ATTENDEE'
    ? await attendeeAccessActor(db, columns, args.shared)
    : null;
  const actor: ContextBase | null = args.accessActor === 'ATTENDEE'
    ? attendeeAccess!.actor
    : args.accessActor === undefined ? viewer : args.accessActor;
  const channelIds = [...new Set(rows.map((r) => r.channelId))];
  const channels = new Map(
    (
      await db.channel.findMany({
        where: { id: { in: channelIds } },
        select: {
          id: true, name: true, kind: true, loc: true, memoryId: true, lastSeq: true, lastMessageAt: true, deletedAt: true,
          memory: { select: { urn: true, appId: true, app: { select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true } } } },
        },
      })
    ).map((c) => [c.id, c]),
  );
  const setOf = (key: string, who: ContextBase): Promise<string[]> => {
    const share = args.shared;
    if (!share) return getAccessibleMemoryIds(who);
    let held = share.sets.get(key);
    if (!held) {
      held = getAccessibleMemoryIds(who);
      share.sets.set(key, held);
    }
    return held;
  };
  const viewerAccessible = viewer ? await (args.shared && viewer === args.shared.viewer ? setOf('viewer', viewer) : getAccessibleMemoryIds(viewer)) : null;
  // The attendee actor is built from the holder's id and roles alone (`attendeeAccessActor`), so those two ARE the key.
  const holderKey = args.accessActor === 'ATTENDEE' && actor?.userId && !actor.impersonation
    ? `holder:${actor.userId}:${[...(actor.roles ?? [])].sort().join(',')}`
    : null;
  const accessible = actor === viewer
    ? viewerAccessible
    : actor ? await (holderKey ? setOf(holderKey, actor) : getAccessibleMemoryIds(actor)) : null;
  // The two post-side gates, decided ONCE per host App and per host memory:
  // a register is unbounded and this runs on every briefing render, so the
  // N rows of one App must not cost N gate round trips (Copilot on PR #1167).
  const participantByApp = new Map<string, Promise<boolean>>();
  const participantOf = (app: { id: string; organizationId: string | null; ownerUserId: string | null }) => {
    let p = participantByApp.get(app.id);
    if (!p) {
      const who = holderKey ?? (args.shared && actor === args.shared.viewer ? 'viewer' : null);
      p = sharedParticipant(args.shared, who ? `${who}:app:${app.id}` : null, () => isAppParticipant(actor!, app));
      participantByApp.set(app.id, p);
    }
    return p;
  };
  const writableByMemory = new Map<string, Promise<boolean>>();
  const writableMemory = (memoryId: string) => {
    let p = writableByMemory.get(memoryId);
    if (!p) {
      const who = holderKey ?? (args.shared && actor === args.shared.viewer ? 'viewer' : null);
      p = sharedParticipant(args.shared, who ? `${who}:write:${memoryId}` : null, () => requireMemoryWriteAccess(actor!, memoryId).then(() => true, () => false));
      writableByMemory.set(memoryId, p);
    }
    return p;
  };
  // Phase 7 — the attendee's cursors, joined per Channel (0 when none).
  const cursors = await readStatesFor(db, args.attendee, channelIds);
  const view: RegisterViewRow[] = [];
  for (const e of rows) {
    const c = channels.get(e.channelId);
    if (!c) continue;
    // null here means "no principal" (no actor), never unrestricted: the gate always returns a list (#3921).
    const canRead = !!actor && accessible !== null && accessible.includes(c.memoryId);
    const viewerCanRead = !!viewer && viewerAccessible !== null && viewerAccessible.includes(c.memoryId);
    let canPost: boolean | 'UNKNOWN' = 'UNKNOWN';
    let disclosure: RegisterDisclosure | null = null;
    if (c.deletedAt) {
      disclosure = 'CHANNEL_DELETED';
      canPost = actor || args.accessActor === 'ATTENDEE' ? false : 'UNKNOWN';
    } else if (!actor) {
      disclosure = attendeeAccess?.unavailableReason ?? 'UNKNOWN_ACTOR';
      // An unheld Worker has no driver, so the attendee-facing projection
      // reports false rather than an unevaluated posting capability.
      if (args.accessActor === 'ATTENDEE') canPost = false;
    } else if (actor.impersonation) {
      canPost = false;
      disclosure = canRead ? 'IMPERSONATION' : 'HOST_MEMORY_NOT_READABLE';
    } else if (!canRead) {
      canPost = false;
      disclosure = 'HOST_MEMORY_NOT_READABLE';
    } else {
      // The post gate is the host memory's write gate — and, for a Channel
      // hosted in an App, the driver must be that App's participant
      // (`cor:acl:030:01`: participation follows the host memory's audience).
      const hostApp = c.memory.app && !c.memory.app.deletedAt ? c.memory.app : null;
      const participant = hostApp ? await participantOf(hostApp) : true;
      if (!participant && actor.userId) {
        canPost = false;
        disclosure = 'DRIVER_NOT_PARTICIPANT';
      } else if (await writableMemory(c.memoryId)) {
        canPost = true;
      } else {
        canPost = false;
        disclosure = 'HOST_MEMORY_NOT_WRITABLE';
      }
    }
    view.push({
      entry: {
        id: e.id,
        ownerType: e.appId ? 'APP' : 'ORGANIZATION',
        ownerId: (e.appId ?? e.organizationId) as string,
        role: e.role,
        mentionOnly: e.mentionOnly,
        installDefault: e.installDefault,
        description: e.description,
        namedBy: e.attendeeWorkerId ? 'WORKER' : e.attendeeAgentId ? 'AGENT' : 'EVERYONE',
      },
      channel: {
        id: c.id,
        name: c.name,
        kind: c.kind,
        loc: c.loc,
        // Both the URN and the id are disclosed under the canonical read gate
        // (§8.2): an unreadable host memory's primary key is as much an
        // existence oracle as its URN (Codex P1 on PR #1167).
        hostMemoryUrn: viewerCanRead ? safeEmitEntityUrnV2('memory', c.memory.urn) : null,
        hostMemoryId: viewerCanRead ? c.memoryId : null,
        lastSeq: c.lastSeq,
        lastMessageAt: c.lastMessageAt,
        deleted: !!c.deletedAt,
      },
      readState: cursors.has(c.id) ? { lastSeenSeq: cursors.get(c.id)! } : null,
      canRead,
      viewerCanRead,
      canPost,
      disclosure,
      attendeeUrn: columns.attendeeUrn,
      raw: e,
    });
  }
  view.sort((a, b) => a.channel.loc.localeCompare(b.channel.loc) || a.channel.id.localeCompare(b.channel.id));
  return { attendee: args.attendee, attendeeUrn: columns.attendeeUrn, rows: view };
}

/** The shape a run's `registerSnapshot` stores: the collapsed rows, no gates, no watermarks. */
export interface RunRegisterSnapshot {
  attendee: { agentId: string; appId: string };
  rows: Array<{
    id: string; channelId: string; organizationId: string | null; appId: string | null;
    attendeeWorkerId: string | null; attendeeAgentId: string | null;
    role: 'WATCH' | 'POST' | 'BOTH'; mentionOnly: boolean; installDefault: boolean; description: string | null;
    /** The row's audit columns as ISO strings — a snapshot row serves the public `RegisterEntry` type and must not fabricate them. */
    createdAt: string; createdBy: string | null; updatedAt: string | null; updatedBy: string | null;
  }>;
}

/** Snapshot an Agent-in-App attendee's register for a run at mint; null when the attendee does not resolve. */
export async function snapshotRegisterForRun(db: DbClient, agentId: string, appId: string): Promise<RunRegisterSnapshot | null> {
  const collected = await collectRegisterRows(db, { agentId, appId });
  if (!collected) return null;
  return {
    attendee: { agentId, appId },
    rows: collected.rows.map((r) => ({
      id: r.id, channelId: r.channelId, organizationId: r.organizationId, appId: r.appId,
      attendeeWorkerId: r.attendeeWorkerId, attendeeAgentId: r.attendeeAgentId,
      role: r.role, mentionOnly: r.mentionOnly, installDefault: r.installDefault, description: r.description,
      createdAt: r.createdAt.toISOString(), createdBy: r.createdBy, updatedAt: r.updatedAt?.toISOString() ?? null, updatedBy: r.updatedBy,
    })),
  };
}

/** Read a stored snapshot back, tolerating anything that is not one (⇒ null). */
export function parseRunRegisterSnapshot(raw: unknown): RunRegisterSnapshot | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const a = o.attendee as Record<string, unknown> | undefined;
  if (!a || typeof a.agentId !== 'string' || typeof a.appId !== 'string' || !Array.isArray(o.rows)) return null;
  return o as unknown as RunRegisterSnapshot;
}

/**
 * A snapshot's rows as the entry rows `resolveRegister` consumes. The audit
 * columns are the snapshotted ones (Copilot on PR #1167: a fabricated epoch
 * would surface as `entry.createdAt` through the public type); a row from a
 * pre-audit snapshot falls back to the epoch rather than failing the read.
 */
export function snapshotRowsAsEntries(snap: RunRegisterSnapshot): EntryRow[] {
  return snap.rows.map(
    (r) =>
      ({
        ...r,
        createdAt: r.createdAt ? new Date(r.createdAt) : new Date(0),
        createdBy: r.createdBy ?? null,
        updatedAt: r.updatedAt ? new Date(r.updatedAt) : null,
        updatedBy: r.updatedBy ?? null,
        deletedAt: null,
        deletedBy: null,
      }) as EntryRow,
  );
}

/** The view as the GraphQL `RegisterViewRow` list: the raw entry row for the nested `RegisterEntry` field. */
/**
 * The order a VIEWER is shown rows in: the loc's, for the rows whose loc is shown; a hidden loc must not order its row, or the order tells the viewer what
 * it hides. `''` sorts a hidden row before every readable one, and its id orders the hidden rows among themselves; do not "fix" it to the real loc.
 * One comparator for the projection and the briefing block, so the two cannot disagree.
 */
export function compareRowsForViewer(
  a: { viewerCanRead: boolean; channel: { loc: string; id: string } },
  b: { viewerCanRead: boolean; channel: { loc: string; id: string } },
): number {
  const key = (r: { viewerCanRead: boolean; channel: { loc: string } }) => (r.viewerCanRead ? r.channel.loc : '');
  return key(a).localeCompare(key(b)) || a.channel.id.localeCompare(b.channel.id);
}

export function toGqlRegisterRows(view: RegisterView) {
  // A Channel whose host memory the VIEWER cannot read keeps its id, kind and deleted flag and the row its reason (cor:dmo:090:05), and loses
  // the name, loc and activity, as `RegisterEntry.channel` does for the same viewer (cor:acl:110:02). The id and the deleted flag are not gated.
  const rows = [...view.rows].sort(compareRowsForViewer).map((r) => ({
    // The entry's description is owner-written text about the Channel, so it follows the same viewer's read as the Channel's name (hadron-internal#301):
    // the row, its disclosure and its reason stay (cor:dmo:090:05), the text does not. The owner-side read (`canReadRegisterEntry`) is a different surface.
    entry: r.viewerCanRead ? r.raw : { ...r.raw, description: null },
    namedBy: r.entry.namedBy,
    channel: r.viewerCanRead
      ? r.channel
      : { ...r.channel, name: null, loc: null, lastSeq: null, lastMessageAt: null },
    // The attendee's cursor on a Channel the viewer cannot read is its watermark for a caught-up attendee, so it is withheld with it.
    lastSeenSeq: r.viewerCanRead ? r.readState?.lastSeenSeq ?? null : null,
    canRead: r.canRead,
    canPost: r.canPost === 'UNKNOWN' ? null : r.canPost,
    disclosure: r.disclosure,
    attendeeUrn: r.attendeeUrn,
  }));
  return rows;
}

/** S5's reason as one human line. */
export function describeDisclosure(d: RegisterDisclosure): string {
  switch (d) {
    case 'HOST_MEMORY_NOT_READABLE': return 'you cannot read its host memory';
    case 'HOST_MEMORY_NOT_WRITABLE': return 'you cannot write its host memory (watch only)';
    case 'CHANNEL_DELETED': return 'the Channel is deleted';
    case 'DRIVER_NOT_PARTICIPANT': return 'your driver is not a participant of the host App (watch only)';
    case 'UNKNOWN_ACTOR': return 'posting rights not evaluated (no actor)';
    case 'IMPERSONATION': return 'support view — read only';
  }
}

/**
 * The register as a briefing block — DERIVED data, never an authored prompt
 * part. The Worker resolver (`Worker.prompt`) and `amalit_whoami` call this
 * one function; the run kernel's attention section is rendered by `renderAttentionSection`
 * (`channelReadState.ts`), which collapses the channel name the same way (#5236). So when the D11
 * composer lands it absorbs one function rather than a fourth string-concatenation
 * path. Returns '' for an attendee with no rows, so a caller can append it
 * unconditionally.
 *
 * #5236: the channel name and the entry description are written by someone other
 * than the reader, so each is collapsed to one line here, the one composition
 * point (no cut: the block never cut them). `hostMemoryUrn` and `loc` are
 * collapsed the same way, as defense in depth: a URN and a loc grammar already
 * exclude a line break, so this changes nothing for a legal value.
 */
export function renderDerivedBlocks(view: RegisterView | null, opts?: { workingMemory?: string | null }): string {
  // #1620 (QHT A): the worker's own working memory, from this one composer so the start, the recovery reads and `amalit_whoami`
  // cannot differ. `undefined` omits the line (a caller with no worker); null is a worker whose memory a session start will create.
  const memoryBlock = opts === undefined || opts.workingMemory === undefined ? ''
    : `## Working memory\n${opts.workingMemory ?? 'none yet: it is created when your session starts'}`;
  const channels = renderChannelsBlock(view);
  return [memoryBlock, channels].filter(Boolean).join('\n\n');
}

function renderChannelsBlock(view: RegisterView | null): string {
  if (!view || view.rows.length === 0) return '';
  const lines = [...view.rows].sort(compareRowsForViewer).map((r) => {
    // A Channel whose host memory this VIEWER cannot read is named by its id alone: its name, loc and watermark are the fields the outward
    // projection withholds (`toGqlRegisterRows`), and this text reaches the same reader by the Worker prompt, the recovery reads and `amalit_whoami`.
    const open = r.viewerCanRead;
    const loc = collapseLineBreaks(r.channel.loc);
    const where = !open ? 'host memory hidden from this viewer'
      : r.channel.hostMemoryUrn ? `${collapseLineBreaks(r.channel.hostMemoryUrn)}:${loc}` : `${loc} (host memory hidden from this viewer)`;
    let standing: string;
    if (r.disclosure === 'UNKNOWN_ACTOR' && r.canPost === false) {
      standing = 'no eligible driver (read + post unavailable)';
    } else if (r.disclosure) {
      standing = describeDisclosure(r.disclosure);
    } else {
      standing = r.canPost === true ? 'read + post' : r.canPost === false ? 'read only' : 'read';
    }
    const flags = [r.entry.role.toLowerCase(), ...(r.entry.mentionOnly ? ['mention-only'] : []), ...(r.entry.installDefault ? ['install default'] : [])].join(', ');
    const seen = r.readState?.lastSeenSeq ?? 0;
    const water =
      r.channel.lastSeq > 0
        ? r.channel.lastSeq > seen
          ? `new since seq ${seen} (channel is at ${r.channel.lastSeq})`
          : `nothing new (at seq ${r.channel.lastSeq})`
        : 'no messages yet';
    const description = r.entry.description ? `\n  ${collapseLineBreaks(r.entry.description)}` : '';
    // hadron-internal#301: the description is withheld with the name, loc and watermark.
    if (!open) return `- channel ${r.channel.id} \u2014 ${where}: ${flags}; ${standing}`;
    return `- ${collapseLineBreaks(r.channel.name)} \u2014 ${where}: ${flags}; ${standing}; ${water}${description}`;
  });
  return `## Channels (register)\n${lines.join('\n')}`;
}
