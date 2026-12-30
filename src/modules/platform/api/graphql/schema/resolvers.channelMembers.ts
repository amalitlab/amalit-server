/**
 * #8888 (#6382 piece 2, slice C4): the membership API, five writes and three reads (plan section 5.3, with the gates of
 * 5.4 as QAGQ = A amended them). Plan: hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge.
 *
 * Every door first resolves the Channel through the team-chat READ gate (`resolveMembershipChannel`), so a caller who
 * cannot read the host memory gets the Channel's no-match answer from all eight, never a membership code
 * (`cor:api:140:03`). Then a closed encrypted host memory refuses SESSION_EXPIRED (#8888 item 4).
 *
 * - Joining needs the host memory's write gate ("Only members that can write to the memory are allowed to join": the product
 *   owner's ruling of 2026-12-28, amalit-server issue 9244). A reader who may not write is refused CHANNEL_MEMBER_WRITE_REQUIRED; one who
 *   cannot read the memory still gets the Channel's no-match answer first. A Worker never joins by itself (R23). In a
 *   private memory only the owner (D-004).
 * - Adding someone else needs the host memory's write gate (the post gate). A person added must be able to read the
 *   memory, judged as that person, which also refuses one whose organization membership is deleted; one who may only
 *   read is added with `canPost` false. The rule is about joining, not adding, so a writer may still add a reader
 *   (cor:dmo:090:00, built as, Proposed). In a private memory only Workers or the owner (D-004).
 * - Updating and removing: the member themself, decided on the row's `userId` (no argument names whose row it is), or
 *   anyone who may write the host memory.
 * - Ending a pause (#9212, QALU = yes, Holger; cor:dmo:090:00): pausing is moderation. When someone else paused a member,
 *   only a person who may write the host memory and is not that member ends it (CHANNEL_MEMBER_PAUSED otherwise); a
 *   member who paused themself may end that pause (Proposed, Victor, for Holger). See {@link pauseDecision}.
 * - Coming back after a removal: a removed person may join or add themself again, whoever removed them. Blocking a person
 *   is not built (how a person is blocked is not decided), so a removal is no sanction. Whether a person who returns keeps a muted state
 *   (`canPost` false) is not decided; it takes effect with the member check of #8889.
 * - Membership never grants (cor:dmo:090:04): posting stays gated on the memory; C5 (#8889) adds the member check.
 * - #9401: every add (join, add a person, add a Worker) writes under the lock a merge's and a transfer's member recheck
 *   holds, and judges the private-memory rule again under it (`addUnderHostLocks`).
 */
import { GraphQLError } from 'graphql';
import type { Channel, ChannelMember, ChannelNotify, Prisma } from '../../../../../generated/prisma/index.js';
import { type Context, type ContextBase, requireCallerIdentity } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { resolveMembershipChannel } from './resolvers.teamChat.js';
import { resolveReadableWorkerRef, workerNotFound } from './resolvers.worker.js';
import { readableNestedAgent } from './resolvers.helpers.nestedAgent.js';
import { memberAgent, memberUser, memberWorker, memoCallerWorkerId } from './resolvers.channelMembers.loaders.js';
import { workerDisplayName } from '../../../lib/workerDisplayName.js';
import { lockMemoryStructure } from '../../../../core/lib/memoryStructureLock.js';
import {
  type Participant,
  ensureChannelMember,
  endChannelMember,
  lockMembershipWriters,
  hostMemoryOpen,
  requireHostMemoryOpen,
  workerLicenceFilter,
} from '../../../lib/channelMembers.js';

const MAX_PAGE = 200;

const memberCode = (code: string, message: string) => new GraphQLError(message, { extensions: { code } });
const memberNotFound = () => memberCode('NOT_FOUND', 'No match for memberId.');

