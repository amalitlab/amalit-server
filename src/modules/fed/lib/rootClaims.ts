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
import { RegistryReceiptRefused, RenameClaimOpen, RenameNotOnHolder, type RootHolder } from '../../auth/lib/registry/renameRefusals.js';
import { callRegistry } from './registryClient.js';
import { deleteReceipt, readReceipt, storeReceipt } from './receiptStore.js';

/**
 * The longest the confirm call may take. Choice (not in the plan): the confirm runs inside the sign-up's transaction, whose limit
 * is Prisma's default 5 seconds and which no site raises; 3 seconds leaves the rest of the transaction its time.
 */
export const CONFIRM_TIMEOUT_MS = 3_000;

/**
 * A server as a person can be told where to go (amalit-server#8926): its address and state from the directory copy this server stored
 * (`registry_state.directory`, S2a), which lists unlisted servers too. A server the copy does not list is `unknown`.
 */
export async function holderInfo(db: Pick<PrismaClient, 'registryState'>, serverId: string): Promise<RootHolder> {
  const directory = (await db.registryState.findUnique({ where: { id: 1 }, select: { directory: true } }))?.directory as { servers?: Array<{ id?: string; url?: string; state?: string }> } | null;
  const entry = directory?.servers?.find((x) => x.id === serverId);
  const state = entry?.state === 'joined' || entry?.state === 'suspended' || entry?.state === 'revoked' ? entry.state : 'unknown';
  return { id: serverId, url: typeof entry?.url === 'string' ? entry.url : null, state };
}

/**
 * A rename is offered only on the server that holds the principal's receipt (D-2026-12-25-008), and only when nothing about the name is
 * open. Read from this server's own tables, BEFORE any registry call: refuses `RenameNotOnHolder` when the stored receipt names another
 * holder, `RenameClaimOpen` when there is no stored receipt yet or a claim of the name is open.
 */
async function assertRenameAllowed(principalId: string, replacesClaimId?: string): Promise<void> {
  const { db } = await import('../../../shared/integrations/db/client.js');
  const receipt = await readReceipt(db, principalId);
  const own = activeRegistryConfig()?.serverId;
  if (receipt && receipt.holderServer !== own) throw new RenameNotOnHolder(await holderInfo(db, receipt.holderServer));
  const open = receipt ? await db.registryClaim.findFirst({ where: { OR: [{ principalId }, { previousPrincipalId: principalId }], ...(replacesClaimId ? { id: { not: replacesClaimId } } : {}) }, select: { id: true } }) : null;
  if (!receipt || open) throw new RenameClaimOpen();
}

export async function reserveRoot(name: string, opts?: { renameOfPrincipalId?: string; replacesClaimId?: string }): Promise<RootReservation> {
  if (opts?.renameOfPrincipalId) await assertRenameAllowed(opts.renameOfPrincipalId, opts.replacesClaimId);
  // amalit-server#8929: the cursor is set from the feed's `last` before this server's first claim (after the own-table rename check, which
  // asks the registry nothing). Loaded here, not at the top: `fill.ts` runs before the database client is wanted (`composition/hooks.ts` is every script's first import).
  const { db: stateDb } = await import('../../../shared/integrations/db/client.js');
  await ensureFeedCursor(stateDb);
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

/**
 * `run`'s answer, or `RegistryUnavailable` when it takes longer than `ms`. At the limit the signal handed to `run` is aborted, so the
 * request is cut off here instead of left to finish; an answer that still arrives is never read as a confirm (amalit-server#9393). A
 * registry that had already committed the confirm keeps it: closing that is the claim job's (#8927).
 */
async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RegistryUnavailable());
    }, ms);
  });
  const call = run(controller.signal);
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
  input: { kind: 'user' | 'org'; principalId: string; renameOfPrincipalId?: string },
): Promise<{ identityId: string | null }> {
  if (!reservation) return { identityId: null };
  // A rename sends the old name's receipt with the confirm (`previousReceipt`); the registry retires the old name in the commit and the
  // new receipt keeps the identity id. Read in this transaction, so it is the receipt as of the rename.
  const previous = input.renameOfPrincipalId ? await readReceipt(tx, input.renameOfPrincipalId) : null;
  if (input.renameOfPrincipalId && !previous) throw new RenameClaimOpen();
  let answer: { id?: string; commitBy: string };
  try {
    answer = await within(CONFIRM_TIMEOUT_MS, (signal) => callRegistry((c) => c.confirm({
      reservation: reservation.token,
      kind: input.kind,
      ...(previous ? { previousReceipt: previous.receipt } : {}),
    }), { signal }));
  } catch (err) {
    if (err instanceof RegistryClientError) {
      if (err.code === 'RESERVATION_NOT_FOUND') throw new ReservationExpired();
      if (previous && err.code === 'NOT_HOLDER') throw new RenameNotOnHolder(await holderInfo(tx, previous.holderServer));
      if (previous && (err.code === 'RECEIPT_STALE' || err.code === 'RECEIPT_INVALID')) throw new RegistryReceiptRefused();
      if (previous && err.code === 'REISSUE_OPEN') throw new RegistryUnavailable();
    }
    throw err;
  }
  await tx.registryClaim.create({
    data: {
      reservation: reservation.token,
      name: reservation.name,
      kind: input.kind,
      identityId: answer.id ?? null,
      principalId: input.principalId,
      previousPrincipalId: input.renameOfPrincipalId ?? null,
      commitBy: new Date(answer.commitBy),
    },
  });
  return { identityId: answer.id ?? null };
}

