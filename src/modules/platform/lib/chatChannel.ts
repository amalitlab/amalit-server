/**
 * #8890 (#6382 C6a, plan 5.1 and 5.2): a chatbot chat is a Channel of kind `AGENT_CHAT`
 * (hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge).
 *
 * - `startChat` opens the Channel with its root, in its own transaction ({@link openChatChannel}), with its members: the
 *   person the chat is started for, and the seated Worker. A chat an App key starts for a visitor with no account has one
 *   member, its Worker (Q14): a member row needs a user or a Worker (`num_nonnulls(user_id, worker_id) = 1`).
 * - A chat started before this slice has no Channel. The first write of its turn adopts it, under the chat-root lock
 *   ({@link adoptChatChannel}), before anything else is written; the adoption script is #8891 (C6b).
 * - The seated Worker is the Agent's first non-retired Worker in the chat's App (QAFV = a; the rule
 *   `channelReadState.markWorkerOf` keeps for an Agent-in-App cursor).
 * - The two surfaces take one kind each: the chat surface `AGENT_CHAT` only, the team-channel surface `CHAT` only
 *   ({@link CHANNEL_KIND_MISMATCH}).
 *
 * Who may write a chat is unchanged: the host memory's gate (cor:acl:030:01). Membership grants nothing here; posting
 * needs it only from C5 (#8889).
 */
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';

type Tx = Prisma.TransactionClient;

/** A surface reached a Channel of the other kind: a team surface a chatbot chat, or a chat surface a team Channel. */
export const CHANNEL_KIND_MISMATCH = 'CHANNEL_KIND_MISMATCH';

export function channelKindMismatchError(surface: 'team' | 'chat'): GraphQLError {
  return new GraphQLError(
    surface === 'team'
      ? 'This Channel is a chatbot chat: it is written only by its turns (sendChatMessage).'
      : 'This Channel is a team channel: it is written only by its posts (createTeamChatMessage).',
    { extensions: { code: CHANNEL_KIND_MISMATCH } },
  );
}

/**
 * #8890: a team-channel door that resolved a chatbot chat's Channel. Only the chat's own person (a live member) learns
 * which kind it is (`CHANNEL_KIND_MISMATCH`); anyone else gets the door's own no match, because the host memory's gate decides who
 * may see a chat (cor:acl:030:01: a chat has no access of its own, so there is no chat private to its starter inside a memory
 * others read; `chatLocFilter` only narrows the candidates of a lookup), and the kind would tell a reader who is not the chat's
 * person that a chat lives at that ref.
 */
export async function chatChannelRefusal(
  db: Pick<Tx, 'channelMember'>,
  channelId: string,
  userId: string | null | undefined,
  noMatch: () => GraphQLError,
): Promise<GraphQLError> {
  if (!userId) return noMatch();
  const own = await db.channelMember.findFirst({ where: { channelId, userId, removedAt: null }, select: { id: true } });
  return own ? channelKindMismatchError('team') : noMatch();
}