/** A caller acting as a Worker: a worker session's credential, or a request inside a session bound to a Worker. */
async function callerWorkerId(ctx: Context): Promise<string | null> {
  if (ctx.workerCredential) return ctx.workerCredential.workerId;
  const sessionId = ctx.sessionId;
  if (!sessionId) return null;
  // #9214: one session read per request, not one per call (a mutation asks several times).
  return memoCallerWorkerId(ctx, async () => (await ctx.db.session.findUnique({ where: { id: sessionId }, select: { workerId: true } }))?.workerId ?? null);
}

/** Whose rows "my" means: the Worker for a Worker caller, else the signed-in person. */
async function callerParticipant(ctx: Context): Promise<Participant | null> {
  const workerId = await callerWorkerId(ctx);
  if (workerId) return { workerId };
  return ctx.userId ? { userId: ctx.userId } : null;
}

/** Is the row the caller's own: the person's, or for a Worker caller the Worker's (never its holder's)? */
async function isOwnRow(ctx: Context, row: ChannelMember): Promise<boolean> {
  const me = await callerParticipant(ctx);
  if (!me) return false;
  return me.userId ? row.userId === me.userId : row.workerId === me.workerId;
}

/**
 * #9212: does the caller act as the row's member? The row's own participant (`isOwnRow`), or the person whose row it is
 * acting through a Worker they hold: a paused person is still that member when they act as a Worker.
 */
async function actsAsMember(ctx: Context, row: ChannelMember): Promise<boolean> {
  if (await isOwnRow(ctx, row)) return true;
  return !!row.userId && row.userId === ctx.userId;
}

/** #9212: did the member pause themself? A paused row with no record (before #9212, or the previous image) did not. */
function pausedBySelf(row: ChannelMember): boolean {
  return row.userId ? row.pausedBy === row.userId : !!row.workerId && row.pausedByWorkerId === row.workerId;
}

/**
 * #9212: what a write of `active` does to the row, decided on the row as locked.
 * - `active: true` on a paused row: refused when someone else paused it and the caller acts as the member (QALU). A writer
 *   who is not the member may end any pause; the member may end their own (Proposed).
 * - `active: false` records who paused: the caller (and the Worker they act as). A member pausing a row someone else
 *   paused changes nothing, so their pause never turns someone else's into their own; anyone else's pause is recorded
 *   as theirs, so a writer pausing a member who paused themself makes it a pause by someone else.
 * The gate already let the caller write this row (their own, or a writer's).
 */
function pauseDecision(
  row: ChannelMember,
  active: boolean,
  caller: { userId: string; workerId: string | null; asMember: boolean },
): { refuse: true } | { refuse: false; data: Prisma.ChannelMemberUpdateManyMutationInput } {
  if (active) {
    if (row.active) return { refuse: false, data: {} };
    if (caller.asMember && !pausedBySelf(row)) return { refuse: true };
    // The trigger clears the record on an active row; written here as well so the row reads the same without it.
    return { refuse: false, data: { active: true, pausedBy: null, pausedByWorkerId: null } };
  }
  if (!row.active && caller.asMember) return { refuse: false, data: {} };
  return { refuse: false, data: { active: false, pausedBy: caller.userId, pausedByWorkerId: caller.workerId } };
}

/** A membership write is never made by a support session (the #876 class) nor by nobody. */
function requireWritingCaller(ctx: Context): string {
  requireCallerIdentity(ctx);
  if (ctx.impersonation) throw forbiddenError();
  if (!ctx.userId) throw unauthenticatedError();
  return ctx.userId;
}

/**
 * A person judged as themself by the Channel gates: their own identity and nothing else (no roles, no App key, no
 * session), the way the team-chat post gate judges a worker session's holder. Jimmy's BLIND P3 (5): one typed place.
 */
function asPerson(ctx: Context, userId: string): ContextBase {
  const person: Pick<ContextBase, 'db' | 'userId' | 'roles' | 'workerCredential'> = { db: ctx.db, userId, roles: [], workerCredential: null };
  return person as ContextBase;
}

/**
 * Could this person post into the Channel, judged as themself? Null when they cannot read it. Used wherever a row of
 * another person gets `canPost` (add and update), so a writer can never give a reader posting (Jimmy's BLIND P2 1).
 */