/**
 * After the claiming transaction committed: reports the commit, then in ONE local transaction stores the receipt and deletes the
 * claim row. A claim row that is gone already (another report got there first) is left alone, and nothing is committed for it.
 *
 * Everything that can refuse is judged BEFORE the registry commit (amalit-server#9393): the holder this server names in the receipt,
 * and the claim row with the principal the receipt is stored for. A commit cannot be taken back, so a refusal after it would leave a
 * name committed at the registry with no receipt here; the claim row stays for the claim job (#8927) either way.
 */
export async function reportRoot(db: PrismaClient, reservation: RootReservation | null): Promise<void> {
  if (!reservation) return;
  await reportClaimRow(db, reservation);
}

/**
 * One report of one open claim: `commit`, then the receipt is stored and the claim row deleted. 'gone' when the row is not there (a report
 * that finished meanwhile, or S2b removed it with the account): nothing is stored. The commit call itself needs the row's principal, so it
 * is read first; the write re-reads the row under `FOR UPDATE`, so an account deleted between the read and the write gets no receipt and
 * no id (amalit-server#8927, cor:aut:020:03). Errors of the registry pass through unchanged (`RESERVATION_NOT_FOUND` is the late path).
 */
export async function reportClaimRow(db: PrismaClient, reservation: RootReservation): Promise<'reported' | 'gone'> {
  const holderServer = activeRegistryConfig()?.serverId;
  if (!holderServer) throw new Error('the registry settings are gone: the receipt cannot name its holder');
  const open = await db.registryClaim.findUnique({ where: { reservation: reservation.token }, select: { principalId: true } });
  if (!open) return 'gone';
  // A claim row made by a sign-up always names its principal; without one the receipt has nowhere to go.
  if (!open.principalId) throw new Error('the open claim names no principal');
  const { receipt } = await callRegistry((c) => c.commit(reservation.token));
  return db.$transaction(async (tx) => {
    // Lock the row, and read it again: another report may have finished, or the account been deleted, while the commit was on the wire.
    await tx.$queryRaw`SELECT id FROM registry_claims WHERE reservation = ${reservation.token} FOR UPDATE`;
    const claim = await tx.registryClaim.findUnique({ where: { reservation: reservation.token } });
    if (!claim || !claim.principalId) return 'gone' as const;
    // A rename: the new receipt goes under the NEW principal and the old principal's receipt row goes, in this one transaction. Until
    // this commits the old receipt and `previousPrincipalId` stay, which is what S3b needs to repair a rename reported late.
    await storeReceipt(tx, { principalId: claim.principalId, receipt, hops: [], holderServer });
    if (claim.previousPrincipalId) await deleteReceipt(tx, claim.previousPrincipalId);
    await tx.registryClaim.delete({ where: { id: claim.id } });
    return 'reported' as const;
  });
}

/** Is a claim of this principal's name still open (a sign-up or rename not yet reported)? For S7: no link while one is. */
export async function hasOpenClaim(db: Pick<PrismaClient, 'registryClaim'>, principalId: string): Promise<boolean> {
  return (await db.registryClaim.count({ where: { OR: [{ principalId }, { previousPrincipalId: principalId }] } })) > 0;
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
  authNeeds.provide('rootHolderServer', 'fed', rootHolderServer);
}

/**
 * `rootHolderServer` (amalit-server#8926): which server holds this principal's receipt when it is not this one: its id, address and
 * state, from the stored receipt and the stored directory copy. `null` on an island, when this server is the holder, and when the
 * principal has no receipt. Reads local tables only; no registry call.
 */
export async function rootHolderServer(db: PrismaClient, principalId: string): Promise<RootHolder | null> {
  const own = activeRegistryConfig()?.serverId;
  if (!own) return null;
  const receipt = await readReceipt(db, principalId);
  if (!receipt || receipt.holderServer === own) return null;
  return holderInfo(db, receipt.holderServer);
}
