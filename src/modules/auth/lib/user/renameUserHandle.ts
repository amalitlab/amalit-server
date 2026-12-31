/**
 * The local half of a handle rename, as an operation (amalit-server#8927, S3b). `updateMyProfile` (the person's own rename) and the
 * open-claims job (a rename past the commit window, a name replaced) both run it; neither mints, releases or cascades by itself.
 * Moved from the resolver with no statement changed: the caller holds the user row's lock (`FOR UPDATE`) and has read the current
 * handle and principal. Mint the NEW root's principal first (fail-safe), tombstone the OLD name, re-point the user, then cascade.
 */
import type { Prisma, User } from '../../../../generated/prisma/index.js';
import { isUniqueViolationOn, HANDLE_TARGETS } from '../../auth/userProvision.js';
import { runOwnerRootRenamed } from '../hooks/ownerRoot.js';
import { mintPrincipal, releasePrincipal, restoreReleasedPrincipal, RootNameTakenError } from '../principal/mintPrincipal.js';

export interface RenamedUserHandle {
  user: User;
  newPrincipalId: string;
}

export async function renameUserHandleInTx(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    /** The stored handle, normalized (null when the account has none). */
    oldHandle: string | null;
    oldPrincipalId: string | null;
    newHandle: string;
    /** The other columns written with the handle (the profile's name). */
    data?: { name?: string };
    /**
     * The one place a released principal comes back (amalit-server#8927): a rename the registry never took goes back to the account's own
     * earlier name, and that name's `released` principal becomes `active` again for this same account (never for anyone else), instead
     * of minting. It must be `released` and carry `newHandle`; the release reason is cleared in the same statement (the CHECK).
     */
    restorePrincipalId?: string;
  },
): Promise<RenamedUserHandle> {
  const { userId, oldHandle, oldPrincipalId, newHandle } = input;
  // #692: on a handle change, mint the NEW root's principal first
  // (fail-safe), tombstone the OLD name, and re-point the user.
  const principal = input.restorePrincipalId
    ? await restoreReleasedPrincipal(tx, input.restorePrincipalId, newHandle)
    : await mintPrincipal(tx, { kind: 'user', name: newHandle });
  if (oldPrincipalId) await releasePrincipal(tx, oldPrincipalId, { reason: 'rename' });
  // #2868: the pool mint above only sees REGISTERED owners. A User whose
  // `principal_id` is NULL still holds its handle through the
  // `users_handle_lower_uniq` functional index, so that collision
  // surfaces here as P2002 — translate it to the same RootNameTakenError
  // (and so the same refusal text) a registered owner yields. The
  // transaction rolls back whole: the mint and the release above leave
  // no trace, and the unregistered owner's handle is not touched.
  let user: User;
  try {
    user = await tx.user.update({
      where: { id: userId },
      data: { ...(input.data?.name !== undefined ? { name: input.data.name } : {}), handle: newHandle, principalId: principal.id },
    });
  } catch (err) {
    if (isUniqueViolationOn(err, HANDLE_TARGETS)) throw new RootNameTakenError(newHandle);
    throw err;
  }
  // The rewrite is FK-scoped + idempotent.
  await runOwnerRootRenamed(tx, { owner: { kind: 'user', id: userId }, oldRoot: oldHandle, newRoot: newHandle });
  return { user, newPrincipalId: principal.id };
}