async function personCanPost(ctx: Context, userId: string, channelId: string): Promise<boolean | null> {
  try {
    return (await resolveMembershipChannel(asPerson(ctx, userId), channelId)).canPost;
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code === 'CHANNEL_NOT_FOUND') return null;
    throw e;
  }
}

/**
 * #8890 (security P2-1): a chatbot chat's seated Worker decides which Agent answers it (`resolveChatHomeAgent` reads the seat
 * first), so the seat belongs to the chat surface (`startChat`, adoption), never to the membership doors. People's
 * membership on a chat's Channel stays on the host memory's gate (QAGQ = A); a Worker row on one is not changed here.
 *
 * Only the doors that add, move or end the seat call this. `updateChannelMember` does not, and is unguarded on the seat row on
 * purpose (#9308): it changes `notify`, `canPost` and `active`, and the seat read (`SEATED_WORKER_MEMBER` in `chatHomeAgent.ts`:
 * a live Worker member of the chat's own Channel, `removedAt` null) ignores all three, so no value of them changes which Agent
 * answers. It would become harmful the day the seat read honours `active` or `canPost`: a writer of the host memory could then
 * switch the seat off, or move the chat to another Agent, through this door. Whoever makes the seat read honour either must guard
 * `updateChannelMember` here in the same change.
 */
async function requireSeatUntouched(ctx: Context, channelId: string): Promise<void> {
  const channel = await ctx.db.channel.findUnique({ where: { id: channelId }, select: { kind: true } });
  if (channel?.kind === 'AGENT_CHAT') throw forbiddenError();
}

/** The gate for a door that names a Channel: read gate (concealing), then the host memory must be open. */
async function gateChannel(ctx: Context, channelRef: string, opts: { readOnly?: boolean } = {}) {
  const gate = await resolveMembershipChannel(ctx, channelRef, opts);
  await requireHostMemoryOpen(ctx.db, gate.memoryId);
  return gate;
}

/** The gate for a door that names a member row: the row's Channel must pass {@link gateChannel}, else no match. */
async function gateMember(ctx: Context, memberId: string) {
  const row = await ctx.db.channelMember.findUnique({ where: { id: memberId } });
  if (!row || row.removedAt) throw memberNotFound();
  let gate;
  try {
    gate = await resolveMembershipChannel(ctx, row.channelId);
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code === 'CHANNEL_NOT_FOUND') throw memberNotFound();
    throw e;
  }
  await requireHostMemoryOpen(ctx.db, gate.memoryId);
  return { row, gate };
}

async function hostMemory(ctx: Context, memoryId: string) {
  return ctx.db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { class: true, userId: true } });
}

type Gate = Awaited<ReturnType<typeof gateChannel>>;
type Host = { class: string; userId: string | null };

/** D-004: in a private memory, a person other than the owner is never a member. Asked before the lock and again under it. */
function refusePrivateHost(host: Host, userId: string, message: string): void {
  if (host.class === 'private' && host.userId !== userId) throw memberCode('CHANNEL_MEMBER_PRIVATE_MEMORY', message);
}
const JOIN_PRIVATE = 'Only the owner may join a Channel in a private memory.';
const ADD_PRIVATE = 'Only Workers, or the owner, may be added to a Channel in a private memory.';

/** The gate's no-match answer (`cor:api:140:03`), for a Channel deleted, or its memory deleted, before the lock. */
const makeChannelNoMatch = () => memberCode('CHANNEL_NOT_FOUND', 'No match for channelRef.');

/** The Channel moved to another memory (a merge) between the gate and the lock: the door starts again on its new host. */
class HostMoved extends Error {
  override name = 'HostMoved';
}
/**
 * A merge moves a Channel once, so a second attempt lands on its new host; the bound only stops a loop if a Channel were moved
 * on every attempt. Each attempt runs the door's gate and checks again in full (`open`, then `prepare`).
 */
const MAX_HOST_ATTEMPTS = 3;

