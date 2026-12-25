import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { isAgentInstalledAndLicensed } from '../appAgent.js';

/** Chat data is user-writable: its Agent pointer is a candidate, never authority. */
export async function canonicalChatAgent(
  db: PrismaClient,
  memory: { appId: string | null },
  data: Record<string, unknown>,
) {
  if (memory.appId && typeof data.agentId === 'string') {
    const agent = await db.agent.findUnique({ where: { id: data.agentId } });
    if (agent && !agent.deletedAt && await isAgentInstalledAndLicensed(db, memory.appId, agent.id)) return agent;
  }
  throw new GraphQLError('The chat Agent is unavailable.', { extensions: { code: 'FORBIDDEN' } });
}
