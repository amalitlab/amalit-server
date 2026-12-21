/**
 * #6153 S6: whether ANY live App grant reaches a memory, the question the task-visibility warning asks
 * (`core`'s `resolvers.memoryConfigWarnings.ts`, `taskMemoryCoversTargetReaders`) through `core`'s register of access rules
 * (`readGrantReach.reachesAnyone`, `core/needs.ts`). Advisory: it decides no read and no write. Moved unchanged from that
 * file (only `export` added), so the grant tables' SQL stays in `platform`.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { grantLiveSql } from './live.js';
import { MEMORY_READ_ACTION } from './readGrant.js';
import { MEMORY_WRITE_ACTION, grantNamesMemorySql } from './writeGrant.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

/** True when a live `memory.read` or `memory.write` grant names `memoryId`, or a live `memory.read` names `organizationId`. */
export async function grantReachesTarget(db: DbClient, memoryId: string, organizationId: string | null): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT g.id FROM grants g
    WHERE g.action IN (${MEMORY_READ_ACTION}, ${MEMORY_WRITE_ACTION}) AND ${grantLiveSql('g')}
      AND (${grantNamesMemorySql('g', memoryId)}
        OR (g.action = ${MEMORY_READ_ACTION} AND ${organizationId}::text IS NOT NULL
            AND g.action_values -> 'memory' = to_jsonb(${organizationId}::text)))
    LIMIT 1`;
  return rows.length > 0;
}
