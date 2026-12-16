import type { PrismaClient } from '../../../../generated/prisma/index.js';

/** #838: count only; no alarm, task or App identifiers leave the event owner. */
export async function userMergeOpenAlarmCount(db: PrismaClient, sourceId: string, targetId: string): Promise<number> {
  const [{ count }] = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM agent_team_events
    WHERE severity = 'alarm' AND acknowledged_at IS NULL
    AND (chain @> ${JSON.stringify([{ userId: sourceId }])}::jsonb OR chain @> ${JSON.stringify([{ userId: targetId }])}::jsonb)`;
  return count;
}
