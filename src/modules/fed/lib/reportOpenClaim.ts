/**
 * amalit-server#8927 (S3b) — one open claim, reported to the registry, and recovered when the commit window has passed.
 *
 * A claim row stays when the report after a sign-up or a rename did not happen (a crash, a lost answer, the registry down). This reports
 * it: `commit` answers the receipt (inside the 15 minutes a repeat answers the same one). Past the window `commit` answers
 * `RESERVATION_NOT_FOUND`, and the name is claimed again:
 * - a first claim: the same name; if it is taken, the account gets a new generated name by a normal claim, and the person is told;
 * - a rename (Bo, 2026-12-28): the new name again WITH the previous receipt, so the identity id stays; if the new name is taken, the
 *   old name decides (`names/check`): still `active` there, the account goes back to it; `taken` (retired), an admin is told.
 *
 * The write of every path locks the claim row `FOR UPDATE` and stores nothing when it is gone (the account was deleted or merged away
 * meanwhile, cor:aut:020:03). Confirm is the last statement of every transaction it is in. Log lines hold no name and no token.
 *
 * Isolation (blind F6): the transactions run at the default READ COMMITTED, with no serialization or deadlock retry, on purpose. Every
 * write is guarded by explicit row locks taken in one order (the account row, then the claim row: the order of deleteUser and
 * mergeUsers), not by a snapshot, so there is no serialization failure to retry; a lost race ends as `gone` (the row is dropped) or `later` (the job
 * picks the row up again on its next run).
 */
import { randomBytes } from 'node:crypto';
import { RegistryClientError } from '@amalit/registry-client';
import type { Prisma, PrismaClient, RegistryClaim } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { sendRootNotice, type RootNoticeContent } from '../../auth/auth/email.js';
import { LIVE_ORG_MEMBERSHIP } from '../../auth/lib/auth/liveOrgMembership.js';
import { normalizeHandleOrNull } from '../../auth/lib/userHandle.js';
import { RootNameTakenError } from '../../auth/lib/principal/mintPrincipal.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import {
  confirmClaimInTx,
  releaseClaim,
  reserveGeneratedHandle,
  reserveRootClaim,
  type MintedRoot,
  type RootClaim,
} from '../../auth/lib/registry/claimedRoot.js';
import { renameOrganizationRootInTx } from '../../auth/lib/org/renameOrganizationRoot.js';
import { renameUserHandleInTx } from '../../auth/lib/user/renameUserHandle.js';
import { callRegistry } from './registryClient.js';
import { reportClaimRow } from './rootClaims.js';

export type OpenClaimResult = 'reported' | 'reclaimed' | 'renamed' | 'reverted' | 'stuck' | 'later' | 'gone';

/** After this many failed attempts with a code that is not "the registry is unavailable", the claim is given up for the admin. */
export const MAX_CLAIM_ATTEMPTS = 20;

/** The claim row was removed (the account was deleted or merged away): nothing is stored. */
class ClaimGone extends Error {}

async function lockClaim(tx: Prisma.TransactionClient, id: string): Promise<RegistryClaim> {
  await tx.$queryRaw`SELECT id FROM registry_claims WHERE id = ${id} FOR UPDATE`;
  const row = await tx.registryClaim.findUnique({ where: { id } });
  if (!row) throw new ClaimGone();
  return row;
}

async function bump(db: PrismaClient, claim: RegistryClaim, opts: { giveUp: boolean }): Promise<'later' | 'stuck'> {
  const [row] = await db.$queryRaw<{ attempts: number }[]>`
    UPDATE registry_claims SET attempts = attempts + 1 WHERE id = ${claim.id} RETURNING attempts`;
  if (opts.giveUp && row && row.attempts >= MAX_CLAIM_ATTEMPTS) {
    await markStuck(db, claim);
    return 'stuck';
  }
  return 'later';
}