/**
 * The add's transaction bounds (#9487). `ADD_TX_TIMEOUT_MS` equals the merge's per-Channel transaction bound (`BATCH_TX_OPTS`), so
 * the add never outlives the act it waits for; `ADD_TX_MAX_WAIT_MS` bounds the wait for a pooled connection. `ADD_LOCK_TIMEOUT_MS`
 * bounds EACH lock wait inside the transaction (the structure key, the person's row, the memory row): an add that waits longer
 * than this answers the retryable `CHANNEL_MEMBER_BUSY` and gives its connection back, instead of holding it for the whole
 * transaction bound and then surfacing as an internal error (P2028).
 *
 * Isolation assumption: the transaction runs at the database default, READ COMMITTED. There a serialization failure (P2034) cannot
 * happen, and a deadlock (40P01) is ruled out by the lock order above (structure key, the person's row, the memory row), which
 * every act that takes two of them takes in the same order; neither is retried here. Only a lock timeout (55P03) is.
 */
export const ADD_TX_TIMEOUT_MS = 60_000;
export const ADD_TX_MAX_WAIT_MS = 15_000;
export const ADD_LOCK_TIMEOUT_MS = 5_000;

/** A lock wait that ran past `lock_timeout` (SQLSTATE 55P03), however the driver wraps it. */
function isLockTimeout(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown; driverAdapterError?: unknown } } | null;
  if (!err) return false;
  return [err.code, err.meta?.code].some((c) => c === '55P03')
    || /\b55P03\b|lock timeout|could not obtain lock/i.test(`${String(err.message)} ${String(err.meta?.message ?? '')} ${JSON.stringify(err.meta?.driverAdapterError ?? '')}`);
}

/** What a door's checks answer: the person whose `users` row the insert's foreign key will share (none for a Worker), and the write. */
type PreparedAdd = {
  personId: string | null;
  write: (tx: Prisma.TransactionClient, host: Host) => Promise<ChannelMember>;
};

/**
 * #9401 (refs #9191, #8892): the write of every member add, under the lock a merge's and a transfer's member recheck holds,
 * so a person is never added between that recheck and the move into a private memory (D-004).
 *
 * - A merge's Channel phase holds both memories' structure keys across its recheck (`refuseChannelMembers`) and the move.
 * - A transfer holds the memory row FOR UPDATE across its recheck (`transferPreview`) and the class change.
 *
 * So the add takes the host's structure key, then the memory row FOR SHARE: the existing order (structure key, memory
 * row, then a path lock) of `deleteMemory` and the post (#9191 item 1). It takes no path lock, so a post in flight (row
 * FOR SHARE, then `<loc>:messages`) does not hold it up.
 *
 * A person's add also takes that person's `users` row FOR KEY SHARE, after the structure key and before the memory row
 * (Leander's LOCAL F1 on #9414). The member insert's foreign key takes that share anyway; taken last it closed a cycle with a
 * transfer to that same person, which locks the destination `users` row FOR UPDATE before the memory row (`lockDestinationRoot`,
 * then `afterLock`): the add held the memory row and waited for the user, the transfer held the user and waited for the
 * memory (40P01). Taken first, the add waits for the user before it holds the memory row. A Worker's insert shares a
 * `workers` row, which no transfer or merge locks.
 *
 * The memory row is taken FOR SHARE and must never be taken in a stronger mode here: doors such as `deleteChat` and
 * `withAuthorizedMemoryTx` hold memories FOR SHARE before they take the structure key, and only a share is compatible
 * with them (Rico's SECURITY P3-2 on #9414). Under the locks it judges again what those acts change: the
 * Channel is still live and still in that memory, and the host's class and owner (`write` gets them). An act that wins
 * the lock first is seen; an add that wins it first is seen by the act's recheck, which refuses.
 *
 * `prepare` runs the door's own checks against a gate (outside the transaction: the gates read through their own
 * clients) and answers the write. A Channel a merge moved since the gate is judged again from the gate on its new host.
 */
