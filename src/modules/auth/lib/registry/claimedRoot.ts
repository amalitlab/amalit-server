/**
 * amalit-server#8924 (S3a of the registry epic, amalitlab/amalit-registry#1): the one operation that wraps the creation of a
 * user in the plan's steps (B4): reserve the name, run the local transaction that CONFIRMS AS ITS LAST STEP and writes a claim row,
 * then report the commit. A server that has not joined a registry (an island) passes straight through: `reservation` is `null`,
 * no slot is asked, and `withClaimedRoot` is `db.$transaction(body)`.
 *
 * `auth` asks `fed` through the slots of `needs.ts` ("Asking the registry"). Nothing here logs or returns the reservation token.
 *
 * Only a NEW account claims (`cor:aut:030:04`): a site calls these only on the branch that creates a user, after whatever
 * policy decides whether the person may sign up. Signing in to an account that exists reserves nothing and calls nobody.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { log } from '../../../../shared/lib/log/index.js';
import { authNeeds, type RootReservation } from '../../needs.js';
import { handleCandidates } from '../userHandle.js';
import { RootNameInvalidError, RootNameTakenError } from '../principal/mintPrincipal.js';
import { setUserIdentityId } from './identityColumns.js';
import { RenameClaimOpen, RenameIdentityMismatch } from './renameRefusals.js';
import { ReservationExpired } from './reservationExpired.js';

/** A name and, in registry mode, the reservation that holds it. `reservation` null = this server is an island. */
export interface RootClaim {
  readonly name: string;
  readonly reservation: RootReservation | null;
  /** A rename (amalit-server#8926): the principal whose name this claim replaces. Its receipt goes with the confirm as `previousReceipt`. */
  readonly renameOfPrincipalId?: string;
  /** The open claim row this one replaces (a claim made again past the commit window, S3b). */
  readonly replacesClaimId?: string;
}

/** What the transaction of a claim minted for `claim.name`: the principal the registry's claim names. */
export type MintedRoot =
  | { kind: 'user'; userId: string; principalId: string }
  | { kind: 'org'; principalId: string };

/** True when this server has joined a registry (the settings are set); an island answers false and calls nobody. */
export const inRegistryMode = (): boolean => authNeeds.use('registryMode')() === 'registry';
const isRegistryMode = inRegistryMode;

/**
 * Reserves `name` at the registry. Throws `RootNameTakenError` or `RootNameInvalidError` (a name the person typed: the caller
 * tells them) or `RegistryUnavailable`. On an island: no call, a claim with no reservation.
 */
export async function reserveRootClaim(name: string, opts: { renameOfPrincipalId?: string; replacesClaimId?: string } = {}): Promise<RootClaim> {
  if (!isRegistryMode()) return { name, reservation: null };
  const reservation = await authNeeds.use('reserveRoot')(name, opts.renameOfPrincipalId ? { renameOfPrincipalId: opts.renameOfPrincipalId, ...(opts.replacesClaimId ? { replacesClaimId: opts.replacesClaimId } : {}) } : undefined);
  return { name, reservation, ...(opts.renameOfPrincipalId ? { renameOfPrincipalId: opts.renameOfPrincipalId } : {}), ...(opts.replacesClaimId ? { replacesClaimId: opts.replacesClaimId } : {}) };
}

/**
 * Reserves the NEW name of a rename of `currentPrincipalId`'s name (amalit-server#8926). In registry mode a name with no principal
 * (an account not yet claimed, for example before S6's backfill ran) is refused `RenameClaimOpen`: the old name is never claimed
 * on the fly. Before any registry call `fed` also refuses `RenameNotOnHolder` and a name whose claim is open. On an island: no call.
 */
export async function reserveRenameClaim(name: string, currentPrincipalId: string | null): Promise<RootClaim> {
  if (!isRegistryMode()) return { name, reservation: null };
  if (!currentPrincipalId) throw new RenameClaimOpen();
  return reserveRootClaim(name, { renameOfPrincipalId: currentPrincipalId });
}

/**
 * A generated handle: walks the candidates of `generateUniqueHandle` until one is free here AND reserved at the registry. A
 * candidate the registry calls taken or invalid is replaced by the next one, with no error to the person: they chose nothing
 * (a candidate built from a provider name can be a word the registry reserves, or start with `tmp-`: `cor:urn:010:01`).
 * `RegistryUnavailable` is not swallowed: with the registry down a sign-up fails.
 */
