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
import { deletionServerLabel, isEmailSenderConfigured, sendAccessEndNotice, sendAccountDeletionNotice, sendSignInRemovalNotice } from '../auth/email.js';
import { decryptToken } from '../../../shared/lib/tokenCrypto.js';
import { refuseDirectRun } from '../../../shared/jobs/isProcessEntry.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

export const MAX_NOTICE_ATTEMPTS = 3;
/** Longer than any sane provider call; a claim older than this is a crashed or hung pass. */
export const NOTICE_LEASE_MS = 5 * 60 * 1000;

export interface NoticeSender {
  configured: () => boolean;
  /** `act` is the access record's act (amalit-server#9738); the deletion notices have none. `notice` is the row being sent: a kind of notice whose text depends on it (#9907) reads it. */
  send: (to: string, act?: string, notice?: NoticeRow) => Promise<void>;
}

/** The code the job line logs for a list that cannot be read (amalit-server#10119): only this, never the ciphertext nor an error's message. */
export const LINKED_SERVERS_UNREADABLE = 'linked-servers-unreadable';
/**
 * The list the deletion transaction stored, encrypted: JSON `[{id, url}]` (amalit-server#8936). A list that cannot be read (a ciphertext that
 * does not decrypt, or text that is not JSON) is an empty list, so the notice goes without it and is not retried to FAILED for a list it
 * does not need. The failure is logged as the code only: an error's message may quote the decrypted list.
 */
function linkedServersOf(ciphertext: string): LinkedServer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptToken(ciphertext));
  } catch {
    console.error(`[user-deletion-notice] ${LINKED_SERVERS_UNREADABLE}`);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((e): LinkedServer[] =>
    e && typeof e === 'object' && typeof (e as LinkedServer).id === 'string'
      ? [{ id: (e as LinkedServer).id, url: typeof (e as LinkedServer).url === 'string' ? (e as LinkedServer).url : null }] : []);
}

/**
 * amalit-server#8936: on a registry server the deletion notice says the deletion was this server's only and names the servers a link was
 * issued to (the list the deletion transaction stored in the row). Only this sender: End access, suspension and sign-in removal notices
 * have no such text.
 */
const emailSender: NoticeSender = {
  configured: isEmailSenderConfigured,
  send: (to, _act, notice) => sendAccountDeletionNotice(to, authNeeds.use('registryMode')() === 'registry'
    ? { registry: true, server: deletionServerLabel(), linkedServers: notice?.linkedServersCiphertext ? linkedServersOf(notice.linkedServersCiphertext) : [] } : undefined),
};
const accessEndEmailSender: NoticeSender = { configured: isEmailSenderConfigured, send: sendAccessEndNotice };
const signInRemovalEmailSender: NoticeSender = {
  configured: isEmailSenderConfigured,
  send: (to, _act, notice) => {
    if (!notice?.provider || !notice.effectiveAt) throw new Error('a sign-in removal notice needs its provider and day');
    return sendSignInRemovalNotice(to, notice.provider, notice.effectiveAt);
  },
};

/**
 * A notice intent's row: the same columns in `user_deletion_notices`, `user_access_end_notices` (#9637), `user_suspension_notices` (#9738)
 * and `sign_in_removal_notices` (#9907). `key` is the row's key, whatever its column is called (`auditId` in the first three,
 * `requestId` in the last); `provider` and `effectiveAt` are only on the last, whose text names them; `audit` only on the suspension table.
 */
export interface NoticeRow { key: string; recipientCiphertext: string | null; attempts: number; provider?: string; effectiveAt?: Date; audit?: { act: string }; linkedServersCiphertext?: string | null }
/**
 * The two calls a pass makes on a notice table. The two tables have the same columns, but Prisma's delegates are two types,
 * so each table gets an adapter that states its own argument types: no cast, and a column that changed in one table
 * stops compiling here.
 */
interface NoticeTable {
  findMany(args: { where: { status: 'PENDING' }; orderBy: { createdAt: 'asc' }; take: number }): Promise<NoticeRow[]>;
  /** `key` names the row; `where` is the rest of the condition. */
  updateMany(args: { key: string; where: NoticeWhere; data: NoticeData }): Promise<{ count: number }>;
}
type NoticeWhere = Prisma.UserDeletionNoticeWhereInput & Prisma.UserAccessEndNoticeWhereInput & Prisma.UserSuspensionNoticeWhereInput
  & Prisma.SignInRemovalNoticeWhereInput;
type NoticeData = Prisma.UserDeletionNoticeUpdateManyMutationInput & Prisma.UserAccessEndNoticeUpdateManyMutationInput
  & Prisma.UserSuspensionNoticeUpdateManyMutationInput & Prisma.SignInRemovalNoticeUpdateManyMutationInput;

