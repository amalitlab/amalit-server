/**
 * #8887 (#6382 C3b): a test that deletes the member rows a rule made (to start a Worker's mark from nothing) and still expects the rule
 * to register the Worker puts the member rows back through the function the migration's copy and the register trigger use.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';

export async function expandRulesToMembers(db: Pick<PrismaClient, '$executeRaw'>): Promise<void> {
  await db.$executeRaw`SELECT channel_member_from_rules(p.worker_id, p.channel_id, false, NULL, NULL)
    FROM (SELECT DISTINCT wid AS worker_id, e.channel_id FROM register_entries e, LATERAL channel_member_rule_workers(e) AS wid WHERE e.deleted_at IS NULL) p
    ORDER BY p.channel_id, p.worker_id`;
}
