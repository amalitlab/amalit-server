/**
 * sendUserDeletionNotices — the post-commit sender for the notice an administrator's erasure of a user leaves
 * behind (#1647, cor:aut:020:03).
 *
 * The deletion transaction wrote a PENDING intent with the recipient address encrypted. This moves each intent
 * PENDING -> SENT on the provider's acknowledgement, retries a failure up to MAX_NOTICE_ATTEMPTS, then FAILED; an
 * intent with no recipient, or no configured sender, is UNAVAILABLE. The ciphertext is cleared at every terminal state
 * (FAILED, UNAVAILABLE and SENT alike). A restart resumes whatever is still PENDING. The notice text carries no reason.
 *
 * ## Exclusive claim (lease)
 *
 * A try is claimed BEFORE the send, under a lease: `attempts` is incremented, `leaseUntil` set and a fresh `claimToken`
 * stored, in one guarded update that only succeeds while no live lease exists. So:
 *  - no pass claims a notice while another pass's send is in flight (the lease is live);
 *  - a crash after the claim burns that try and the lease expires; if that was the LAST try the notice settles FAILED
 *    without a further send (a hard ceiling, never an attempt 4);
 *  - a failure is settled ONLY by the claim that owns it (token match), so a stale pass can neither fail nor release a
 *    newer claim; a SUCCESS settles SENT whichever claim it came from, because the message was in fact delivered, and
 *    nothing may overwrite it afterwards. Delivery stays at-least-once: a lease that expires mid-send can allow a
 *    second send.
 *
 * Run one pass by hand:
 *   tsx scripts/jobs/sendUserDeletionNotices.ts
 */

import { randomBytes } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { authNeeds, type LinkedServer } from '../needs.js';
import { isEmailSenderConfigured, sendAccessEndNotice, sendAccountDeletionNotice } from '../auth/email.js';
import { decryptToken } from '../../../shared/lib/tokenCrypto.js';
import { refuseDirectRun } from '../../../shared/jobs/isProcessEntry.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

export const MAX_NOTICE_ATTEMPTS = 3;
/** Longer than any sane provider call; a claim older than this is a crashed or hung pass. */
export const NOTICE_LEASE_MS = 5 * 60 * 1000;

export interface NoticeSender {
  configured: () => boolean;
  /**
   * `act` is the access record's act (amalit-server#9738); the deletion notices have none. `scope` (amalit-server#8936): only a deletion
   * notice on a registry server carries it: the deletion was this server's only, and the servers a link was issued to.
   */
  send: (to: string, act?: string, scope?: { registry: true; linkedServers: LinkedServer[] }) => Promise<void>;
}

const emailSender: NoticeSender = { configured: isEmailSenderConfigured, send: (to, _act, scope) => sendAccountDeletionNotice(to, scope) };
const accessEndEmailSender: NoticeSender = { configured: isEmailSenderConfigured, send: sendAccessEndNotice };

/** A notice intent's row: the same columns in `user_deletion_notices` and `user_access_end_notices` (#9637). */
interface NoticeRow { auditId: string; recipientCiphertext: string | null; attempts: number; audit?: { act: string }; linkedServersCiphertext?: string | null }
/**
 * The two calls a pass makes on a notice table. The two tables have the same columns, but Prisma's delegates are two types,
 * so each table gets an adapter that states its own argument types: no cast, and a column that changed in one table
 * stops compiling here.
 */
interface NoticeTable {
  /** What a terminal state clears besides the address: the deletion notice's list of linked servers (#8936); the other table has none. */
  terminalExtra: { linkedServersCiphertext: null } | Record<string, never>;
  /** The deletion notice says what the deletion reached on a registry server; End access's does not. */
  scoped: boolean;
  findMany(args: { where: { status: 'PENDING' }; orderBy: { createdAt: 'asc' }; take: number }): Promise<NoticeRow[]>;
  updateMany(args: { where: NoticeWhere; data: NoticeData }): Promise<{ count: number }>;
}
type NoticeWhere = Prisma.UserDeletionNoticeWhereInput & Prisma.UserAccessEndNoticeWhereInput & Prisma.UserSuspensionNoticeWhereInput;
type NoticeData = Prisma.UserDeletionNoticeUpdateManyMutationInput & Prisma.UserAccessEndNoticeUpdateManyMutationInput
  & Prisma.UserSuspensionNoticeUpdateManyMutationInput;

const deletionNoticeTable = (db: PrismaClient): NoticeTable => ({
  terminalExtra: { linkedServersCiphertext: null },
  scoped: true,
  findMany: (args) => db.userDeletionNotice.findMany(args),
  updateMany: (args) => db.userDeletionNotice.updateMany(args),
});
const accessEndNoticeTable = (db: PrismaClient): NoticeTable => ({
  terminalExtra: {},
  scoped: false,
  findMany: (args) => db.userAccessEndNotice.findMany(args),
  updateMany: (args) => db.userAccessEndNotice.updateMany(args),
});
/** #9738: a suspension's or a lift's notice, read with its record's act, which chooses the text. */
const suspensionNoticeTable = (db: PrismaClient): NoticeTable => ({
  terminalExtra: {},
  scoped: false,
  findMany: (args) => db.userSuspensionNotice.findMany({ ...args, include: { audit: { select: { act: true } } } }),
  updateMany: (args) => db.userSuspensionNotice.updateMany(args),
});