const deletionNoticeTable = (db: PrismaClient): NoticeTable => ({
  findMany: async (args) => (await db.userDeletionNotice.findMany(args)).map((r) => ({ ...r, key: r.auditId })),
  // The list of linked servers goes with the address, at every terminal state (#8936): both are cleared in the same update.
  updateMany: ({ key, where, data }) => db.userDeletionNotice.updateMany({
    where: { ...where, auditId: key }, data: data.recipientCiphertext === null ? { ...data, linkedServersCiphertext: null } : data,
  }),
});
const accessEndNoticeTable = (db: PrismaClient): NoticeTable => ({
  findMany: async (args) => (await db.userAccessEndNotice.findMany(args)).map((r) => ({ ...r, key: r.auditId })),
  updateMany: ({ key, where, data }) => db.userAccessEndNotice.updateMany({ where: { ...where, auditId: key }, data }),
});
const signInRemovalNoticeTable = (db: PrismaClient): NoticeTable => ({
  findMany: async (args) => (await db.signInRemovalNotice.findMany(args)).map((r) => ({ ...r, key: r.requestId })),
  updateMany: ({ key, where, data }) => db.signInRemovalNotice.updateMany({ where: { ...where, requestId: key }, data }),
});
/** #9738: a suspension's or a lift's notice, read with its record's act, which chooses the text. */
const suspensionNoticeTable = (db: PrismaClient): NoticeTable => ({
  findMany: async (args) => (await db.userSuspensionNotice.findMany({ ...args, include: { audit: { select: { act: true } } } })).map((r) => ({ ...r, key: r.auditId })),
  updateMany: ({ key, where, data }) => db.userSuspensionNotice.updateMany({ where: { ...where, auditId: key }, data }),
});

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
  // Both passes run whatever the other does (amalit-server#9979): a throw in End access's pass (a database error on its table) must not skip the
  // suspension notices until the loop retries, nor the reverse. What a pass settled is saved in its table either way; the count is returned
  // only when both passes succeed, and a failure is raised instead, so the caller logs it and the job line records the failed pass (never swallowed).
  const settled = await Promise.allSettled([
    processNoticeIntents(accessEndNoticeTable(db), { ...sender, send: (to) => sender.send(to, 'end-access') }, now),
    processNoticeIntents(suspensionNoticeTable(db), sender, now),
  ]);
  const failures = settled.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    // #10044: the first failure's string code rides on the aggregate, so the job line logs it as that code (a Prisma `P2024`) and not as UNKNOWN.
    const code = (failures[0] as { code?: unknown } | null)?.code;
    throw Object.assign(new AggregateError(failures, 'both notice passes failed'), typeof code === 'string' ? { code } : {});
  }
  return settled.reduce((sum, r) => sum + (r.status === 'fulfilled' ? r.value : 0), 0);
}

/**
 * amalit-server#9907: one pass over the PENDING notices of a requested sign-in removal (`sign_in_removal_notices`, keyed by
 * `requestId`), with the same states, lease and tries. The address is cleared at the notice's own terminal state; a stopped
 * request does not cancel its notice. Returns how many reached a terminal state.
 */
export async function processSignInRemovalNotices(
  db: PrismaClient,
  sender: NoticeSender = signInRemovalEmailSender,
  now: () => Date = () => new Date(),
): Promise<number> {
  return processNoticeIntents(signInRemovalNoticeTable(db), sender, now);
}

async function processNoticeIntents(table: NoticeTable, sender: NoticeSender, now: () => Date): Promise<number> {
  const pending = await table.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  let terminal = 0;
  const terminalData = { recipientCiphertext: null, leaseUntil: null, claimToken: null };
  for (const notice of pending) {
    if (!notice.recipientCiphertext || !sender.configured()) {
      const done = await table.updateMany({
        key: notice.key, where: { status: 'PENDING', OR: [{ leaseUntil: null }, { leaseUntil: { lt: now() } }] },
        data: { status: 'UNAVAILABLE', ...terminalData },
      });
      terminal += done.count;
      continue;
    }
    const at = now();
    // The ceiling: an expired lease on the last try is a crashed final attempt. No further send.
    if (notice.attempts >= MAX_NOTICE_ATTEMPTS) {
      const done = await table.updateMany({
        key: notice.key, where: { status: 'PENDING', attempts: { gte: MAX_NOTICE_ATTEMPTS }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }] },
        data: { status: 'FAILED', ...terminalData },
      });
      terminal += done.count;
      continue;
    }
    const token = randomBytes(12).toString('hex');
    const claimed = await table.updateMany({
      key: notice.key,
      where: {
        status: 'PENDING',
        attempts: notice.attempts,
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }],
      },
      data: { attempts: notice.attempts + 1, leaseUntil: new Date(at.getTime() + NOTICE_LEASE_MS), claimToken: token },
    });
    if (claimed.count === 0) continue;
    try {
      await sender.send(decryptToken(notice.recipientCiphertext), notice.audit?.act, notice);
    } catch {
      // Only the owner of this claim settles its failure: the last try is FAILED, an earlier one releases the lease.
      const last = notice.attempts + 1 >= MAX_NOTICE_ATTEMPTS;
      const done = await table.updateMany({
        key: notice.key, where: { status: 'PENDING', claimToken: token },
        data: last ? { status: 'FAILED', ...terminalData } : { leaseUntil: null, claimToken: null },
      });
      if (last) terminal += done.count;
      continue;
    }
    // Delivered: SENT whichever claim this is, and never overwritten after. A late ack may follow a FAILED settled by a
    // newer claim's failure; the truth is that it was sent.
    const sent = await table.updateMany({
      key: notice.key, where: { status: { in: ['PENDING', 'FAILED'] } },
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
/** #9907: the name of the sign-in removal notices' pass line. */
export const SIGN_IN_REMOVAL_NOTICE_JOB = 'sign-in-removal-notice';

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
    // #9907: the notices of a requested sign-in removal, in a try of their own.
    try {
      await runJobPass(SIGN_IN_REMOVAL_NOTICE_JOB, () => processSignInRemovalNotices(db));
    } catch (err) {
      console.error('[sign-in-removal-notice] pass failed:', err);
    }
  };
  return setTimeout(() => {
    void run();
    setInterval(run, intervalMs);
  }, initialDelayMs);
}

refuseDirectRun(import.meta.url, 'scripts/jobs/sendUserDeletionNotices.ts');
