/**
 * #8700 (QAES = a; hrn:node:hadronmemory.com:specs:cor:acl:060:01, cor:dmo:050:12): who opens a person's App as its
 * metadata record (`core/lib/auth/metadataOnlyRecord.ts`). The one predicate `app(ref)` (by id and URN), the App URN kind
 * of `resolveUrn` and `effectiveAccess` ask (cor:api:140:03).
 *
 * A platform ADMIN or OWNER by the STORED role, acting as themselves (`storedRolesOfDirectAdmin`), on a USER-owned App
 * the role manages (`platformAdminManagesPersonalApp`, act `manage`: #1734's table, which reads nothing in it). An
 * organization's App is not this path: the platform role already reads it whole (`requireAppRead`, via `platform`).
 */
import { storedRolesOfDirectAdmin, type MetadataCaller } from '../../../core/lib/auth/platformAdminMetadata.js';
import { platformAdminManagesPersonalApp } from './appManagement.js';

export async function platformAdminOpensAppMetadata(
  ctx: MetadataCaller, app: { ownerUserId: string | null; deletedAt?: Date | null },
): Promise<boolean> {
  if (app.ownerUserId === null || app.deletedAt) return false;
  const roles = await storedRolesOfDirectAdmin(ctx);
  if (roles.length === 0) return false;
  return platformAdminManagesPersonalApp(
    // The whole caller, the stored roles over the token's: the rule sees the worker credential too (#1880).
    { ...ctx, userId: ctx.userId ?? undefined, roles } as never,
    app,
    'manage',
  );
}
