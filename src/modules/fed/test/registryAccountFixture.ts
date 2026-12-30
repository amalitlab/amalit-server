/** amalit-server#8923: an account with the registry state a joined server keeps for it. */
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';

/** The id this test server has at the registry (see `joinRegistry`). */
export const HERE = 'eu';

export const identityOf = (n: number): string => n.toString(16).padStart(32, '0');

export interface AccountState {
  /** `null`: no identity id. */
  identity?: number | null;
  /** The receipt's holder server; `null`: no receipt. */
  holder?: string | null;
}

export async function account(handle: string, { identity = null, holder = null }: AccountState = {}) {
  const principal = await db.principal.create({ data: { name: handle, kind: 'user' } });
  const user = await db.user.create({
    data: {
      handle, principalId: principal.id,
      ...(identity === null ? {} : { identityId: identityOf(identity), registrySuspendedAt: new Date() }),
    },
  });
  if (holder !== null) {
    await db.registryReceipt.create({ data: { principalId: principal.id, receipt: `receipt-${handle}`, hops: [], holderServer: holder } });
  }
  return { id: user.id, principalId: principal.id, identityId: identity === null ? null : identityOf(identity) };
}

export const linkTarget = (userId: string, serverId: string) => db.registryLinkTarget.create({ data: { userId, serverId } });

export const pendingLink = (identityId: string) => db.registryPendingLink.create({
  data: { jti: generateId(), identityId, expiresAt: new Date(Date.now() + 60_000), linkHash: 'h', ceremonyHash: 'c', proofMethod: 'email' },
});

export const refusedLink = (existingUserId: string) => db.registryRefusedLink.create({
  data: { identityId: identityOf(999), existingUserId, issuerServer: 'us', hopCount: 1, proofMethod: 'email' },
});

export const openClaim = (name: string, by: { identityId?: string | null; principalId?: string; previousPrincipalId?: string }, kind = 'user') =>
  db.registryClaim.create({ data: { reservation: generateId(), name, kind, ...by } });

/** What the registry tables and the `users` row still hold for one account. */
export async function registryStateOf(a: { id: string; principalId: string; identityId: string | null }) {
  const user = await db.user.findUniqueOrThrow({
    where: { id: a.id }, select: { identityId: true, registrySuspendedAt: true, emailCodeVerifiedAt: true },
  });
  const identityId = a.identityId ?? '';
  return {
    ...user,
    receipts: await db.registryReceipt.count({ where: { principalId: a.principalId } }),
    claims: await db.registryClaim.count({
      where: { OR: [{ principalId: a.principalId }, { previousPrincipalId: a.principalId }, { identityId, kind: 'user' }] },
    }),
    linkTargets: await db.registryLinkTarget.count({ where: { userId: a.id } }),
    refusedLinks: await db.registryRefusedLink.count({ where: { existingUserId: a.id } }),
    pendingLinks: await db.registryPendingLink.count({ where: { identityId } }),
  };
}

export const CLEARED = {
  identityId: null, registrySuspendedAt: null, emailCodeVerifiedAt: null,
  receipts: 0, claims: 0, linkTargets: 0, refusedLinks: 0, pendingLinks: 0,
};