async function markStuck(db: PrismaClient, claim: RegistryClaim): Promise<void> {
  await db.registryClaim.updateMany({ where: { id: claim.id, stuckAt: null }, data: { stuckAt: new Date() } });
  // The claim's id and kind only: the admin looks the claim up (`pnpm admin:registry-claims`); no name, no token.
  log.error({ event: 'fed.claim.stuck', claimId: claim.id, kind: claim.kind });
}

export async function reportOpenClaim(db: PrismaClient, claim: RegistryClaim): Promise<OpenClaimResult> {
  try {
    return await reportClaimRow(db, { name: claim.name, token: claim.reservation });
  } catch (err) {
    if (err instanceof RegistryClientError && err.code === 'RESERVATION_NOT_FOUND') return lateClaim(db, claim);
    if (err instanceof RegistryUnavailable) return bump(db, claim, { giveUp: false });
    log.warn({ event: 'fed.claim.report_failed', claimId: claim.id, error: (err as Error)?.name });
    return bump(db, claim, { giveUp: true });
  }
}

/** The report came after the commit window. */
async function lateClaim(db: PrismaClient, claim: RegistryClaim): Promise<OpenClaimResult> {
  if (!claim.principalId) return bump(db, claim, { giveUp: true });
  const rename = claim.previousPrincipalId;
  let account: Account;
  try {
    account = await accountOf(db, claim);
  } catch (err) {
    return failed(db, claim, err);
  }
  let again: RootClaim;
  try {
    again = await reserveRootClaim(claim.name, rename ? { renameOfPrincipalId: rename, replacesClaimId: claim.id } : {});
  } catch (err) {
    if (err instanceof RootNameTakenError) return rename ? settleTakenRename(db, claim, rename) : replaceRoot(db, claim);
    if (err instanceof RegistryUnavailable) return bump(db, claim, { giveUp: false });
    log.warn({ event: 'fed.claim.report_failed', claimId: claim.id, error: (err as Error)?.name });
    return bump(db, claim, { giveUp: true });
  }
  try {
    const minted: MintedRoot = account.kind === 'user'
      ? { kind: 'user', userId: account.id, principalId: claim.principalId }
      : { kind: 'org', principalId: claim.principalId };
    await db.$transaction(async (tx) => {
      // The lock order of deleteUser and mergeUsers: the account row, then the claim row.
      await lockAccount(tx, account);
      await lockClaim(tx, claim.id);
      // The claim row is replaced: the old one goes, the new reservation's row comes with the confirm (the last statement).
      await tx.registryClaim.delete({ where: { id: claim.id } });
      await confirmClaimInTx(tx, again, minted);
    });
  } catch (err) {
    await releaseClaim(again);
    return failed(db, claim, err);
  }
  await settleReport(db, again);
  return 'reclaimed';
}

