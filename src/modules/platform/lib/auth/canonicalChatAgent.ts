import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { AgentNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { isAgentInstalledAndLicensed } from '../appAgent.js';

/**
 * The Agent of a chat in an App member holding (internal#5). Chat data is user-writable: its Agent pointer is a
 * candidate, never authority, so it is judged against what the server recorded when the chat started
 * (`chat_root_counters.agent_id`).
 *
 * - No string pointer, or one that names another Agent than the recorded one: refused (a forged or foreign pointer).
 * - A soft-deleted Agent: AGENT_NOT_FOUND, as every other chat door answers (#3654).
 * - A recorded Agent that lost its install or licence: `null`, as `resolveChatHomeAgent` answers for any home: the turn
 *   gets no definition and no error (cor:cht:020:01), with no definition or edge read.
 * - With no recorded Agent the pointer alone cannot be trusted, so an unlicensed one is refused.
 */
export async function canonicalChatAgent(
  db: PrismaClient,
  memory: { appId: string | null },
  data: Record<string, unknown>,
  chatRootId: string,
) {
  const unavailable = () => new GraphQLError('The chat Agent is unavailable.', { extensions: { code: 'FORBIDDEN' } });
  const candidate = typeof data.agentId === 'string' ? data.agentId : null;
  if (!memory.appId || !candidate) throw unavailable();
  const recorded = (await db.chatRootCounter.findUnique({ where: { chatRootNodeId: chatRootId }, select: { agentId: true } }))?.agentId ?? null;
  if (recorded && recorded !== candidate) throw unavailable();
  const agent = await db.agent.findUnique({ where: { id: candidate } });
  if (!agent) throw unavailable();
  if (agent.deletedAt) throw new AgentNotFoundError(agent.id);
  if (await isAgentInstalledAndLicensed(db, memory.appId, agent.id)) return agent;
  if (recorded) return null;
  throw unavailable();
}
