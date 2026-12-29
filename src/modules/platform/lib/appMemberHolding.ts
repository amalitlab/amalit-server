import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../generated/prisma/index.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintMemoryUrnV2 } from '../../core/lib/mintMemoryUrnV2.js';
import { insertAppMemberHolding, lockAppMemberHolding, lockAppMemberHoldingUser } from '../../core/lib/appMemberHolding.js';

/**
 * Who owns an App member holding, for BOTH writers (the runtime's findOrCreate and the offline split executor), so the
 * same kind of row never belongs to two tenants. The App's tenant owns it; a user-owned App has none, so the provisioning
 * Agent's organization does, as its session memory always was (hadron-internal#99); an Agent with neither falls back
 * to the App owner's handle root and owner column.
 */
export async function memberHoldingTenant(
  tx: Prisma.TransactionClient,
  app: { organizationId: string | null; ownerUserId: string | null },
  agentId: string,
): Promise<{ organizationId: string | null; ownerUserId: string | null; root: string }> {
  const agent = await tx.agent.findUniqueOrThrow({ where: { id: agentId }, select: { organizationId: true } });
  const organizationId = app.organizationId ?? agent.organizationId;
  const root = organizationId
    ? (await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { urn: true } })).urn
    : (await tx.user.findUniqueOrThrow({ where: { id: app.ownerUserId! }, select: { handle: true } })).handle;
  return { organizationId, ownerUserId: organizationId ? null : app.ownerUserId, root };
}

/** Provision the canonical App/user holding (cor:cht:010:02); never adopt an unverified legacy row. */
export async function findOrCreateAppMemberHolding(
  tx: Prisma.TransactionClient,
  input: { appId: string; userId: string; agentId: string; encrypted?: boolean; keyVerifier?: string | null },
) {
  await lockAppMemberHoldingUser(tx, input.userId);
  await lockAppMemberHolding(tx, input.appId, input.userId);
  const existing = await tx.memory.findFirst({
    where: { appId: input.appId, userId: input.userId, appMemberHolding: true, deletedAt: null },
  });
  if (existing) {
    if(input.encrypted && !existing.isEncrypted)throw new GraphQLError('The existing member holding is plaintext.',{extensions:{code:'APP_MEMBER_HOLDING_ENCRYPTION_CONFLICT'}});
    return existing;
  }
  // A legacy holding may contain chats from another App. Only the split tool
  // can establish provenance and mark a verified canonical result. Refuse
  // before returning or writing any content, including on retry.
  const legacy = await tx.memory.findFirst({ where: {
    appMemberHolding: false, userId: input.userId, userMemoryOfAgentId: { not: null },
    appId: { not: null }, class: { in: ['personal', 'private'] }, deletedAt: null,
  }, select: { id: true } });
  if (legacy) throw new GraphQLError('The member holding requires an operator-reviewed split before use.', {
    extensions: { code: 'APP_MEMBER_HOLDING_MIGRATION_REQUIRED' },
  });
  const app = await tx.app.findUniqueOrThrow({ where: { id: input.appId } });
  const user = await tx.user.findUniqueOrThrow({ where: { id: input.userId } });
  if (app.deletedAt || app.uninstalledAt || user.deletedAt) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  const tenant = await memberHoldingTenant(tx, app, input.agentId);
  const id = generateId();
  const urn = await mintMemoryUrnV2(tx, { root: tenant.root, desiredSlug: id, authorRoot: 'member' });
  return insertAppMemberHolding(tx, {
    id, urn, name: `Member memory (${app.name})`, organizationId: tenant.organizationId,
    ownerUserId: tenant.ownerUserId, appId: app.id, userId: user.id, createdBy: user.id,
    userMemoryOfAgentId: input.agentId,
    class: input.encrypted ? 'private' : 'personal', visibility: null,
    isEncrypted: input.encrypted ?? false, keyVerifier: input.keyVerifier ?? null,
  });
}
