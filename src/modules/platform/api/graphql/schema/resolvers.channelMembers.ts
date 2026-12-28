/**
 * #8888 (#6382 piece 2, slice C4): the membership API, five writes and three reads (plan section 5.3, with the gates of
 * 5.4 as QAGQ = A amended them). Plan: hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge.
 *
 * Every door first resolves the Channel through the team-chat READ gate (`resolveMembershipChannel`), so a caller who
 * cannot read the host memory gets the Channel's no-match answer from all eight, never a membership code
 * (`cor:api:140:03`). Then a closed encrypted host memory refuses SESSION_EXPIRED (#8888 item 4).
 *
 * - Joining is read access (QAGQ = A, Holger: "you can join channels that you can see"; Vera, chat #213338). A
 *   reader who joins is a member with `canPost` false; a writer with `canPost` true. A Worker never joins by itself
 *   (R23). In a private memory only the owner (D-004).
 * - Adding someone else needs the host memory's write gate (the post gate). A person added must be able to read the
 *   memory, judged as that person, which also refuses one whose organization membership is deleted. In a private
 *   memory only Workers or the owner (D-004).
 * - Updating and removing: the member themself, decided on the row's `userId` (no argument names whose row it is), or
 *   anyone who may write the host memory.
 * - Re-joining (#6382 open question 17, pending; built as recommended, fail-closed): a person removed by someone
 *   else cannot join again by themself (CHANNEL_MEMBER_REMOVED); a writer's add brings them back. Who left by
 *   themself may re-join.
 * - Membership never grants (cor:dmo:090:04): posting stays gated on the memory; C5 (#8889) adds the member check.
 */
import { GraphQLError } from 'graphql';
import type { Channel, ChannelMember, ChannelNotify, Prisma } from '../../../../../generated/prisma/index.js';
import { type Context, accessibleMemoryIdsAmong, requireCallerIdentity } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { resolveMembershipChannel } from './resolvers.teamChat.js';
import { resolveReadableWorkerRef, workerNotFound } from './resolvers.worker.js';
import { readableNestedAgent } from './resolvers.helpers.nestedAgent.js';
import { workerDisplayName } from '../../../lib/workerDisplayName.js';
import {
  type Participant,
  ensureChannelMember,
  endChannelMember,
  hostMemoryOpen,
  RemovedBySomeoneElseError,
  requireHostMemoryOpen,
  workerLicenceFilter,
} from '../../../lib/channelMembers.js';

const MAX_PAGE = 200;

const memberCode = (code: string, message: string) => new GraphQLError(message, { extensions: { code } });
const memberNotFound = () => memberCode('NOT_FOUND', 'No match for memberId.');

/** A caller acting as a Worker: a worker session's credential, or a request inside a session bound to a Worker. */
async function callerWorkerId(ctx: Context): Promise<string | null> {
  if (ctx.workerCredential) return ctx.workerCredential.workerId;
  if (!ctx.sessionId) return null;
  const session = await ctx.db.session.findUnique({ where: { id: ctx.sessionId }, select: { workerId: true } });
  return session?.workerId ?? null;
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

/** A membership write is never made by a support session (the #876 class) nor by nobody. */
function requireWritingCaller(ctx: Context): string {
  requireCallerIdentity(ctx);
  if (ctx.impersonation) throw forbiddenError();
  if (!ctx.userId) throw unauthenticatedError();
  return ctx.userId;
}

/** The gate for a door that names a Channel: read gate (concealing), then the host memory must be open. */
async function gateChannel(ctx: Context, channelRef: string) {
  const gate = await resolveMembershipChannel(ctx, channelRef);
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
    const mine = await ctx.db.channelMember.findMany({
      where: { removedAt: null, ...(me.userId ? { userId: me.userId } : { workerId: me.workerId }), channel: { deletedAt: null } },
      select: { channel: { select: { memoryId: true } } },
    });
    // Only Channels the caller can still read (membership never grants), and none in a closed encrypted memory.
    const readable = await accessibleMemoryIdsAmong(ctx, [...new Set(mine.map((m) => m.channel.memoryId))]);
    const open: string[] = [];
    for (const memoryId of readable) if (await hostMemoryOpen(ctx.db, memoryId)) open.push(memoryId);
    return memberPage(
      ctx,
      {
        ...(me.userId ? { userId: me.userId } : { workerId: me.workerId }),
        channel: { deletedAt: null, memoryId: { in: open }, ...(appId ? { memory: { appId } } : {}) },
      },
      first,
      after,
    );
  },
};

