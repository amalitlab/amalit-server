/**
 * `User.registrySuspended` (amalit-server#8935, cor:acl:070:00): whether the identity is suspended in the network, from `users.registry_suspended_at`.
 * It does not say who suspended it: this server does not know. It answers the person themselves and a platform admin (an impersonation or a
 * worker's credential carries no platform role); everyone else gets `null`, not an error.
 */
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { areOrganizationMembershipsWithheld } from '../../../lib/auth/userOrganizationMembershipsGate.js';

type Ctx = AuthRequest;

/**
 * The same caller rule as `User.organizationMemberships` (one decision, `areOrganizationMembershipsWithheld`): the person on their own
 * credential (a session or their own user API key) and a platform admin read it; an impersonation, a worker or run, an App key and everyone
 * else get `null`.
 */
export async function userRegistrySuspended(user: { id: string; registrySuspendedAt?: Date | null }, _args: unknown, ctx: Ctx): Promise<boolean | null> {
  if (await areOrganizationMembershipsWithheld(ctx, user.id)) return null;
  // The parent row may have been selected without the column: read it then.
  const stamp = user.registrySuspendedAt !== undefined
    ? user.registrySuspendedAt
    : ((await ctx.db.user.findUnique({ where: { id: user.id }, select: { registrySuspendedAt: true } })) as { registrySuspendedAt: Date | null } | null)?.registrySuspendedAt ?? null;
  return stamp !== null;
}
