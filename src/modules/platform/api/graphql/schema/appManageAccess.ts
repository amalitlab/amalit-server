/**
 * #1734 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12): the tenant gate of a door that manages an App, with the
 * platform-admin arm of a USER-owned one. The App twin of `requireAgentAccess`. `requireOwnerOrOrgRole` alone stays right
 * for a door on what the App holds (its AI configuration, its automations, its scopes): those are the owner's. The arm
 * itself is `platformAdminManagesPersonalApp`'s, never re-derived here, and it returns nothing: what the door then
 * answers is projected by the App's own field gates.
 */
import { platformAdminManagesPersonalApp } from '../../../lib/auth/appManagement.js';
import { requireOwnerOrOrgRole, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

export async function requireAppManageAccess(
  ctx: Context,
  app: { organizationId: string | null; ownerUserId: string | null },
  required: 'ADMIN' | 'CONTRIBUTOR',
): Promise<void> {
  if (platformAdminManagesPersonalApp(ctx, app, 'manage')) return;
  return requireOwnerOrOrgRole(ctx, app, required);
}
