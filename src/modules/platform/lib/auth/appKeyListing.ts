/**
 * #6153 S5: the body of `appIdReach.keyListing` (`core/needs.ts`, "Who may read or write a memory"): the memories an App
 * key's `Query.memories` listing takes from its installed Agents (023-app-shape Phase 2b: App↔Agent is N:M via
 * AppAgent). Moved here from `core`'s listing (`resolvers.query.memory.ts`), the same queries in the same order on the
 * client the listing hands over: the App, its installations, the installed Agents with their live memory items (each
 * memory loaded with the listing's `include`), and the Agents whose installation is licensed. It answers the memory of
 * every item of a licensed Agent whose role grants the App its memory, in the order the listing walked them; the
 * listing keeps its own filters, its tenant comparison (`ownerUserId`) and the record gate for each row.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { AppKeyListing } from '../../../core/needs.js';
import { AGENT_LINK_MEMORY_LIVE } from '../../../core/lib/agentLinkMemoryLive.js';
import { listAppInstallations } from '../appInstallations.js';
import { activeAgentInstallLicenseIds, isGrantedAgentMemoryRole } from '../appAgent.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

export async function appKeyListing<I extends Prisma.MemoryInclude>(
  db: DbClient, appId: string, include: I,
): Promise<AppKeyListing<I> | null> {
  const app = await db.app.findUnique({
    where: { id: appId },
    select: {
      organizationId: true,
      ownerUserId: true,
      deletedAt: true,
      uninstalledAt: true,

    },
  });
  if (!app || app.deletedAt || app.uninstalledAt) return null;
  const installs = await listAppInstallations(db,appId);
  const installedAgents = await db.agent.findMany({where:{id:{in:installs.map(row=>row.agentId)}},include:{
    // #8847: and not a memory of a soft-deleted organization (AGENT_LINK_MEMORY_LIVE, as on Agent.memoryItems).
    memoryItems:{where:{deletedAt:null,memory:AGENT_LINK_MEMORY_LIVE},include:{memory:{include}}},
  }});
  const installedRows = installedAgents.map(agent=>({agent}));
  const licensedAgentIds = await activeAgentInstallLicenseIds(
    db, app,
    installedRows.map((row) => row.agent).filter((agent) => agent.deletedAt === null),
  );
  const memories: AppKeyListing<I>['memories'] = [];
  for (const aa of installedRows) {
    if (!licensedAgentIds.has(aa.agent.id)) continue;
    for (const item of aa.agent.memoryItems) {
      if (!isGrantedAgentMemoryRole(item.role)) continue;
      memories.push(item.memory as unknown as AppKeyListing<I>['memories'][number]);
    }
  }
  return { ownerUserId: app.ownerUserId, memories };
}
