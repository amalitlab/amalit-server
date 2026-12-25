import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { isActiveAgentSubscription } from '../agentSubscription.js';
import { isAgentInstalledAndLicensed } from '../appAgent.js';

/**
 * `memberHolding.licensed` (internal#5): canonical owner holdings use current App authority, never the provisioning Agent.
 * Strict ownership does not require AppMember (App-managed identities have none). #934: a user's session binding is
 * attribution only, so this asks for at least one Agent the owner actively subscribes to that is installed and licensed
 * in the App now.
 */
export async function memberHoldingLicensed(db: DbClient, appId: string, userId: string): Promise<boolean> {
  const subscriptions = await db.agentSubscription.findMany({ where: { userId } });
  for (const sub of subscriptions) {
    if (isActiveAgentSubscription(sub) && await isAgentInstalledAndLicensed(db as PrismaClient, appId, sub.agentId)) return true;
  }
  return false;
}
