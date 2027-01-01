import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { sendTriggerDetachedNotice, type TriggerDetachedNoticeContent } from '../../../auth/auth/email.js';
import type { DetachNotice } from './transferredTriggers.js';

/**
 * The owner notice of a detach (hadron-internal#267) by mail: one message to each live owner of the source organization that
 * has an address, listing its own triggers that were switched off. Every owner is tried; if any send fails (or no owner has an
 * address) it throws after the rest, so the detach report counts the organization as one whose notice failed. The App log
 * entry written with each detach is the durable notice; this one reaches the owner's inbox.
 */
export function tellOwnersByEmail(
  db: PrismaClient,
  send: (to: string, content: TriggerDetachedNoticeContent) => Promise<void> = sendTriggerDetachedNotice,
): (notice: DetachNotice) => Promise<void> {
  return async (notice) => {
    const org = await db.organization.findUniqueOrThrow({ where: { id: notice.organizationId }, select: { name: true } });
    const owners = await db.user.findMany({ where: { id: { in: notice.ownerUserIds }, email: { not: null } }, select: { email: true } });
    if (owners.length === 0) throw new Error('no owner has an email address');
    let failed = 0;
    for (const owner of owners) {
      try { await send(owner.email!, { organizationName: org.name, entries: notice.entries }); } catch { failed += 1; }
    }
    if (failed > 0) throw new Error(`${failed} owner notice(s) failed`);
  };
}
