/** Standing Agent-manager read reach (Holger #8995, #1808).
 * This is the manager arm only; installed/licensed App reach stays in the
 * existing App fold. Candidate Agent pointers and memory tenants must match.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { isOrgManagerRole, liveMembershipsOf, type MembershipReads } from '../../../auth/lib/auth/liveMemberships.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { memoryIdFilter, type OnlyMemoryIds } from '../../../core/lib/auth/memoryIdScope.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

export async function getManagedSystemMemoryIds(
  db: DbClient,
  userId: string,
  onlyMemoryId?: OnlyMemoryIds,
  restrictToOrgId?: string,
  /** #7053: the request's membership memo, when the caller holds one. */
  memo?: MembershipReads,
): Promise<string[]> {
  if (!userId) return [];
  const orgIds = (await liveMembershipsOf(db, userId, restrictToOrgId, memo))
    .filter(member => isOrgManagerRole(member.role)).map(member => member.organizationId);
  const agents = await db.agent.findMany({
    where: {
      deletedAt: null,
      systemMemoryId: onlyMemoryId !== undefined ? memoryIdFilter(onlyMemoryId) : { not: null },
      OR: [
        ...(orgIds.length ? [{ organizationId: { in: orgIds }, ownerUserId: null }] : []),
        // Support impersonation is one-org only, never a user's ownership.
        ...(!restrictToOrgId ? [{ ownerUserId: userId, organizationId: null }] : []),
      ],
    },
    select: { systemMemoryId: true, organizationId: true, ownerUserId: true },
  });
  if (!agents.length) return [];
  const memories = await db.memory.findMany({
    where: {
      class: 'system', deletedAt: null,
      OR: agents.map(agent => ({ id: agent.systemMemoryId!, organizationId: agent.organizationId, ownerUserId: agent.ownerUserId })),
    },
    select: { id: true },
  });
  return memories.map(memory => memory.id);
}

/**
 * #6715 (QMT A, QMX A; cor:dmo:050:13): the ids among `memoryIds` that hold an Agent's instructions: a live Agent's
 * `systemMemoryId`, whoever owns the Agent and with no tenant match (a mismatched pointer still counts, so the platform
 * role's shortcut skips it: the narrower answer). A `system` row no live Agent points at is nobody's instructions.
 * An App's install memory is never an Agent's `systemMemoryId`, so it is never named here.
 */
export async function liveAgentDefinitionIds(db: DbClient, memoryIds: readonly string[]): Promise<string[]> {
  if (memoryIds.length === 0) return [];
  const agents = await db.agent.findMany({
    where: { systemMemoryId: { in: [...new Set(memoryIds)] }, deletedAt: null },
    select: { systemMemoryId: true },
  });
  return [...new Set(agents.map((agent) => agent.systemMemoryId!))];
}

/**
 * #2206 (cor:dmo:050:13): may this principal WRITE `memoryId` as whoever manages the Agent it is the system memory of?
 * The one write predicate GraphQL and MCP share for an Agent's own system memory:
 * exactly the managers {@link getManagedSystemMemoryIds} decides (a live org ADMIN/OWNER of an org-owned Agent, the
 * owner of a user-owned one), with the same live-Agent, pointer and tenant match.
 * #6715 (QMT A, QMX A; cor:dmo:050:13): there is no platform arm. A platform ADMIN/OWNER, by that role, neither reads
 * nor writes any Agent's instructions, whoever owns the Agent; they shut it down instead (clear its AI key, delete it).
 * A platform admin who is also a live ADMIN/OWNER of the owning organization manages it through that membership.
 * Never through App participation, and never for a principal that is not the user acting as themselves: an
 * impersonation, an AppRun (it carries its on-behalf-of user's id) or a credential with no user is refused before any
 * arm. An App's install memory is never an Agent's `systemMemoryId`, so it is out of reach here by construction.
 */
export async function canManageAgentSystemMemory(
  db: DbClient,
  principal: { userId?: string | null; roles?: readonly string[] | null; impersonation?: unknown; clientId?: string | null },
  memoryId: string,
): Promise<boolean> {
  if (!principal.userId || principal.impersonation || isRunPrincipal(principal)) return false;
  return (await getManagedSystemMemoryIds(db, principal.userId, memoryId)).includes(memoryId);
}

