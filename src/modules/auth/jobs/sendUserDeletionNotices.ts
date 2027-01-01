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
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { isEmailSenderConfigured, sendAccessEndNotice, sendAccountDeletionNotice, sendSignInRemovalNotice } from '../auth/email.js';
import { decryptToken } from '../../../shared/lib/tokenCrypto.js';
import { refuseDirectRun } from '../../../shared/jobs/isProcessEntry.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';

export const MAX_NOTICE_ATTEMPTS = 3;
/** Longer than any sane provider call; a claim older than this is a crashed or hung pass. */
export const NOTICE_LEASE_MS = 5 * 60 * 1000;

export interface NoticeSender {
  configured: () => boolean;
  /** `notice` is the row being sent: a kind of notice whose text depends on it (#9907) reads it. */
  send: (to: string, notice?: NoticeRow) => Promise<void>;
}

const emailSender: NoticeSender = { configured: isEmailSenderConfigured, send: sendAccountDeletionNotice };
const accessEndEmailSender: NoticeSender = { configured: isEmailSenderConfigured, send: sendAccessEndNotice };
const signInRemovalEmailSender: NoticeSender = {
  configured: isEmailSenderConfigured,
  send: (to, notice) => {
    if (!notice?.provider || !notice.effectiveAt) throw new Error('a sign-in removal notice needs its provider and day');
    return sendSignInRemovalNotice(to, notice.provider, notice.effectiveAt);
  },
};

/** A notice intent's row: the same columns in `user_deletion_notices` and `user_access_end_notices` (#9637). */
export interface NoticeRow {
  /** The row's key: `auditId` in the audit notices, `requestId` in `sign_in_removal_notices` (#9907, `keyField`). */
  auditId?: string; requestId?: string; recipientCiphertext: string | null; attempts: number;
  /** Only `sign_in_removal_notices`: what the text names. */
  provider?: string; effectiveAt?: Date;
}
/** The two calls a pass makes on a notice table. Both Prisma delegates have exactly these. */
interface NoticeTable {
  findMany(args: { where: { status: 'PENDING' }; orderBy: { createdAt: 'asc' }; take: number }): Promise<NoticeRow[]>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

/** One pass over the PENDING intents. Returns how many reached a terminal state. */
export async function processUserDeletionNotices(
  db: PrismaClient,
  sender: NoticeSender = emailSender,
  now: () => Date = () => new Date(),
): Promise<number> {
  return processNoticeIntents(db.userDeletionNotice as unknown as NoticeTable, sender, now);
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
  return processNoticeIntents(db.userAccessEndNotice as unknown as NoticeTable, sender, now);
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
  return processNoticeIntents(db.signInRemovalNotice as unknown as NoticeTable, sender, now, 'requestId');
}

async function processNoticeIntents(table: NoticeTable, sender: NoticeSender, now: () => Date, keyField: 'auditId' | 'requestId' = 'auditId'): Promise<number> {
  const pending = await table.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  let terminal = 0;
  const terminalData = { recipientCiphertext: null, leaseUntil: null, claimToken: null };
  for (const notice of pending) {
    const key = { [keyField]: notice[keyField] };
    if (!notice.recipientCiphertext || !sender.configured()) {
      const done = await table.updateMany({
        where: { ...key, status: 'PENDING', OR: [{ leaseUntil: null }, { leaseUntil: { lt: now() } }] },
        data: { status: 'UNAVAILABLE', ...terminalData },
      });
      terminal += done.count;
      continue;
    }
    const at = now();
    // The ceiling: an expired lease on the last try is a crashed final attempt. No further send.
    if (notice.attempts >= MAX_NOTICE_ATTEMPTS) {
      const done = await table.updateMany({
        where: { ...key, status: 'PENDING', attempts: { gte: MAX_NOTICE_ATTEMPTS }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }] },
        data: { status: 'FAILED', ...terminalData },
      });
      terminal += done.count;
      continue;
    }
    const token = randomBytes(12).toString('hex');
    const claimed = await table.updateMany({
      where: {
        ...key,
        status: 'PENDING',
        attempts: notice.attempts,
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: at } }],
      },
      data: { attempts: notice.attempts + 1, leaseUntil: new Date(at.getTime() + NOTICE_LEASE_MS), claimToken: token },
    });
    if (claimed.count === 0) continue;
    try {
      await sender.send(decryptToken(notice.recipientCiphertext), notice);
    } catch {
      // Only the owner of this claim settles its failure: the last try is FAILED, an earlier one releases the lease.
      const last = notice.attempts + 1 >= MAX_NOTICE_ATTEMPTS;
      const done = await table.updateMany({
        where: { ...key, status: 'PENDING', claimToken: token },
        data: last ? { status: 'FAILED', ...terminalData } : { leaseUntil: null, claimToken: null },
      });
      if (last) terminal += done.count;
      continue;
    }
    // Delivered: SENT whichever claim this is, and never overwritten after. A late ack may follow a FAILED settled by a
    // newer claim's failure; the truth is that it was sent.
    const sent = await table.updateMany({
      where: { ...key, status: { in: ['PENDING', 'FAILED'] } },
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
