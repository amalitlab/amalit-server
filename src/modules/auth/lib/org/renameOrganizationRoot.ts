/**
 * The local half of an organization slug rename, as an operation (amalit-server#8927, S3b). `updateOrganization` and the open-claims
 * job run it. Moved from the resolver with no statement changed: the caller holds the organization row's lock (`FOR UPDATE`) and has
 * read the current slug and principal. Mint the NEW root's principal first (fail-safe — a taken name rolls back before we touch the
 * old), then tombstone the OLD name (kept reserved), then re-point the org and cascade.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { isUniqueViolationOn } from '../../auth/userProvision.js';
import { runOwnerRootRenamed } from '../hooks/ownerRoot.js';
import { mintPrincipal, releasePrincipal, restoreReleasedPrincipal, RootNameTakenError } from '../principal/mintPrincipal.js';

const ORG_URN_TARGETS = ['urn', 'organizations_urn_key'] as const;

/** Re-throws a unique violation on the slug as the refusal a registered owner of the name yields; anything else unchanged. */
export function rethrowOrgUrnTaken(err: unknown, urn: string): never {
  if (isUniqueViolationOn(err, ORG_URN_TARGETS)) throw new RootNameTakenError(urn);
  throw err;
}

export async function renameOrganizationRootInTx<I extends Prisma.OrganizationInclude | undefined = undefined>(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    oldUrn: string;
    oldPrincipalId: string | null;
    newUrn: string;
    /** The other columns written with the slug (name, policy, ...). */
    data?: Prisma.OrganizationUncheckedUpdateInput;
    include?: I;
    actor: string | null;
    /** As in `renameUserHandleInTx`: the account's own released principal for `newUrn` comes back instead of a mint. */
    restorePrincipalId?: string;
  },
) {
  const { organizationId, oldUrn, oldPrincipalId, newUrn } = input;
  const principal = input.restorePrincipalId
    ? await restoreReleasedPrincipal(tx, input.restorePrincipalId, newUrn)
    : await mintPrincipal(tx, { kind: 'org', name: newUrn, renamingOrganizationId: organizationId });
  if (oldPrincipalId) await releasePrincipal(tx, oldPrincipalId, { reason: 'rename' });
  const updated = await tx.organization
    .update({
      where: { id: organizationId },
      data: { ...input.data, principalId: principal.id },
      include: input.include as I,
    })
    .catch((err: unknown) => rethrowOrgUrnTaken(err, newUrn));
  // The organization's own alias (#1079) and the cascade over its memories, Agents and Apps are recorded by
  // the hook's handlers, in this transaction; with none registered the hook refuses and the rename rolls back.
  await runOwnerRootRenamed(tx, {
    owner: { kind: 'organization', id: organizationId },
    oldRoot: oldUrn,
    newRoot: newUrn,
    actor: input.actor,
  });
  return { organization: updated, newPrincipalId: principal.id };
}