async function addUnderHostLocks(
  ctx: Context,
  callerId: string,
  open: () => Promise<Gate>,
  prepare: (gate: Gate) => Promise<PreparedAdd>,
): Promise<ChannelMember> {
  for (let attempt = 1; ; attempt++) {
    const gate = await open();
    const { personId, write } = await prepare(gate);
    try {
      return await ctx.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${ADD_LOCK_TIMEOUT_MS}ms`}, true)`;
        await lockMemoryStructure(tx, gate.memoryId);
        // #9473: the caller (whose id the row is stamped with) FOR SHARE, and the added person FOR KEY SHARE, in id order. A
        // person gone since the door resolved them (an erasure soft-deletes the row, #9487 item 2) answers as a ref that names nobody (USER_NOT_FOUND).
        await lockMembershipWriters(tx, callerId, personId);
        const [host] = await tx.$queryRaw<{ class: string; user_id: string | null; deleted_at: Date | null }[]>`
          SELECT class::text AS class, user_id, deleted_at FROM memories WHERE id = ${gate.memoryId} FOR SHARE`;
        const channel = await tx.channel.findUnique({ where: { id: gate.channelId }, select: { memoryId: true, deletedAt: true } });
        if (!channel || channel.deletedAt) throw makeChannelNoMatch();
        // Before the host's own state: a merge that moved the Channel may since have deleted its old host (LOCAL F3), and the
        // Channel is then judged on its new one, not answered as gone.
        if (channel.memoryId !== gate.memoryId) throw new HostMoved();
        if (!host || host.deleted_at) throw makeChannelNoMatch();
        return write(tx, { class: host.class, userId: host.user_id });
      }, { timeout: ADD_TX_TIMEOUT_MS, maxWait: ADD_TX_MAX_WAIT_MS });
    } catch (e) {
      if (isLockTimeout(e)) {
        throw new GraphQLError('The Channel is busy (a merge, a transfer or a delete of its memory is running). Try again shortly.', {
          extensions: { code: 'CHANNEL_MEMBER_BUSY', retryable: true },
        });
      }
      if (!(e instanceof HostMoved)) throw e;
      if (attempt >= MAX_HOST_ATTEMPTS) throw makeChannelNoMatch();
    }
  }
}

