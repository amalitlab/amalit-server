import { filterReadableMemoryRecords, MEMORY_RECORD_GATE_SELECT, type Context } from '../api/graphql/schema/resolvers.helpers.js';

/** #838: collision rows owned by core, filtered through the memory record's actual read gate. */
export async function readableMemoryMergeCollisions(ctx: Context, sourceId: string, targetId: string) {
  const collisions = await ctx.db.$queryRaw<{ kind: string; resourceId: string; rule: string }[]>`
    SELECT 'memory-member' AS kind, s.memory_id AS "resourceId", 'strongest-memory-role' AS rule
      FROM memory_members s JOIN memory_members t ON t.memory_id = s.memory_id
      WHERE s.user_id = ${sourceId} AND t.user_id = ${targetId}
    UNION ALL
    SELECT 'memory-share', s.memory_id, 'strongest-share-role'
      FROM memory_shares s JOIN memory_shares t ON t.memory_id = s.memory_id
      WHERE s.grantee_id = ${sourceId} AND t.grantee_id = ${targetId}`;
  const memories = await ctx.db.memory.findMany({
    where: { id: { in: collisions.map(c => c.resourceId) }, deletedAt: null },
    select: MEMORY_RECORD_GATE_SELECT,
  });
  const readable = new Set((await filterReadableMemoryRecords(ctx, memories)).map(m => m.id));
  return collisions.filter(c => readable.has(c.resourceId));
}