export const channelMemberMutations = {
  joinChannel: async (_: unknown, { channelRef }: { channelRef: string }, ctx: Context): Promise<ChannelMember> => {
    const userId = requireWritingCaller(ctx);
    // A property of the caller, not of the Channel, so it is refused before the gate and tells nothing about the Channel.
    if (await callerWorkerId(ctx)) {
      throw memberCode('CHANNEL_MEMBER_WORKER_CANNOT_JOIN', 'A Worker never joins a Channel by itself; someone who may write the host memory adds it.');
    }
    const gate = await gateChannel(ctx, channelRef);
    const memory = await hostMemory(ctx, gate.memoryId);
    if (memory.class === 'private' && memory.userId !== userId) {
      throw memberCode('CHANNEL_MEMBER_PRIVATE_MEMORY', "Only the owner may join a Channel in a private memory.");
    }
    // QAGQ = A: reading the host memory is enough to join; posting stays the memory's write gate.
    try {
      return await ensureChannelMember(ctx.db, gate, { userId }, { canPost: gate.canPost, addedBy: userId, selfJoin: true });
    } catch (e) {
      if (e instanceof RemovedBySomeoneElseError) {
        // #6382 Q17 (pending; recommended No, fail-closed): only someone who may write the host memory adds them back.
        throw memberCode('CHANNEL_MEMBER_REMOVED', 'You were removed from this Channel; someone who may write the host memory can add you back.');
      }
      throw e;
    }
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
    const gate = await gateChannel(ctx, args.channelRef);
    if (!!args.userRef === !!args.workerRef) {
      throw memberCode('BAD_USER_INPUT', 'Name exactly one of userRef and workerRef.');
    }
    // Adding someone else is a write to the host memory.
    if (!gate.canPost) throw forbiddenError();
    const notify = args.notify ?? undefined;
    if (args.workerRef) {
      const { worker } = await resolveReadableWorkerRef(ctx, args.workerRef);
      const row = await ctx.db.worker.findUniqueOrThrow({ where: { id: worker.id }, select: { id: true, appId: true } });
      // Plan 4.4: a Worker the licence filter hides is one the caller cannot name.
      if (!(await workerLicenceFilter(ctx.db)(row))) throw workerNotFound(args.workerRef);
      return ensureChannelMember(ctx.db, gate, { workerId: row.id }, { notify, canPost: args.canPost ?? true, addedBy: callerId });
    }
    const userRef = args.userRef!.trim();
    let userId: string;
    try {
      ({ id: userId } = await resolveUserRef(ctx.db, userRef));
    } catch {
      throw memberCode('USER_NOT_FOUND', 'No match for userRef.');
    }
    const memory = await hostMemory(ctx, gate.memoryId);
    if (memory.class === 'private' && memory.userId !== userId) {
      throw memberCode('CHANNEL_MEMBER_PRIVATE_MEMORY', 'Only Workers, or the owner, may be added to a Channel in a private memory.');
    }
    // The person is judged as themself, by the same gate: one who cannot read the memory (a deleted organization
    // membership among the reasons) is not added, and one who can only read it is added unable to post.
    let theirs;
    try {
      theirs = await resolveMembershipChannel({ db: ctx.db, userId, roles: [] } as unknown as Context, gate.channelId);
    } catch (e) {
      if (e instanceof GraphQLError && e.extensions?.code === 'CHANNEL_NOT_FOUND') {
        throw memberCode('FORBIDDEN', 'That person cannot read the host memory, so they cannot be a member.');
      }
      throw e;
    }
    return ensureChannelMember(ctx.db, gate, { userId }, { notify, canPost: (args.canPost ?? true) && theirs.canPost, addedBy: callerId });
  },

  updateChannelMember: async (
    _: unknown,
    args: { memberId: string; notify?: ChannelNotify | null; canPost?: boolean | null; active?: boolean | null },
    ctx: Context,
  ): Promise<ChannelMember> => {
    requireWritingCaller(ctx);
    const { row, gate } = await gateMember(ctx, args.memberId);
    if (!(await isOwnRow(ctx, row)) && !gate.canPost) throw forbiddenError();
    // Membership never grants: a member who may only read cannot give themself posting.
    if (args.canPost === true && !gate.canPost) throw forbiddenError();
    return ctx.db.channelMember.update({
      where: { id: row.id },
      data: {
        ...(args.notify != null ? { notify: args.notify } : {}),
        ...(args.canPost != null ? { canPost: args.canPost } : {}),
        ...(args.active != null ? { active: args.active } : {}),
      },
    });
  },

  removeChannelMember: async (_: unknown, { memberId }: { memberId: string }, ctx: Context): Promise<boolean> => {
    const userId = requireWritingCaller(ctx);
    const { row, gate } = await gateMember(ctx, memberId);
    if (!(await isOwnRow(ctx, row)) && !gate.canPost) throw forbiddenError();
    if (!(await endChannelMember(ctx.db, row.id, userId))) throw memberNotFound();
    return true;
  },
};

type MemberParent = ChannelMember;

export const channelMemberFieldResolvers = {
  Channel: {
    members: async (c: Channel, { first, after }: { first?: number | null; after?: string | null }, ctx: Context) => {
      // The row that reached here was authorized by its own door; this field asks the read gate again.
      const gate = await gateChannel(ctx, c.id);
      return memberPage(ctx, { channelId: gate.channelId }, first, after);
    },
  },
  ChannelMember: {
    channel: (m: MemberParent, _: unknown, ctx: Context) => ctx.db.channel.findUniqueOrThrow({ where: { id: m.channelId } }),
    user: async (m: MemberParent, _: unknown, ctx: Context) => {
      if (!m.userId) return null;
      const u = await ctx.db.user.findUnique({ where: { id: m.userId }, select: { handle: true, name: true } });
      // #552: another tenant's person shows by handle and display name only; the projection type has nothing else.
      return u ? { handle: u.handle, displayName: u.name?.trim() || u.handle } : null;
    },
    worker: async (m: MemberParent, _: unknown, ctx: Context) => {
      if (!m.workerId) return null;
      const w = await ctx.db.worker.findUnique({
        where: { id: m.workerId },
        select: { id: true, name: true, slug: true, runBy: true, appId: true, agentId: true, app: { select: { urn: true } } },
      });
      if (!w || !(await workerLicenceFilter(ctx.db)(w))) return null;
      return w;
    },
  },
  ChannelMemberWorker: {
    displayName: (w: { id: string; name: string | null; slug: string; app: { urn: string } }) => workerDisplayName(w, w.app.urn),
    agent: async (w: { agentId: string }, _: unknown, ctx: Context) => {
      const agent = await ctx.db.agent.findUnique({ where: { id: w.agentId } });
      return readableNestedAgent(ctx, agent);
    },
  },
};