/** The chat's seat (QAFV = a): the Agent's first non-retired Worker in the App, oldest first, then by id. */
export async function seatedWorkerId(db: Pick<Tx, 'worker'>, agentId: string, appId: string): Promise<string | null> {
  const row = await db.worker.findFirst({
    where: { agentId, appId, retiredAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  return row?.id ?? null;
}

/** The chat's name: its root's own segment (`chats:<name>`), as `startChat` mints it, never its title (plan 5.1). */
export function chatChannelName(loc: string): string {
  return loc.slice(loc.lastIndexOf(':') + 1);
}

export interface ChatChannelMembers {
  /** The person the chat is for; null for a visitor with no account. */
  personUserId: string | null;
  /** The seated Worker; null when the chat's Agent has none in its App. */
  workerId: string | null;
  /** The Worker's script state, as stored (sealed when the memory is encrypted). */
  scriptState?: Prisma.InputJsonValue | null;
  /** Who added them: the starter, or null when a turn adopts the chat. */
  addedBy: string | null;
}

/**
 * Open a chat's Channel and its members, in the caller's transaction, under the chat's own path locks (`startChat` holds
 * the ancestor locks of the root it has just created; an adoption holds the chat-root lock).
 */
export async function openChatChannel(
  tx: Tx,
  args: { rootId: string; memoryId: string; loc: string; createdBy: string | null; lastSeq: number } & ChatChannelMembers,
): Promise<{ id: string }> {
  const channel = await tx.channel.create({
    data: {
      id: generateId(),
      memoryId: args.memoryId,
      loc: args.loc,
      name: chatChannelName(args.loc),
      kind: 'AGENT_CHAT',
      chatRootNodeId: args.rootId,
      lastSeq: args.lastSeq,
      createdBy: args.createdBy,
    },
    select: { id: true },
  });
  const rows: Prisma.ChannelMemberCreateManyInput[] = [];
  if (args.personUserId) rows.push({ id: generateId(), channelId: channel.id, userId: args.personUserId, addedBy: args.addedBy });
  if (args.workerId) {
    rows.push({
      id: generateId(), channelId: channel.id, workerId: args.workerId, addedBy: args.addedBy,
      ...(args.scriptState != null ? { scriptState: args.scriptState } : {}),
    });
  }
  if (rows.length) await tx.channelMember.createMany({ data: rows });
  return channel;
}

/** The Channel a chat root stands on, live or deleted, with its kind. */
export async function channelOfChatRoot(db: Pick<Tx, 'channel'>, rootId: string): Promise<{ id: string; kind: 'CHAT' | 'AGENT_CHAT'; deletedAt: Date | null } | null> {
  return db.channel.findUnique({ where: { chatRootNodeId: rootId }, select: { id: true, kind: true, deletedAt: true } });
}

/** A starter's id, when it names a live person (a visitor chat stores "anonymous", and an erased person is gone). */
async function livePerson(tx: Tx, userId: unknown): Promise<string | null> {
  if (typeof userId !== 'string' || userId === 'anonymous') return null;
  const user = await tx.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true } });
  return user?.id ?? null;
}

/**
 * Adopt-on-touch (plan B11): a chat started before #8890 has no Channel. The first write of a turn on it opens one, under the
 * chat-root lock the caller holds, before any other write of the turn: its starter (when the chat's data names a live
 * person) and the seated Worker of the chat's Agent (the Agent the turn resolves, `resolveChatHomeAgent`; none when it
 * resolves none) become its members, the Worker carrying the chat's script state byte for byte (its ciphertext stays valid
 * under the same memory key), and `lastSeq` is the chat's high-water seq. A concurrent adoption is serialized by the lock;
 * the second finds the first's row.
 */
export async function adoptChatChannel(
  tx: Tx,
  chat: { id: string; memoryId: string; loc: string },
  starter: unknown,
  lastSeq: number,
  seatAgentId: (tx: Tx) => Promise<string | null>,
): Promise<void> {
  if (await channelOfChatRoot(tx, chat.id)) return;
  const memory = await tx.memory.findUniqueOrThrow({ where: { id: chat.memoryId }, select: { appId: true } });
  const agentId = memory.appId ? await seatAgentId(tx) : null;
  const workerId = agentId && memory.appId ? await seatedWorkerId(tx, agentId, memory.appId) : null;
  const engine = await tx.chatRootEngineState.findUnique({ where: { chatRootNodeId: chat.id }, select: { state: true } });
  const root = await tx.node.findUniqueOrThrow({ where: { id: chat.id }, select: { createdBy: true } });
  await openChatChannel(tx, {
    rootId: chat.id, memoryId: chat.memoryId, loc: chat.loc, createdBy: root.createdBy, lastSeq,
    personUserId: await livePerson(tx, starter),
    workerId,
    scriptState: (engine?.state ?? null) as Prisma.InputJsonValue | null,
    addedBy: null,
  });
}
