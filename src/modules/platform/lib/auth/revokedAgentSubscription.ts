/**
 * #848 (cor:dmo:050:08, "A revoked licence refuses a new install"): a person whose AgentSubscription to an
 * Agent was REVOKED is refused when they create an App of their own with it or install it into an App they own. The
 * install never turns a revoked subscription back on: revocation stays sticky.
 *
 * Deliberately a separate check, not part of `ensureAgentSubscription`: `startChat` shares that helper and whether a chat
 * start is refused the same way is not ruled. Expired subscriptions are not refused here either (no code sets `expiresAt`
 * today; billing decides). Call it inside the install transaction, before the first write, so a revoke that committed
 * first is seen and the refusal leaves no App, AppAgent link or memory behind.
 *
 * The read takes `FOR SHARE`: a revoke racing the install either committed first (seen here, refused) or waits for the
 * install to commit and is then the existing revocation path's business. A plain read would let a revoke commit between
 * this check and the install without either side noticing.
 */
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';

export async function requireSubscriptionNotRevoked(
  db: Pick<PrismaClient, '$queryRaw'> | Prisma.TransactionClient,
  userId: string,
  agentId: string,
): Promise<void> {
  const rows = await db.$queryRaw<{ revoked_at: Date | null }[]>`
    SELECT revoked_at FROM agent_subscriptions
    WHERE user_id = ${userId} AND agent_id = ${agentId} FOR SHARE`;
  if (rows[0]?.revoked_at) {
    throw new GraphQLError('Your licence for this Agent was revoked, so it cannot be installed.', {
      extensions: { code: 'AGENT_SUBSCRIPTION_REVOKED' },
    });
  }
}