/** One page of member rows, oldest first, with Workers the licence filter hides left out. */
async function memberPage(
  ctx: Context,
  where: Prisma.ChannelMemberWhereInput,
  first: number | null | undefined,
  after: string | null | undefined,
) {
  const take = Math.max(0, Math.min(first ?? 50, MAX_PAGE));
  if (take === 0) return { items: [] as ChannelMember[], endCursor: null, hasNextPage: false };
  const rows = await ctx.db.channelMember.findMany({
    where: { ...where, removedAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: take + 1,
    ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    include: { worker: { select: { id: true, appId: true } } },
  });
  const hasNextPage = rows.length > take;
  const page = rows.slice(0, take);
  const visible = workerLicenceFilter(ctx.db);
  const items: ChannelMember[] = [];
  for (const { worker, ...row } of page) {
    if (worker && !(await visible(worker))) continue;
    items.push(row);
  }
  return { items, endCursor: page.length ? page[page.length - 1]!.id : null, hasNextPage };
}

export const channelMemberQueries = {
  myChannelMembership: async (_: unknown, { channelRef }: { channelRef: string }, ctx: Context): Promise<ChannelMember | null> => {
    const gate = await gateChannel(ctx, channelRef);
    const me = await callerParticipant(ctx);
    if (!me) return null;
    return ctx.db.channelMember.findFirst({
      where: { channelId: gate.channelId, removedAt: null, ...(me.userId ? { userId: me.userId } : { workerId: me.workerId }) },
    });
  },

  myChannels: async (
    _: unknown,
    { first, after, appRef }: { first?: number | null; after?: string | null; appRef?: string | null },
    ctx: Context,
  ) => {
    const empty = { items: [] as ChannelMember[], endCursor: null, hasNextPage: false };
    const me = await callerParticipant(ctx);
    if (!me) return empty;
    let appId: string | null = null;
    if (appRef) {
      try {
        appId = (await resolveAppRef(ctx.db, appRef.trim())).id;
      } catch (e) {
        if (!isAppRefResolutionFailure(e)) throw e;
        return empty;
      }
    }
    // One bounded page of the caller's own rows, then each row's Channel through the SAME read gate every other door
    // uses (Jimmy's BLIND P2 3): membership never grants, so a Channel the caller can no longer read, or whose
    // encrypted memory is closed, is left out. A page may therefore come back shorter than `first`; `hasNextPage` and
    // `endCursor` follow the rows read, so paging on never skips one.
    const page = await memberPage(
      ctx,
      { ...(me.userId ? { userId: me.userId } : { workerId: me.workerId }), channel: { deletedAt: null, ...(appId ? { memory: { appId } } : {}) } },
      first,
      after,
    );
    const open = new Map<string, Promise<boolean>>();
    const items: ChannelMember[] = [];
    for (const row of page.items) {
      let memoryId: string;
      try {
        ({ memoryId } = await resolveMembershipChannel(ctx, row.channelId, { readOnly: true }));
      } catch (e) {
        if (e instanceof GraphQLError && e.extensions?.code === 'CHANNEL_NOT_FOUND') continue;
        throw e;
      }
      if (!open.has(memoryId)) open.set(memoryId, hostMemoryOpen(ctx.db, memoryId));
      if (await open.get(memoryId)) items.push(row);
    }
    return { ...page, items };
  },
};

export const channelMemberMutations = {
  joinChannel: async (_: unknown, { channelRef }: { channelRef: string }, ctx: Context): Promise<ChannelMember> => {
    const userId = requireWritingCaller(ctx);
    // A property of the caller, not of the Channel, so it is refused before the gate and tells nothing about the Channel.
    if (await callerWorkerId(ctx)) {
      throw memberCode('CHANNEL_MEMBER_WORKER_CANNOT_JOIN', 'A Worker never joins a Channel by itself; someone who may write the host memory adds it.');
    }
    return addUnderHostLocks(ctx, userId, () => gateChannel(ctx, channelRef), async (gate) => {
      // The order of the checks, once: the read gate first (a caller who cannot read the memory has had the Channel's no-match
      // answer and learns nothing from a membership code), then the private-memory rule, then the write check.
      refusePrivateHost(await hostMemory(ctx, gate.memoryId), userId, JOIN_PRIVATE);
      if (!gate.canPost) {
        throw memberCode('CHANNEL_MEMBER_WRITE_REQUIRED', 'Only someone who may write the host memory may join this Channel.');
      }
      // `gate.canPost` is true here, so a joiner is always a writer: `canPost: true` cannot differ from the gate.
      // A person removed by someone else may come back by themself; blocking a person is not built (see ensureChannelMember).
      return {
        personId: userId,
        write: async (tx, host) => {
          refusePrivateHost(host, userId, JOIN_PRIVATE);
          return ensureChannelMember(tx, gate, { userId }, { canPost: true, addedBy: userId });
        },
      };
    });
  },

  leaveChannel: async (_: unknown, { channelRef }: { channelRef: string }, ctx: Context): Promise<boolean> => {
    const userId = requireWritingCaller(ctx);
    const gate = await gateChannel(ctx, channelRef);
    const me = await callerParticipant(ctx);
    const row = me
      ? await ctx.db.channelMember.findFirst({
          where: { channelId: gate.channelId, removedAt: null, ...(me.userId ? { userId: me.userId } : { workerId: me.workerId }) },
        })
      : null;
    if (row?.workerId) await requireSeatUntouched(ctx, gate.channelId);
    if (!row || !(await endChannelMember(ctx.db, row.id, userId))) {
      throw memberCode('NOT_CHANNEL_MEMBER', 'You are not a member of this Channel.');
    }
    return true;
  },

  addChannelMember: async (
    _: unknown,
    args: { channelRef: string; userRef?: string | null; workerRef?: string | null; notify?: ChannelNotify | null; canPost?: boolean | null },
    ctx: Context,
  ): Promise<ChannelMember> => {
    const callerId = requireWritingCaller(ctx);
    return addUnderHostLocks(ctx, callerId, () => gateChannel(ctx, args.channelRef), async (gate) => {
      if (!!args.userRef === !!args.workerRef) {
        throw memberCode('BAD_USER_INPUT', 'Name exactly one of userRef and workerRef.');
      }
      // Adding someone else is a write to the host memory.
      if (!gate.canPost) throw forbiddenError();
      const notify = args.notify ?? undefined;
      if (args.workerRef) {
        await requireSeatUntouched(ctx, gate.channelId);
        const { worker } = await resolveReadableWorkerRef(ctx, args.workerRef);
        const row = await ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id }, select: { id: true, appId: true } });
        // Plan 4.4: a Worker the licence filter hides is one the caller cannot name.
        if (!(await workerLicenceFilter(ctx.db)(row))) throw workerNotFound(args.workerRef);
        // D-004 limits persons only: a Worker may be a member in a private memory, so nothing about the host is judged again
        // for it (BLIND F5). It still writes under the locks, as every add does.
        return {
          personId: null,
          write: (tx) => ensureChannelMember(tx, gate, { workerId: row.id }, { notify, canPost: args.canPost ?? true, addedBy: callerId }),
        };
      }
      const userRef = args.userRef!.trim();
      let userId: string;
      try {
        ({ id: userId } = await resolveUserRef(ctx.db, userRef));
      } catch (e) {
        // Only a ref that names nobody is USER_NOT_FOUND; a database fault propagates (Jimmy's BLIND P2 2).
        if (!(e instanceof UserNotFoundError || e instanceof UrnNotQualifiedError)) throw e;
        throw memberCode('USER_NOT_FOUND', 'No match for userRef.');
      }
      refusePrivateHost(await hostMemory(ctx, gate.memoryId), userId, ADD_PRIVATE);
      // The person is judged as themself, by the same gate: one who cannot read the memory (a deleted organization
      // membership among the reasons) is not added, and one who can only read it is added unable to post.
      const theirCanPost = await personCanPost(ctx, userId, gate.channelId);
      if (theirCanPost === null) throw memberCode('FORBIDDEN', 'That person cannot read the host memory, so they cannot be a member.');
      // Adding yourself after a removal brings you back, as joining does, the worker session's holder included; blocking a person
      // is not built (see ensureChannelMember).
      return {
        personId: userId,
        write: async (tx, host) => {
          refusePrivateHost(host, userId, ADD_PRIVATE);
          return ensureChannelMember(tx, gate, { userId }, { notify, canPost: (args.canPost ?? true) && theirCanPost, addedBy: callerId });
        },
      };
    });
  },

  updateChannelMember: async (
    _: unknown,
    args: { memberId: string; notify?: ChannelNotify | null; canPost?: boolean | null; active?: boolean | null },
    ctx: Context,
  ): Promise<ChannelMember> => {
    const callerId = requireWritingCaller(ctx);
    const { row, gate } = await gateMember(ctx, args.memberId);
    if (!(await isOwnRow(ctx, row)) && !gate.canPost) throw forbiddenError();
    // Membership never grants: a member who may only read cannot give themself posting.
    if (args.canPost === true && !gate.canPost) throw forbiddenError();
    // Nor can a writer give it to a person who may only read (Jimmy's BLIND P2 1): a person's canPost is capped at
    // their own post gate, as addChannelMember caps it.
    let canPost = args.canPost ?? undefined;
    if (canPost === true && row.userId) canPost = (await personCanPost(ctx, row.userId, row.channelId)) === true;
    const caller = { userId: callerId, workerId: await callerWorkerId(ctx), asMember: await actsAsMember(ctx, row) };
    // #9212: the pause rule is decided on the row as locked, and written in the same transaction, so a pause that lands
    // first is the one judged. Only a row that is still a member changes: a removal that lands first wins (Jimmy's BLIND
    // P3 8). A refusal writes nothing, the other fields of the call included.
    const outcome = await ctx.db.$transaction(async (tx) => {
      // #9473: the caller's users row first (a pause stamps their id), then the member row.
      await lockMembershipWriters(tx, callerId);
      await tx.$queryRaw`SELECT id FROM channel_members WHERE id = ${row.id} FOR UPDATE`;
      const locked = await tx.channelMember.findUnique({ where: { id: row.id } });
      if (!locked || locked.removedAt) return 'gone' as const;
      const pause = args.active != null ? pauseDecision(locked, args.active, caller) : { refuse: false as const, data: {} };
      if (pause.refuse) return 'paused' as const;
      return tx.channelMember.update({
        where: { id: row.id },
        data: {
          ...(args.notify != null ? { notify: args.notify } : {}),
          ...(canPost !== undefined ? { canPost } : {}),
          ...pause.data,
        },
      });
    });
    if (outcome === 'gone') throw memberNotFound();
    if (outcome === 'paused') {
      throw memberCode('CHANNEL_MEMBER_PAUSED', 'Someone else paused this membership; another person who may write the host memory can end the pause.');
    }
    return outcome;
  },

  removeChannelMember: async (_: unknown, { memberId }: { memberId: string }, ctx: Context): Promise<boolean> => {
    const userId = requireWritingCaller(ctx);
    const { row, gate } = await gateMember(ctx, memberId);
    if (!(await isOwnRow(ctx, row)) && !gate.canPost) throw forbiddenError();
    if (row.workerId) await requireSeatUntouched(ctx, row.channelId);
    if (!(await endChannelMember(ctx.db, row.id, userId))) throw memberNotFound();
    return true;
  },
};