/** The list the deletion transaction stored, encrypted: JSON `[{id, url}]`. */
function linkedServersOf(ciphertext: string): LinkedServer[] {
  const parsed: unknown = JSON.parse(decryptToken(ciphertext));
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((e): LinkedServer[] =>
    e && typeof e === 'object' && typeof (e as LinkedServer).id === 'string'
      ? [{ id: (e as LinkedServer).id, url: typeof (e as LinkedServer).url === 'string' ? (e as LinkedServer).url : null }] : []);
}

/** One pass over the PENDING intents. Returns how many reached a terminal state. */
export async function processUserDeletionNotices(
  db: PrismaClient,
  sender: NoticeSender = emailSender,
  now: () => Date = () => new Date(),
): Promise<number> {
  return processNoticeIntents(deletionNoticeTable(db), sender, now);
}

/**
 * amalit-server#9637: one pass over the PENDING notices of End access (`user_access_end_notices`), with the same states,
 * lease and tries as the deletion notices. Returns how many reached a terminal state.
 */
export async function processUserAccessEndNotices(
  db: PrismaClient,
  sender: NoticeSender = accessEndEmailSender,
  now: () => Date = () => new Date(),
): Promise<number> {
  // End access's table holds only End access's notices; a suspension's or a lift's are in their own (#9738), with the
  // record's act read for the text.
  const ended = await processNoticeIntents(accessEndNoticeTable(db), { ...sender, send: (to) => sender.send(to, 'end-access') }, now);
  const suspension = await processNoticeIntents(suspensionNoticeTable(db), sender, now);
  return ended + suspension;
}

async function processNoticeIntents(table: NoticeTable, sender: NoticeSender, now: () => Date): Promise<number> {
  const pending = await table.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  let terminal = 0;
  const terminalData = { recipientCiphertext: null, leaseUntil: null, claimToken: null, ...table.terminalExtra };
  for (const notice of pending) {
    if (!notice.recipientCiphertext || !sender.configured()) {
      const done = await table.updateMany({
        where: { auditId: notice.auditId, status: 'PENDING', OR: [{ leaseUntil: null }, { leaseUntil: { lt: now() } }] },
        data: { status: 'UNAVAILABLE', ...terminalData },
      });
      terminal += done.count;
      continue;
    }
    const at = now();
    // The ceiling: an expired lease on the last try is a crashed final attempt. No further send.
    if (notice.attempts >= MAX_NOTICE_ATTEMPTS) {
      const done = await table.updateMany({
        where: { auditId: notice.auditId, status: 'PENDING', attempts: { gte: MAX_NOTICE_ATTEMPTS }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }] },
        data: { status: 'FAILED', ...terminalData },
      });
      terminal += done.count;
      continue;
    }
    const token = randomBytes(12).toString('hex');
    const claimed = await table.updateMany({
      where: {
        auditId: notice.auditId,
        status: 'PENDING',
        attempts: notice.attempts,
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }],
      },
      data: { attempts: notice.attempts + 1, leaseUntil: new Date(at.getTime() + NOTICE_LEASE_MS), claimToken: token },
    });
    if (claimed.count === 0) continue;
    try {
      await sender.send(decryptToken(notice.recipientCiphertext), notice.audit?.act, table.scoped && authNeeds.use('registryMode')() === 'registry'
        ? { registry: true, linkedServers: notice.linkedServersCiphertext ? linkedServersOf(notice.linkedServersCiphertext) : [] } : undefined);
    } catch {
      // Only the owner of this claim settles its failure: the last try is FAILED, an earlier one releases the lease.
      const last = notice.attempts + 1 >= MAX_NOTICE_ATTEMPTS;
      const done = await table.updateMany({
        where: { auditId: notice.auditId, status: 'PENDING', claimToken: token },
        data: last ? { status: 'FAILED', ...terminalData } : { leaseUntil: null, claimToken: null },
      });
      if (last) terminal += done.count;
      continue;
    }
    // Delivered: SENT whichever claim this is, and never overwritten after. A late ack may follow a FAILED settled by a
    // newer claim's failure; the truth is that it was sent.
    const sent = await table.updateMany({
      where: { auditId: notice.auditId, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'SENT', ...terminalData },
    });
    terminal += sent.count;
  }
  return terminal;
}

/** #7100: the name of this job's `job.pass` line and pass span (jobLine.ts). */
export const USER_DELETION_NOTICE_JOB = 'user-deletion-notice';
/** #9637: the name of the End access notices' pass line. */
export const USER_ACCESS_END_NOTICE_JOB = 'user-access-end-notice';

/** Start the recurring pass (every minute, first run after 30s): resumes PENDING intents after a restart or a failed try. */
export function startUserDeletionNoticeLoop(
  db: PrismaClient,
  options: { intervalMs?: number; initialDelayMs?: number } = {},
): NodeJS.Timeout {
  const intervalMs = options.intervalMs ?? 60 * 1000;
  const initialDelayMs = options.initialDelayMs ?? 30 * 1000;
  const run = async () => {
    try {
      await runJobPass(USER_DELETION_NOTICE_JOB, () => processUserDeletionNotices(db));
    } catch (err) {
      console.error('[user-deletion-notice] pass failed:', err);
    }
    // #9637: End access's notices ride the same loop, in a try of their own, so a failed deletion pass does not skip them.
    try {
      await runJobPass(USER_ACCESS_END_NOTICE_JOB, () => processUserAccessEndNotices(db));
    } catch (err) {
      console.error('[user-access-end-notice] pass failed:', err);
    }
  };
  return setTimeout(() => {
    void run();
    setInterval(run, intervalMs);
  }, initialDelayMs);
}

refuseDirectRun(import.meta.url, 'scripts/jobs/sendUserDeletionNotices.ts');
