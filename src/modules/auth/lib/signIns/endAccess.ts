/**
 * amalit-server#9637 — "End access" (QAQZ = a; rule text proposed as hrn:node:hadronmemory.com:specs:cor:aut:020:05, with
 * Victor's amendment: after End access, nothing made earlier can give the person's access back; only a new sign-in can).
 * `auth`'s part of the act: what lives in `auth`'s tables. The act itself, its anchors and the parts in `platform`'s
 * tables (worker session credentials, host launch permissions, App keys) are `platform/controller/operations/endUserAccess.ts`,
 * which calls these inside its one transaction.
 *
 * What else could act for the person without a new sign-in, and why it needs nothing here:
 * - OAuth refresh tokens: there are none. The token endpoint issues long-lived keys (D-2026-05-17-001), revoked here
 *   as connected clients' keys; unredeemed authorization codes are removed, and a code mint racing the act re-reads the
 *   number under the person's anchor (`oauth.ts`).
 * - Personal access tokens are the API keys, revoked here.
 * - Slack and Telegram connections are an App's bot: no chat account maps to a person, so they act as the App, never
 *   as the person.
 * - A secret-read client reveals only to a worker bound by a live worker session credential; End access ends every
 *   one of the person's, and a new one needs a new sign-in or a launch permission, which also ends.
 * - Passkeys and linked sign-ins stay (the gate's decision): using them is a new sign-in, which the rule allows.
 * Scheduled runs and webhooks are not stopped: they are an App's, not the person's sign-in.
 */