type MemberParent = ChannelMember;

export const channelMemberFieldResolvers = {
  Channel: {
    members: async (c: Channel, { first, after }: { first?: number | null; after?: string | null }, ctx: Context) => {
      // The row that reached here was authorized by its own door; this field asks the read gate again (the read gate
      // alone: the post gate answers nothing here). Nullable, so a refusal nulls this field, not a whole Channel list.
      const gate = await gateChannel(ctx, c.id, { readOnly: true });
      return memberPage(ctx, { channelId: gate.channelId }, first, after);
    },
  },
  ChannelMember: {
    channel: (m: MemberParent, _: unknown, ctx: Context) => ctx.db.channel.findUniqueOrThrow({ where: { id: m.channelId } }),
    // #9213 (QALV, hrn:node:hadronmemory.com:specs:cor:dmo:090:00): a member's read position and notify setting are visible
    // only on their own membership. One place for every door that returns a row (Channel.members, myChannelMembership,
    // myChannels, join, add, update): the row is the caller's own, or the field is null. A writer may still SET another
    // member's notify; the answer just does not show it. canPost and active stay visible.
    notify: async (m: MemberParent, _: unknown, ctx: Context) => ((await isOwnRow(ctx, m)) ? m.notify : null),
    lastSeenSeq: async (m: MemberParent, _: unknown, ctx: Context) => ((await isOwnRow(ctx, m)) ? m.lastSeenSeq : null),
    user: async (m: MemberParent, _: unknown, ctx: Context) => {
      // #9214: batched per request; #552: another tenant's person shows by handle and display name only.
      return m.userId ? memberUser(ctx, m.userId) : null;
    },
    worker: async (m: MemberParent, _: unknown, ctx: Context) => {
      // #9214: batched per request; the licence filter still decides each Worker.
      return m.workerId ? memberWorker(ctx, m.workerId) : null;
    },
  },
  ChannelMemberWorker: {
    displayName: (w: { id: string; name: string | null; slug: string; app: { urn: string } }) => workerDisplayName(w, w.app.urn),
    // #9214: the Agent row is batched per request; `readableNestedAgent` still gates each one, once per Agent.
    agent: (w: { agentId: string }, _: unknown, ctx: Context) => memberAgent(ctx, w.agentId, readableNestedAgent),
  },
};
