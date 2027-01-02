/**
 * amalit-server#9898: who may rename an organization, and whether a new name is free for it. `updateOrganization` and the
 * rename's read-only preview (`organizationRenamePreview`, in `platform`) call these same functions, so the preview admits
 * exactly whom the rename admits and answers a name the way the rename's mint would refuse it.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthRequestBase } from '../auth/authRequest.js';
import { requireOrgRole } from '../auth/requireOrgRole.js';
import { resolveOrgRef } from '../entityRef/orgRef.js';
import { checkRootAvailable } from '../principal/mintPrincipal.js';
import { validateOrgRoot } from './orgRoot.js';

/**
 * The ONE gate of `updateOrganization` (and so of an organization rename): the reference resolves, and the caller holds ADMIN
 * in it. Returns the organization's id. Anyone else gets the refusal `resolveOrgRef` or `requireOrgRole` gives, unchanged.
 */
export async function requireOrganizationUpdateRight(
  ctx: AuthRequestBase & { db: Pick<PrismaClient, 'organization' | 'urnAlias'> },
  ref: string,
): Promise<string> {
  const { id } = await resolveOrgRef(ctx.db, ref);
  await requireOrgRole(ctx, id, 'ADMIN');
  return id;
}

/**
 * Why `newUrn` cannot become this organization's name, or null when nothing in the name stops it:
 * - `'invalid'`: not a legal organization root (`validateOrgRoot`, which `updateOrganization` runs first);
 * - `'taken'`: a reserved word, a `tmp-` root, a name in the principal pool, held or released, by anyone (the availability
 *   check's own word), or another organization's `urn`: an organization that never got a principal still holds its root
 *   there, and the rename's `organizations.urn` unique refuses it with the same CONFLICT (#2822). Which of these, and whose,
 *   is never said.
 * The organization's current name is no rename, so it is not judged.
 */
export async function organizationRootProblem(
  db: Pick<PrismaClient, 'principal' | 'organization'>,
  currentUrn: string,
  newUrn: string,
  /** The organization being previewed (#10026): handed to the probe, which lets the platform organization's own rename to `amalit.ai` read free, as the mint does. */
  organizationId?: string,
): Promise<'invalid' | 'taken' | null> {
  try {
    validateOrgRoot(newUrn);
  } catch {
    return 'invalid';
  }
  if (newUrn === currentUrn) return null;
  const availability = await checkRootAvailable(db, newUrn, { renamingOrganizationId: organizationId });
  if (availability !== 'free') return availability;
  // A valid root is lowercase (validateOrgRoot), as every stored organization urn is, so the exact unique lookup finds it.
  const holder = await db.organization.findUnique({ where: { urn: newUrn }, select: { id: true } });
  return holder === null ? null : 'taken';
}