/** A first claim whose name is gone: the account gets a new generated name, by a normal claim of it. */
async function replaceRoot(db: PrismaClient, claim: RegistryClaim): Promise<OpenClaimResult> {
  let again: RootClaim | null = null;
  let committed = false;
  try {
    if (claim.kind === 'user') {
      const user = await db.user.findFirst({ where: { principalId: claim.principalId! }, select: { id: true, handle: true, email: true } });
      if (!user) return dropOrphan(db, claim);
      again = await reserveGeneratedHandle(db, { seeds: [claim.name] });
      const fresh = again;
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
        await lockClaim(tx, claim.id);
        const renamed = await renameUserHandleInTx(tx, {
          userId: user.id,
          oldHandle: normalizeHandleOrNull(user.handle),
          oldPrincipalId: claim.principalId,
          newHandle: fresh.name,
        });
        await tx.registryClaim.delete({ where: { id: claim.id } });
        await confirmClaimInTx(tx, fresh, { kind: 'user', userId: user.id, principalId: renamed.newPrincipalId });
        return renamed;
      });
      committed = true;
      await settleReport(db, again);
      log.error({ event: 'fed.claim.root_replaced', claimId: claim.id, kind: claim.kind });
      await tell(user.email ? [user.email] : [], { kind: 'replaced', of: 'handle', oldName: claim.name, newName: again.name });
      return 'renamed';
    }
    const org = await db.organization.findFirst({ where: { principalId: claim.principalId! }, select: { id: true, urn: true, name: true } });
    if (!org) return dropOrphan(db, claim);
    for (let i = 0; i < 5 && !again; i++) {
      try {
        again = await reserveRootClaim(`${claim.name.slice(0, 40)}-${randomBytes(4).toString('hex')}`);
      } catch (err) {
        if (!(err instanceof RootNameTakenError)) throw err;
      }
    }
    if (!again) return bump(db, claim, { giveUp: true });
    const fresh = again;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${org.id} FOR UPDATE`;
      await lockClaim(tx, claim.id);
      const renamed = await renameOrganizationRootInTx(tx, {
        organizationId: org.id,
        oldUrn: org.urn,
        oldPrincipalId: claim.principalId,
        newUrn: fresh.name,
        data: { urn: fresh.name },
        actor: null,
      });
      await tx.registryClaim.delete({ where: { id: claim.id } });
      await confirmClaimInTx(tx, fresh, { kind: 'org', principalId: renamed.newPrincipalId });
    });
    committed = true;
    await settleReport(db, again);
    log.error({ event: 'fed.claim.root_replaced', claimId: claim.id, kind: claim.kind });
    await tell(await ownerEmails(db, org.id), { kind: 'replaced', of: 'organization', oldName: claim.name, newName: again.name, organizationName: org.name });
    return 'renamed';
  } catch (err) {
    // After the commit the reservation is confirmed locally: it is never released, and the claim row to report is the new one.
    if (committed) {
      log.warn({ event: 'fed.claim.after_commit_failed', claimId: claim.id, error: (err as Error)?.name });
      return 'renamed';
    }
    if (again) await releaseClaim(again);
    return failed(db, claim, err);
  }
}

/** A rename past the window whose new name is taken: the old name at the registry decides. */
async function settleTakenRename(db: PrismaClient, claim: RegistryClaim, previousPrincipalId: string): Promise<OpenClaimResult> {
  try {
    const old = await db.principal.findUnique({ where: { id: previousPrincipalId }, select: { name: true } });
    if (!old) return bump(db, claim, { giveUp: true });
    const [check] = await callRegistry((c) => c.checkNames([old.name]));
    const state = check && 'state' in check ? check.state : null;
    // `active`: the rename never landed, the account goes back. `taken` (retired at the registry): it landed and only its answer was
    // lost; the receipt is lost with it, so an admin passes it to the registry's operator (docs/engineering/registry-mode.md).
    if (state === 'taken') {
      await markStuck(db, claim);
      return 'stuck';
    }
    if (state !== 'active') return bump(db, claim, { giveUp: true });
    return await revertRename(db, claim, previousPrincipalId, old.name);
  } catch (err) {
    return failed(db, claim, err);
  }
}

async function revertRename(db: PrismaClient, claim: RegistryClaim, previousPrincipalId: string, oldName: string): Promise<OpenClaimResult> {
  if (claim.kind === 'user') {
    const user = await db.user.findFirst({ where: { principalId: claim.principalId! }, select: { id: true, handle: true, email: true } });
    if (!user) return dropOrphan(db, claim);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      await lockClaim(tx, claim.id);
      await renameUserHandleInTx(tx, {
        userId: user.id,
        oldHandle: normalizeHandleOrNull(user.handle),
        oldPrincipalId: claim.principalId,
        newHandle: oldName,
        restorePrincipalId: previousPrincipalId,
      });
      await tx.registryClaim.delete({ where: { id: claim.id } });
    });
    log.error({ event: 'fed.claim.root_replaced', claimId: claim.id, kind: claim.kind });
    await tell(user.email ? [user.email] : [], { kind: 'reverted', of: 'handle', oldName, newName: claim.name });
    return 'reverted';
  }
  const org = await db.organization.findFirst({ where: { principalId: claim.principalId! }, select: { id: true, urn: true, name: true } });
  if (!org) return dropOrphan(db, claim);
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${org.id} FOR UPDATE`;
    await lockClaim(tx, claim.id);
    await renameOrganizationRootInTx(tx, {
      organizationId: org.id,
      oldUrn: org.urn,
      oldPrincipalId: claim.principalId,
      newUrn: oldName,
      data: { urn: oldName },
      actor: null,
      restorePrincipalId: previousPrincipalId,
    });
    await tx.registryClaim.delete({ where: { id: claim.id } });
  });
  log.error({ event: 'fed.claim.root_replaced', claimId: claim.id, kind: claim.kind });
  await tell(await ownerEmails(db, org.id), { kind: 'reverted', of: 'organization', oldName, newName: claim.name, organizationName: org.name });
  return 'reverted';
}

