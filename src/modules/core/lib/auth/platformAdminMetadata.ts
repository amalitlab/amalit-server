/**
 * #8700 (QAES = a; hrn:node:hadronmemory.com:specs:cor:acl:060:01, cor:acl:010:01 R2): who opens a person's memory as its
 * metadata record (`metadataOnlyRecord.ts`). The one predicate `memory(ref)` (by id and URN), `resolveUrn` and
 * `effectiveAccess` ask, so the surfaces cannot drift (cor:api:140:03).
 *
 * A platform ADMIN or OWNER, by the STORED role (never the token's: a demoted admin with a live token opens nothing,
 * hrn:node:hadronmemory.com:hadron-server:findings:token-role-precheck-answers-before-live-role-gate), acting as
 * themselves: not under impersonation, as a run, through an App or App key, or through a worker session's credential.
 * The memory is a person's knowledge or group memory that the role may act on (the delete gate's own predicate,
 * `platformAdminActsOnUserOwnedMemory`): never a personal or private memory (its strict owner's, cor:acl:010:02), an App
 * or system memory, or a chat holding.
 */
import { thresholdRoles } from '../../../auth/lib/auth/billingRole.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { platformAdminActsOnUserOwnedMemory } from './platformAdminMemoryActs.js';

/** The memory classes a role-only admin opens as metadata (#8701's audit scope, the gate's "knowledge/group"). */
export const METADATA_MEMORY_CLASSES: ReadonlySet<string> = new Set(['knowledge', 'group']);

export interface MetadataCaller {
  db: { user: { findUnique(args: { where: { id: string }; select: { roles: true } }): Promise<{ roles: readonly string[] } | null> } };
  userId?: string | null;
  roles?: readonly string[];
  impersonation?: unknown;
  clientId?: string | null;
  appId?: string | null;
  appKeyId?: string | null;
  workerCredential?: unknown;
}

/**
 * The caller's stored platform roles, if they act as themselves; else none. Refused before any read: impersonation, a run
 * (#8799 BLIND P2-5), an App or App key, a worker credential. The token's roles are not asked at all: a token older than a
 * promotion or a demotion answers as the stored role does
 * (hrn:node:hadronmemory.com:hadron-server:findings:token-role-precheck-answers-before-live-role-gate; #8701 read the
 * stored role alone too).
 */
export async function storedRolesOfDirectAdmin(ctx: MetadataCaller): Promise<string[]> {
  if (!ctx.userId || ctx.impersonation || isRunPrincipal(ctx) || ctx.appId || ctx.appKeyId || ctx.workerCredential) return [];
  const user = await ctx.db.user.findUnique({ where: { id: ctx.userId }, select: { roles: true } });
  return thresholdRoles(user?.roles) ?? [];
}

/** Does this caller open `memory` as its metadata record (and only so, when the record gate refused them)? */
export async function platformAdminOpensMemoryMetadata(
  ctx: MetadataCaller,
  memory: { class: string; ownerUserId: string | null; userId: string | null; userMemoryOfAgentId: string | null },
): Promise<boolean> {
  if (!METADATA_MEMORY_CLASSES.has(memory.class)) return false;
  const roles = await storedRolesOfDirectAdmin(ctx);
  if (roles.length === 0) return false;
  // The whole caller, the stored roles over the token's: the rule sees the worker credential too (#1880).
  return platformAdminActsOnUserOwnedMemory({ ...ctx, roles }, memory);
}