/**
 * #6715: may this principal use the tester judge (`judgeChatReply`) on a chat with the Agent whose system memory is
 * `memoryId`? The judge's prompt holds the reply and the criterion, never the Agent's instructions, so it keeps the answer
 * it had before #6715: whoever manages the Agent's instructions ({@link canManageAgentSystemMemory}), or a platform
 * ADMIN/OWNER, decided on the actor's LIVE roles and deletion (the request's roles are a claim from authentication; Gene
 * on #2233) and only where a live Agent points at a live `system` row of the same tenant. Never under impersonation, for
 * a run or for a principal with no user. Jamir's BLIND P2 on #6826: asking `managesAgent` instead trusted the claim.
 */
export async function canJudgeAgentChat(
  db: PrismaClient,
  principal: { userId?: string | null; roles?: readonly string[] | null; impersonation?: unknown; clientId?: string | null },
  memoryId: string,
): Promise<boolean> {
  // The manager arm is the shared predicate itself (Jamir BLIND delta P3-3 on #6826), so the two cannot drift; the guard
  // after it is the same refusal for the platform arm below.
  if (await canManageAgentSystemMemory(db, principal, memoryId)) return true;
  if (!principal.userId || principal.impersonation || isRunPrincipal(principal)) return false;
  if (!(principal.roles?.includes('ADMIN') || principal.roles?.includes('OWNER'))) return false;
  const actor = await db.user.findUnique({ where: { id: principal.userId }, select: { roles: true, deletedAt: true } });
  if (!actor || actor.deletedAt || !(actor.roles.includes('ADMIN') || actor.roles.includes('OWNER'))) return false;
  const [memory, agent] = await Promise.all([
    db.memory.findFirst({ where: { id: memoryId, class: 'system', deletedAt: null }, select: { organizationId: true, ownerUserId: true } }),
    db.agent.findFirst({ where: { systemMemoryId: memoryId, deletedAt: null }, select: { organizationId: true, ownerUserId: true } }),
  ]);
  return memory !== null && agent !== null &&
    agent.organizationId === memory.organizationId && agent.ownerUserId === memory.ownerUserId;
}

/**
 * #2206 (Gene's BLIND P2 on #2233; Xan's parity ruling): the authority a write to an Agent's own system memory depends
 * on, taken FIRST in the writer's transaction (before any memory, node or loc lock), the way an install memory's is:
 * the anchors its revokers hold exclusively (the Agent, its tenant, the actor), then the rows they change (the Agent,
 * the actor's user row and org memberships), FOR SHARE. Every transport's deciding recheck
 * inside that transaction (GraphQL's `assertMemoryWriteStateStable`, MCP's `assertLockedMemoryWriteAccess`, both
 * through {@link canManageAgentSystemMemory}, which reads live memberships) is therefore ordered after any
 * demotion, deletion or Agent transfer that committed first. A no-op (false) for any other memory, including a system
 * row no live Agent points at, which nobody manages.
 */
export async function lockAgentDefinitionAuthority(
  tx: Prisma.TransactionClient,
  actorUserId: string | null,
  memoryIds: string | readonly string[],
): Promise<boolean> {
  const ids = [...new Set(typeof memoryIds === 'string' ? [memoryIds] : memoryIds)];
  const agents = await tx.agent.findMany({
    where: { systemMemoryId: { in: ids }, deletedAt: null },
    select: { id: true, organizationId: true, ownerUserId: true },
    orderBy: { id: 'asc' },
  });
  if (agents.length === 0) return false;
  // One acquisition for every end, so a move between two definitions takes its anchors in the one global order.
  await lockAuthorityAnchors(tx, [
    ...agents.flatMap((agent) => [
      { kind: 'agent' as const, id: agent.id },
      ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
      ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
    ]),
    ...(actorUserId ? [{ kind: 'user' as const, id: actorUserId }] : []),
  ], 'shared');
  for (const agent of agents) await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agent.id} FOR SHARE`;
  if (actorUserId) {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${actorUserId} FOR SHARE`;
    for (const orgId of [...new Set(agents.map((a) => a.organizationId).filter((o): o is string => o !== null))].sort()) {
      await tx.$queryRaw`SELECT 1 FROM org_members WHERE organization_id = ${orgId} AND user_id = ${actorUserId} FOR SHARE`;
    }
  }
  return true;
}
