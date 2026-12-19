import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { openAlarmChainCount } from '../../../auth/lib/userMergeEffects.js';

/**
 * #838: count only; no alarm, task or App identifiers leave the event owner. #6915: the predicate is the merge's own
 * refusal (`openAlarmChainCount`), so the preview's blocker and the merge's `MERGE_USER_IN_OPEN_ALARMS` cannot drift.
 */
export async function userMergeOpenAlarmCount(db: PrismaClient, sourceId: string, targetId: string): Promise<number> {
  return openAlarmChainCount(db, sourceId, targetId);
}
