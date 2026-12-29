/**
 * amalit-server#8924 (S3a) — `fed`'s fillers of the slots through which `auth` claims a root name at the registry:
 * reserve, confirm (as the last statement of the claiming transaction, which writes the open-claim row), report (which stores the
 * receipt and deletes the claim row), release. The wrapper that orders them is `auth/lib/registry/claimedRoot.ts`.
 *
 * The reservation token is a bearer secret: it is stored in `registry_claims` and nowhere else, never logged, never returned.
 */
import { RegistryClientError } from '@amalit/registry-client';
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { authNeeds, type RootReservation } from '../../auth/needs.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { ReservationExpired } from '../../auth/lib/registry/reservationExpired.js';
import { ensureFeedCursor } from './feedCursor.js';
import { callRegistry } from './registryClient.js';
import { storeReceipt } from './receiptStore.js';

/**
 * The longest the confirm call may take. Choice (not in the plan): the confirm runs inside the sign-up's transaction, whose limit
 * is Prisma's default 5 seconds and which no site raises; 3 seconds leaves the rest of the transaction its time.
 */
export const CONFIRM_TIMEOUT_MS = 3_000;

export async function reserveRoot(name: string): Promise<RootReservation> {
  // amalit-server#8929: the cursor is set from the feed's `last` before this server's first claim.
  // Loaded here, not at the top: `fill.ts` runs before the database client is wanted (`composition/hooks.ts` is every script's first import).
  const { db } = await import('../../../shared/integrations/db/client.js');
  await ensureFeedCursor(db);
  try {
    const { reservation } = await callRegistry((c) => c.reserve(name));
    return { name, token: reservation };
  } catch (err) {
    if (err instanceof RegistryClientError && (err.code === 'NAME_TAKEN' || err.code === 'NAME_INVALID')) {
      // Loaded here, not at the top: `fill.ts` runs at server start, and the principal module is not needed until a name is refused.
      const { RootNameInvalidError, RootNameTakenError } = await import('../../auth/lib/principal/mintPrincipal.js');
      throw err.code === 'NAME_TAKEN' ? new RootNameTakenError(name) : new RootNameInvalidError(name);
    }
    throw err;
  }
}

/** The registry's answer, or `RegistryUnavailable` when it takes longer than `ms` (the call itself is then left to finish or fail on its own). */
async function within<T>(ms: number, call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RegistryUnavailable()), ms); });
  call.catch(() => {});
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function confirmRootInTx(
  tx: Prisma.TransactionClient,
  reservation: RootReservation | null,
  input: { kind: 'user' | 'org'; principalId: string },
): Promise<{ identityId: string | null }> {
  if (!reservation) return { identityId: null };
  let answer: { id?: string; commitBy: string };
  try {
    answer = await within(CONFIRM_TIMEOUT_MS, callRegistry((c) => c.confirm({ reservation: reservation.token, kind: input.kind })));
  } catch (err) {
    if (err instanceof RegistryClientError && err.code === 'RESERVATION_NOT_FOUND') throw new ReservationExpired();
    throw err;
  }
  await tx.registryClaim.create({
    data: {
      reservation: reservation.token,
      name: reservation.name,
      kind: input.kind,
      identityId: answer.id ?? null,
      principalId: input.principalId,
      commitBy: new Date(answer.commitBy),
    },
  });
  return { identityId: answer.id ?? null };
}

/**
 * After the claiming transaction committed: reports the commit, then in ONE local transaction stores the receipt and deletes the
 * claim row. A claim row that is gone already (another report got there first) is left alone.
 */
export async function reportRoot(db: PrismaClient, reservation: RootReservation | null): Promise<void> {
  if (!reservation) return;
  // Before the commit, so a server that cannot name its holder does not commit what it could not store.
  const holderServer = activeRegistryConfig()?.serverId;
  if (!holderServer) throw new Error('the registry settings are gone: the receipt cannot name its holder'); // the claim row stays for S3b
  const { receipt } = await callRegistry((c) => c.commit(reservation.token));
  await db.$transaction(async (tx) => {
    const claim = await tx.registryClaim.findUnique({ where: { reservation: reservation.token } });
    if (!claim) return;
    // A claim row made by a sign-up always names its principal; without one the receipt has nowhere to go, so the row stays for S3b.
    if (!claim.principalId) throw new Error('the open claim names no principal');
    await storeReceipt(tx, { principalId: claim.principalId, receipt, hops: [], holderServer });
    await tx.registryClaim.delete({ where: { id: claim.id } });
  });
}

/** Gives the reservation back. Errors are swallowed and logged at debug level without the token. */
export async function releaseRoot(reservation: RootReservation | null): Promise<void> {
  if (!reservation) return;
  try {
    await callRegistry((c) => c.release(reservation.token));
  } catch {
    log.debug({ event: 'fed.registry.release_failed' });
  }
}

/** Fills the four slots. Called from `fillFedSlots`. */
export function provideRootClaimSlots(): void {
  authNeeds.provide('reserveRoot', 'fed', reserveRoot);
  authNeeds.provide('confirmRootInTx', 'fed', confirmRootInTx);
  authNeeds.provide('reportRoot', 'fed', reportRoot);
  authNeeds.provide('releaseRoot', 'fed', releaseRoot);
}
