/**
 * `User.registrySuspended` (amalit-server#8935, cor:acl:070:00): whether the identity is suspended in the network, from `users.registry_suspended_at`.
 * It does not say who suspended it: this server does not know. It answers the person themselves and a platform admin (an impersonation or a
 * worker's credential carries no platform role); everyone else gets `null`, not an error.
 */
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { carriesNoPlatformRole, isPlatformAdmin } from '../../../lib/auth/platformRole.js';

type Ctx = AuthRequest;

export async function userRegistrySuspended(user: { id: string; registrySuspendedAt?: Date | null }, _args: unknown, ctx: Ctx): Promise<boolean | null> {
  const self = !!ctx.userId && ctx.userId === user.id;
  const admin = !carriesNoPlatformRole(ctx) && isPlatformAdmin(ctx);
  if (!self && !admin) return null;
  // The parent row may have been selected without the column: read it then.
  const stamp = user.registrySuspendedAt !== undefined
    ? user.registrySuspendedAt
    : ((await ctx.db.user.findUnique({ where: { id: user.id }, select: { registrySuspendedAt: true } })) as { registrySuspendedAt: Date | null } | null)?.registrySuspendedAt ?? null;
  return stamp !== null;
}