export async function reserveGeneratedHandle(
  db: Pick<PrismaClient, 'principal'>,
  opts: { seeds?: Array<string | null | undefined>; fallback?: string } = {},
): Promise<RootClaim> {
  for await (const candidate of handleCandidates(db, opts)) {
    try {
      return await reserveRootClaim(candidate);
    } catch (err) {
      if (err instanceof RootNameTakenError || err instanceof RootNameInvalidError) continue;
      throw err;
    }
  }
  throw new Error('reserveGeneratedHandle: could not find a free handle');
}

/** Gives a reservation back. Best effort: never throws. */
export async function releaseClaim(claim: RootClaim): Promise<void> {
  if (!claim.reservation) return;
  try {
    await authNeeds.use('releaseRoot')(claim.reservation);
  } catch (err) {
    log.debug({ event: 'auth.registry.release_failed', error: (err as Error)?.name });
  }
}

/**
 * The second half for a site that owns its transaction (see {@link confirmClaimInTx}): after it committed, reports the commit.
 * It NEVER fails the sign-up: a failure is logged and left to the job that reports open claims (S3b). The account exists and
 * works locally.
 */
export async function reportClaim(db: PrismaClient, claim: RootClaim): Promise<void> {
  if (!claim.reservation) return;
  try {
    await authNeeds.use('reportRoot')(db, claim.reservation);
  } catch (err) {
    log.warn({ event: 'auth.registry.report_failed', error: (err as Error)?.name });
  }
}

/**
 * The first half for a site that owns its transaction: call it as the transaction's LAST statement that can fail. Confirms the
 * reservation at the registry, records the open claim, and sets `users.identity_id` of a user's claim.
 */
export async function confirmClaimInTx(tx: Prisma.TransactionClient, claim: RootClaim, minted: MintedRoot): Promise<void> {
  if (!claim.reservation) return;
  const { identityId } = await authNeeds.use('confirmRootInTx')(tx, claim.reservation, {
    kind: minted.kind,
    principalId: minted.principalId,
    ...(claim.renameOfPrincipalId ? { renameOfPrincipalId: claim.renameOfPrincipalId } : {}),
  });
  if (minted.kind !== 'user') return;
  if (!claim.renameOfPrincipalId) {
    if (identityId) await setUserIdentityId(tx, minted.userId, identityId);
    return;
  }
  // A rename keeps the identity id (the registry's new receipt names the same id): an answer that differs from the one stored fails the
  // transaction, so the local rename and the registry's confirm succeed or fail together and an account never changes identity.
  const stored = (await tx.user.findUnique({ where: { id: minted.userId }, select: { identityId: true } }))?.identityId ?? null;
  if (!identityId || identityId !== stored) throw new RenameIdentityMismatch();
}

/**
 * Runs `body` in a transaction. `body` returns its value and, when it minted a principal for `claim.name`, that principal.
 * If it did, the wrapper confirms as the transaction's last statement and sets `users.identity_id`; after the commit it
 * reports. If it did not (an existing user took the update branch), or the transaction failed, the reservation is released.
 *
 * A sign-up that took longer than a reservation lasts gets `ReservationExpired` from the confirm, with nothing local written. The
 * wrapper then reserves again once: the same name when it is still free; when the registry has given it away meanwhile, and the
 * site passed `regenerate` (a generated handle), the next candidate. A name the person typed has no `regenerate`: the error reaches them.
 */
export async function withClaimedRoot<T>(
  db: PrismaClient,
  initial: RootClaim,
  body: (tx: Prisma.TransactionClient, claim: RootClaim) => Promise<{ value: T; minted: MintedRoot | null }>,
  opts: { regenerate?: () => Promise<RootClaim> } = {},
): Promise<T> {
  let claim = initial;
  for (let attempt = 0; ; attempt++) {
    if (!claim.reservation) return (await db.$transaction((tx) => body(tx, claim))).value;
    let done: { value: T; minted: MintedRoot | null };
    try {
      done = await db.$transaction(async (tx) => {
        const out = await body(tx, claim);
        if (out.minted) await confirmClaimInTx(tx, claim, out.minted);
        return out;
      });
    } catch (err) {
      await releaseClaim(claim);
      if (err instanceof ReservationExpired && attempt === 0) {
        try {
          claim = await reserveRootClaim(claim.name, claim.renameOfPrincipalId ? { renameOfPrincipalId: claim.renameOfPrincipalId } : {});
        } catch (again) {
          if (!opts.regenerate || !(again instanceof RootNameTakenError || again instanceof RootNameInvalidError)) throw again;
          claim = await opts.regenerate();
        }
        continue;
      }
      throw err;
    }
    if (done.minted) await reportClaim(db, claim);
    else await releaseClaim(claim);
    return done.value;
  }
}
