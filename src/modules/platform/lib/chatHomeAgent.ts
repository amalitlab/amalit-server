import type { Agent, Prisma } from '../../../generated/prisma/index.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';
import { canManageAgentSystemMemory } from './auth/managedSystemMemory.js';
import { isAgentInstalledAndLicensed } from './appAgent.js';
import { LINK_CAP_MEMORY_SELECT, cappedLinkLevel } from './auth/agentMemoryLinkCap.js';
import { AgentNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { AGENT_LINK_MEMORY_LIVE } from '../../core/lib/agentLinkMemoryLive.js';

/** The principal fields reach is judged from, and nothing else (#4105): deliberately NOT the GraphQL Context, so lib code
 * does not import from the api layer and cannot read `caller.db`. Every database read goes through the handle passed beside it.
 * A Context satisfies this structurally. */
export type ChatCaller = Parameters<typeof canManageAgentSystemMemory>[1];

/** The Agent columns reach is decided from. A row carrying them is judged as it is (it was just read); any other row is re-read. */
type AgentReachRow = { id: string; systemMemoryId?: string | null; deletedAt?: Date | null };

/** A retained chat pointer is not authority to read an Agent's definition. Gate the already-resolved Agent before any
 * system-memory reads, independently of the home's class.
 *
 * - App-bearing home (#4043): the home's App must still install and license the Agent. No manager exemption.
 * - App-less home (#4112), when the caller is passed (the response): the CURRENT principal must manage the Agent's
 *   system memory (cor:acl:010:01 system row, cor:dmo:050:13), the same manager arm start applies. PUBLIC visibility,
 *   org READER reach, the chat's creator and a historical App are not substitutes. Send uses the same judgement below.
 *
 * Returning null means "no Agent definition for this turn": the caller records the turn and routes nothing, with no
 * error and no new oracle (cor:cht:020:01).
 */
export async function chatHomeAgentIfReachable<T extends AgentReachRow>(
  db: DbClient,
  home: { appId: string | null },
  agent: T | null,
  caller?: ChatCaller,
): Promise<T | null> {
  if (!agent) return agent;
  if (home.appId) return await isAgentInstalledAndLicensed(db, home.appId, agent.id) ? agent : null;
  // `sendChatMessage` omits the caller here: it refuses an unreachable Agent instead (see {@link refuseUnreachableChatHomeAgent}).
  if (!caller) return agent;
  return await callerReachesAgent(db, caller, agent) ? agent : null;
}

/** #4112: App-less definition admission uses the shared manager predicate through the supplied DB handle, never
 * caller.db. A deleted or definition-less Agent is rejected before asking about current management.
 *
 * #4105: a row that carries `systemMemoryId` and `deletedAt` is judged as it is: every caller passes the row its own lookup
 * read a moment before ({@link resolveChatHomeAgent}), so the send path resolves the Agent once per turn instead of twice.
 * A row without those columns is re-read through the same handle. A caller holding an OLD row must re-read it itself. */
async function callerReachesAgent(db: DbClient, caller: ChatCaller, agent: AgentReachRow): Promise<boolean> {
  const current = 'systemMemoryId' in agent && 'deletedAt' in agent
    ? agent
    : await db.agent.findUnique({ where: { id: agent.id }, select: { systemMemoryId: true, deletedAt: true } });
  return !!current && !current.deletedAt && !!current.systemMemoryId
    && await canManageAgentSystemMemory(db, caller, current.systemMemoryId);
}

/** #4070 (send): an App-less home whose Agent the current caller cannot reach is refused as an unknown Agent,
 * AGENT_NOT_FOUND, exactly as the serve gate refuses it, but BEFORE any protected read (the pinned revision
 * included). App-bearing homes are unchanged (licence arm, empty result). Nothing has been written at this point. */
export async function refuseUnreachableChatHomeAgent(
  db: DbClient,
  home: { appId: string | null },
  agent: AgentReachRow | null,
  caller: ChatCaller,
): Promise<void> {
  if (agent && !home.appId && !await callerReachesAgent(db, caller, agent)) throw new AgentNotFoundError(agent.id);
}

/**
 * #4076: the ONE Agent lookup for a chat turn (sendChatMessage and processChatResponse).
 * Order is binding: resolve (a soft-deleted Agent is none, cor:dmo:010:04), then licence
 * ({@link chatHomeAgentIfReachable}), then the caller reads the Agent's definition.
 * A shared/user home pointer names its Agent; otherwise (legacy) the first non-deleted Agent
 * linked by a LIVE (not soft-deleted) memory item that has a system memory, in the documented order (createdAt, id).
 * `deletedAgentId` names a pointer's soft-deleted Agent so a caller can keep its own refusal.
 */
export async function resolveChatHomeAgent(
  db: DbClient,
  memory: { id: string; appId: string | null; sharedMemoryOfAgentId: string | null; userMemoryOfAgentId: string | null },
  caller: ChatCaller | undefined,
  // #5027 (BLIND F8 on #5391): required, so a new caller states whether it has a chat root (null: none, the pointer decides).
  chatRootId: string | null,
): Promise<{ agent: any | null; deletedAgentId: string | null }> {
  // #5027 Ask 6 (b): the chat's own recorded Agent first (a named home such as a group or a private memory carries no
  // per-Agent pointer, and another Agent's personal memory carries the wrong one), then today's memory pointer, then
  // the legacy memory item. A chat started before the record existed has a null and resolves exactly as before. The
  // reach and licence checks on the result are unchanged. Read only while the home still carries an App: every home
  // startChat accepts does, and a home that lost its App (the erasure detach, #4105) keeps today's answer, which
  // routes nothing once the pointer is cleared.
  // #8890 (#6382 C6a): the chat's seated Worker comes first: its Agent is the chat's. A chat with no Channel yet (before its
  // first turn adopts it), or one whose Channel seats no Worker, resolves as before.
  const seated = chatRootId
    ? (await db.channelMember.findFirst({
      where: SEATED_WORKER_MEMBER(chatRootId),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { worker: { select: { agentId: true } } },
    }))?.worker?.agentId ?? null
    : null;
  const recorded = seated ?? (chatRootId && memory.appId
    ? (await db.chatRootCounter.findUnique({ where: { chatRootNodeId: chatRootId }, select: { agentId: true } }))?.agentId ?? null
    : null);
  const pointer = recorded ?? memory.sharedMemoryOfAgentId ?? memory.userMemoryOfAgentId;
  let agent: any | null = null;
  let deletedAgentId: string | null = null;
  if (pointer) {
    const found = await db.agent.findUnique({ where: { id: pointer } });
    if (found?.deletedAt) deletedAgentId = found.id;
    else agent = found;
  } else {
    agent = (await legacyChatHomeAgents(db, [memory.id])).get(memory.id) ?? null;
  }
  return { agent: await chatHomeAgentIfReachable(db, memory, agent, caller), deletedAgentId };
}

/**
 * #3464 slice C: the legacy arm of the chat-home choice, batched. For each memory, the first non-deleted Agent that has a
 * system memory and is linked to it by a LIVE (not soft-deleted) memory item, in the documented order (createdAt, id).
 * A link counts only when `cappedLinkLevel` admits it for the Agent's tenant (an item that confers nothing does not choose
 * the Agent). A memory with no such Agent has no entry. {@link resolveChatHomeAgent} asks for one memory; `myChats` asks for many.
 * Only a memory with neither a recorded Agent nor a pointer reaches this arm.
 *
 * "Has a system memory" refuses NULL and '' alike, as the JS check this replaced did (#7884): the column has no foreign
 * key, so '' is storable, and {@link callerReachesAgent} reads '' as no definition too.
 */
export async function legacyChatHomeAgents(
  db: DbClient,
  memoryIds: readonly string[],
): Promise<Map<string, Agent>> {
  const chosen = new Map<string, Agent>();
  if (memoryIds.length === 0) return chosen;
  const where: Prisma.AgentWhereInput = {
    deletedAt: null,
    // Spelled as two operands for the reader; `<> ''` alone would drop NULL too.
    AND: [{ systemMemoryId: { not: null } }, { NOT: { systemMemoryId: '' } }],
    // #9075: both reads of the links (this one picks the Agents, the include below picks their links) leave out a memory of a
    // soft-deleted organization, so a link that confers nothing does not choose the Agent.
    memoryItems: { some: { memoryId: { in: [...memoryIds] }, deletedAt: null, memory: AGENT_LINK_MEMORY_LIVE } },
  };
  const order: Prisma.AgentOrderByWithRelationInput[] = [{ createdAt: 'asc' }, { id: 'asc' }];
  // One read serves one memory (the turn) and many (`myChats`), so the two answer alike. Only a memory with neither a
  // recorded Agent nor a pointer gets here, and the Agents linked to one such memory are few, so the single-memory case
  // reads them all rather than paging. A link counts only as far as the Agent's tenant reaches the memory on its own
  // (`cappedLinkLevel`, as `sharedChatKnowledgeMemoryIds` applies): an item that confers nothing does not choose the
  // Agent. The Agents come in the documented order, so the first one with a counted link to a memory is that memory's
  // choice.
  const agents = await db.agent.findMany({
    where,
    orderBy: order,
    include: {
      memoryItems: {
        where: { memoryId: { in: [...memoryIds] }, deletedAt: null, memory: AGENT_LINK_MEMORY_LIVE },
        select: { memoryId: true, role: true, memory: { select: LINK_CAP_MEMORY_SELECT } },
      },
    },
  });
  for (const { memoryItems, ...agent } of agents) {
    const tenant = { organizationId: agent.organizationId, ownerUserId: agent.ownerUserId };
    for (const item of memoryItems) {
      if (chosen.has(item.memoryId)) continue;
      if (cappedLinkLevel(tenant, item.memory, item.role) !== null) chosen.set(item.memoryId, agent);
    }
  }
  return chosen;
}

/**
 * #3464 slice C (design amendment 3): the chat roots whose chosen Agent is `agentId`, as a `where` over chat-root nodes,
 * so `myChats` lists exactly the chats {@link resolveChatHomeAgent} would answer with that Agent. The same order as the
 * turn: the chat's recorded Agent (only while its home memory has an App), else the memory's `sharedMemoryOfAgentId`,
 * else its `userMemoryOfAgentId`, else the legacy link. The legacy arm cannot be a clause (it is a first-by-order over
 * links), so the caller resolves it once with {@link legacyChatHomeAgents} and passes the memories whose choice is
 * `agentId`. Licence and install reach are NOT part of the choice (cor:acl:030:01, history survives a lapse).
 */
export function chatChosenByAgentWhere(agentId: string, legacyMemoryIds: readonly string[]): Prisma.NodeWhereInput {
  // #8890: no seat arm. A chat's seat is always the Agent this choice names: `startChat` seats a Worker of the Agent it
  // records, and adopt-on-touch seats the Agent `resolveChatHomeAgent` answers before any seat exists, which is this order.
  // So the turn (seat first) and the list agree, and the list keeps main's join count: a seat arm doubled the work the
  // planner and JIT do on `myChats` (measured on #9206), with no row it would change.
  const recordedWins: Prisma.NodeWhereInput = {
    chatRootCounter: { is: { agentId: { not: null } } },
    memory: { appId: { not: null } },
  };
  return {
    OR: [
      { chatRootCounter: { is: { agentId } }, memory: { appId: { not: null } } },
      {
        NOT: recordedWins,
        memory: { OR: [{ sharedMemoryOfAgentId: agentId }, { sharedMemoryOfAgentId: null, userMemoryOfAgentId: agentId }] },
      },
      {
        NOT: recordedWins,
        memory: { sharedMemoryOfAgentId: null, userMemoryOfAgentId: null, id: { in: [...legacyMemoryIds] } },
      },
    ],
  };
}

/** #8890: the live Worker member of a chat's own Channel (its seat). */
function SEATED_WORKER_MEMBER(chatRootId: string): Prisma.ChannelMemberWhereInput {
  return { channel: { chatRootNodeId: chatRootId, kind: 'AGENT_CHAT' }, workerId: { not: null }, removedAt: null };
}