type Account = { kind: 'user' | 'org'; id: string };

/** The account a claim names, read before the transaction (it is deleted together with its claim rows: gone then). */
async function accountOf(db: PrismaClient, claim: RegistryClaim): Promise<Account> {
  if (claim.kind === 'user') {
    const user = await db.user.findFirst({ where: { principalId: claim.principalId! }, select: { id: true } });
    if (!user) throw new ClaimGone();
    return { kind: 'user', id: user.id };
  }
  const org = await db.organization.findFirst({ where: { principalId: claim.principalId! }, select: { id: true } });
  if (!org) throw new ClaimGone();
  return { kind: 'org', id: org.id };
}

/** The account row first, then the claim row: the order account deletion and merge take, so the two never deadlock. */
async function lockAccount(tx: Prisma.TransactionClient, account: Account): Promise<void> {
  if (account.kind === 'user') await tx.$queryRaw`SELECT id FROM users WHERE id = ${account.id} FOR UPDATE`;
  else await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${account.id} FOR UPDATE`;
}

/** The new claim's own report, after its transaction committed. A failure leaves its row to the next run. */
async function settleReport(db: PrismaClient, claim: RootClaim): Promise<void> {
  if (!claim.reservation) return;
  try {
    await reportClaimRow(db, claim.reservation);
  } catch (err) {
    log.warn({ event: 'fed.claim.report_failed', error: (err as Error)?.name });
  }
}

/**
 * The account a claim names is gone (or the claim row itself is): there is nothing to report or recover. The row is removed if it is
 * still there, so no run picks it again (oldest first, 100 a run: a row that stayed would crowd out the others). Unlike the claim
 * lock this is a plain delete: no account is left to lock before it.
 */
async function dropOrphan(db: PrismaClient, claim: RegistryClaim): Promise<'gone'> {
  await db.registryClaim.deleteMany({ where: { id: claim.id } });
  return 'gone';
}

function failed(db: PrismaClient, claim: RegistryClaim, err: unknown): Promise<OpenClaimResult> {
  if (err instanceof ClaimGone) return dropOrphan(db, claim);
  if (err instanceof RegistryUnavailable) return bump(db, claim, { giveUp: false });
  log.warn({ event: 'fed.claim.report_failed', claimId: claim.id, error: (err as Error)?.name });
  return bump(db, claim, { giveUp: true });
}

export async function ownerEmails(db: PrismaClient, organizationId: string): Promise<string[]> {
  const rows = await db.orgMember.findMany({
    where: { organizationId, role: 'OWNER', ...LIVE_ORG_MEMBERSHIP, user: { email: { not: null } } },
    select: { user: { select: { email: true } } },
  });
  return rows.map((r) => r.user.email).filter((e): e is string => !!e);
}

/** Best effort: a mail that fails is logged, never fails the recovery. With no address nothing is sent. */
export async function tell(to: string[], notice: RootNoticeContent): Promise<void> {
  for (const address of to) {
    try {
      await sendRootNotice(address, notice);
    } catch (err) {
      log.warn({ event: 'fed.claim.notice_failed', error: (err as Error)?.name });
    }
  }
}