import { isSuspendedHere } from '../registry/credentialSuspension.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { forbiddenError, notFoundError } from '../../../../shared/lib/refusals.js';
import { encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { toNaiveUtc } from '../../../../shared/lib/naiveUtc.js';

/** The `sign_ins.end_reason` End access writes. */
export const ACCESS_ENDED_SIGN_IN_REASON = 'access-ended';

/** What `auth`'s part ended. */
export interface PersonAccessEnded {
  /** The account's access number after this act. */
  accessEpoch: number;
  /** The person's address, read under the lock, for the notice; never stored in the clear. */
  email: string | null;
  apiKeys: number;
  connectedClientKeys: number;
  signIns: number;
  pendingSignIns: number;
  pendingActs: number;
  impersonations: number;
}

type AdminRow = { roles: string[]; deleted_at: Date | null; local_suspended_at: Date | null; registry_suspended_at: Date | null };

// amalit-server#9738: a suspended administrator (here, or by the registry where that blocks) acts for no one, judged
// again under the act's locks with the doors' own predicate.
const isLiveAdminRow = (actor: AdminRow | undefined): boolean =>
  !!actor && !actor.deleted_at && actor.roles.some((r) => r === 'ADMIN' || r === 'OWNER')
  && !isSuspendedHere({ localSuspendedAt: actor.local_suspended_at, registrySuspendedAt: actor.registry_suspended_at });

/**
 * The actor is a live platform administrator, judged on their row as it stands under the transaction (held FOR SHARE, so a
 * demotion orders against the act). FORBIDDEN otherwise.
 */
export async function assertLivePlatformAdmin(tx: Prisma.TransactionClient, actorUserId: string): Promise<void> {
  const [actor] = await tx.$queryRaw<AdminRow[]>`
    SELECT roles::text[] AS roles, deleted_at, local_suspended_at, registry_suspended_at FROM users WHERE id = ${actorUserId} FOR SHARE`;
  if (!isLiveAdminRow(actor)) throw forbiddenError();
}

/**
 * The same judgement by a plain read, with no lock on the actor's row (amalit-server#10152): for an act that locks ANOTHER
 * user's row FOR UPDATE, where holding the actor's row too would let two administrators acting on each other deadlock.
 * The caller judges again after it holds the row it acts on; a demotion that committed before that read is seen by it.
 */
export async function assertLivePlatformAdminUnlocked(tx: Prisma.TransactionClient, actorUserId: string): Promise<void> {
  const [actor] = await tx.$queryRaw<AdminRow[]>`
    SELECT roles::text[] AS roles, deleted_at, local_suspended_at, registry_suspended_at FROM users WHERE id = ${actorUserId}`;
  if (!isLiveAdminRow(actor)) throw forbiddenError();
}

/**
 * Ends what the person has in `auth`'s tables, inside the caller's transaction, which already holds the person's authority
 * anchor exclusively. The account row is locked FOR UPDATE and its access number goes up by one first, so every sign-in token
 * signed before is refused from the next request on (`signInTokenEnded`). Then, each counted:
 * - API keys, also those of connected (OAuth) clients (`issuedVia` `oauth:…`), counted apart: revoked, never deleted;
 * - sign-ins with a row: ended (`access-ended`);
 * - unused sign-in links, codes and client approvals: email sign-in links spent, login handoff codes, OAuth authorization
 *   codes, pending email sign-ins and stored fresh sign-ins removed;
 * - half-finished acts that would give access back without a new sign-in: started add-a-sign-in legs (`provider_link_legs`
 *   not attached), started passkey ceremonies (not consumed), waiting passkey confirmations (`act_confirmation_requests`
 *   open) and unspent merge approvals naming the person on either side: removed;
 * - sessions in which the person acts as someone else (impersonation, the person the admin): ended.
 * A target with no live account is USER_NOT_FOUND.
 */
export async function endPersonAccessInAuth(
  tx: Prisma.TransactionClient, args: { targetUserId: string; actorUserId: string; now: Date },
): Promise<PersonAccessEnded> {
  const { targetUserId, actorUserId, now } = args;
  const [target] = await tx.$queryRaw<Array<{ email: string | null }>>`
    SELECT email FROM users WHERE id = ${targetUserId} AND deleted_at IS NULL FOR UPDATE`;
  if (!target) throw notFoundError('USER_NOT_FOUND', 'User not found');
  const [{ access_epoch: accessEpoch }] = await tx.$queryRaw<Array<{ access_epoch: number }>>`
    UPDATE users SET access_epoch = access_epoch + 1, updated_at = ${toNaiveUtc(now)}::timestamp WHERE id = ${targetUserId} RETURNING access_epoch`;

  // One statement revokes and names what it revoked, so the two counts come from the same rows (a read
  // before the update could count a key another transaction revoked meanwhile, and the difference go negative).
  const revoked = await tx.$queryRaw<Array<{ issued_via: string | null }>>`
    UPDATE user_api_keys SET revoked_at = ${toNaiveUtc(now)}::timestamp WHERE user_id = ${targetUserId} AND revoked_at IS NULL RETURNING issued_via`;
  const connected = revoked.filter((k) => k.issued_via?.startsWith('oauth:')).length;
  const keys = revoked.length;

  const { count: signIns } = await tx.signIn.updateMany({
    where: { userId: targetUserId, endedAt: null }, data: { endedAt: now, endReason: ACCESS_ENDED_SIGN_IN_REASON },
  });

  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const pendingSignIns = sum([
    (await tx.authHandoffCode.deleteMany({ where: { userId: targetUserId, redeemedAt: null } })).count,
    (await tx.authCode.deleteMany({ where: { userId: targetUserId, redeemedAt: null } })).count,
    (await tx.pendingEmailSignIn.deleteMany({ where: { userId: targetUserId, completedAt: null } })).count,
    (await tx.freshSignIn.deleteMany({ where: { userId: targetUserId, consumedAt: null } })).count,
    target.email
      ? (await tx.emailVerificationToken.updateMany({ where: { OR: [{ email: target.email }, { email: target.email.toLowerCase() }], usedAt: null }, data: { usedAt: now } })).count
      : 0,
  ]);
  const pendingActs = sum([
    (await tx.providerLinkLeg.deleteMany({ where: { userId: targetUserId, attachedAt: null } })).count,
    (await tx.passkeyCeremony.deleteMany({ where: { userId: targetUserId, consumedAt: null } })).count,
    (await tx.actConfirmationRequest.deleteMany({ where: { requesterId: targetUserId, state: 'open' } })).count,
    (await tx.userMergeConsent.deleteMany({
      where: { consumedAt: null, OR: [{ sourceUserId: targetUserId }, { targetUserId }] },
    })).count,
  ]);

  const { count: impersonations } = await tx.impersonationSession.updateMany({
    where: { adminUserId: targetUserId, endedAt: null }, data: { endedAt: now, endedBy: actorUserId },
  });
  return {
    accessEpoch, email: target.email?.trim() || null, apiKeys: keys - connected, connectedClientKeys: connected, signIns,
    pendingSignIns, pendingActs, impersonations,
  };
}

/** How many of each kind one End access ended: the nine counts the act's answer, the audit row and the GraphQL type share (the audit row adds `organizationAppKeysListed`, see `AccessEndRecordCounts`). */
export interface AccessEndCounts {
  apiKeys: number; connectedClientKeys: number; workerCredentials: number; hostLaunchPermissions: number; ownedAppKeys: number;
  signIns: number; pendingSignIns: number; pendingActs: number; impersonations: number;
}

/** The counts of one End access, as the audit row holds them: the nine ended, and the keys of an organization's Apps left live and listed. */
export interface AccessEndRecordCounts extends AccessEndCounts { organizationAppKeysListed: number }

/** The acts the record holds (`chk_user_access_end_audit_shape`). */
export type AccessAct = 'end-access' | 'suspend' | 'lift';

/** amalit-server#9738: the counts of a suspension or a lift, which ends nothing. */
export const NO_ACCESS_END_COUNTS: Readonly<AccessEndRecordCounts> = Object.freeze({
  apiKeys: 0, connectedClientKeys: 0, workerCredentials: 0, hostLaunchPermissions: 0, ownedAppKeys: 0,
  signIns: 0, pendingSignIns: 0, pendingActs: 0, impersonations: 0, organizationAppKeysListed: 0,
});

/**
 * The never-changed record of one End access and the notice to the person, in the act's transaction (both commit with the
 * change, or neither). The notice carries the address encrypted and never the reason; with no address it is UNAVAILABLE.
 */
export async function recordAccessEnd(tx: Prisma.TransactionClient, args: {
  recordId: string; actorUserId: string; targetUserId: string; reason: string; accessEpoch: number; email: string | null;
  counts: AccessEndRecordCounts; now: Date;
  /** amalit-server#9738: `suspend` and `lift` (Suspend on this server) share the record and the notice; their counts are 0. */
  act?: AccessAct;
  /** #9738: false for a call that changed nothing (a second suspension, a lift of no suspension): recorded, no notice. */
  notify?: boolean;
}): Promise<void> {
  const { recordId, actorUserId, targetUserId, reason, accessEpoch, email, counts, now, act = 'end-access', notify = true } = args;
  await tx.userAccessEndAudit.create({ data: { id: recordId, act, actorUserId, targetUserId, reason, accessEpoch, ...counts, createdAt: now } });
  if (!notify) return;
  // #9738: a suspension's or a lift's notice has its own table, which an image from before it never reads. Each table is
  // written through its own delegate, so a column that changes in one stops compiling here.
  const data = { auditId: recordId, status: email ? 'PENDING' : 'UNAVAILABLE', recipientCiphertext: email ? encryptToken(email) : null } as const;
  if (act === 'end-access') await tx.userAccessEndNotice.create({ data });
  else await tx.userSuspensionNotice.create({ data });
}
