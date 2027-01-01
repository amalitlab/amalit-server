/**
 * Idempotent UPSERT of an AppMember row. Per spec 008-agent-installation
 * FR-004 + FR-016, plus the data-model.md §"maxMembers enforcement" rules.
 *
 * Validation:
 *   1. The role MUST be one the App offers: the union of the installed
 *      Agents' `installation_policy.memberRoles` (#2171, R211,
 *      cor:dmo:050:04). Decided inside the transaction, under the install
 *      and Agent row fences, so an uninstall or a role edit cannot land
 *      between the read and the insert. Throws `InvalidRoleError` otherwise.
 *      `maxMembers` stays the primary Agent's.
 *   2. When creating a new member (the row does not yet exist), the App's
 *      current member count MUST be strictly less than the Agent's
 *      `installation_policy.maxMembers`. Throws `MaxMembersExceededError`
 *      otherwise. Updating an existing member's role does NOT trigger the
 *      maxMembers check.
 *   3. The App must have at least one installed Agent (an AppAgent
 *      row). An orphan App (no installed Agents) cannot accept members —
 *      throws `OrphanAppError`. Pre-023-Phase-2b this was a `App.agent_id`
 *      check; the column was dropped, so the predicate now consults the
 *      `AppAgent` join via `getOldestInstalledAgentId` (#8875, QAGN = a).
 *   4. #6154 (cor:dmo:050:12, Holger's QCS ruling 2026-12-04): on an
 *      organization's App an `owner`-role member must be a live member of
 *      that organization. Judged here, the one door for new members and role
 *      changes, in the same transaction as the write and with the member's
 *      OrgMember row locked FOR SHARE, so a concurrent org removal either
 *      lands first (refused here) or waits for this write. Throws
 *      `OwnerNotOrgMemberError` (code `OWNER_NOT_ORG_MEMBER`). Other roles
 *      and user-owned Apps are unchanged.
 *
 * The maxMembers check is at *invite-acceptance time* (when the row is
 * inserted), not invite-creation time, consistent with the existing
 * OrgMember invite flow.
 */

import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { getOldestInstalledAgentId } from '../../lib/appAgent.js';
import { lockAndLoadOfferedMemberRoles } from '../../lib/memberRoles.js';
import { endCredentialsHolderMayNotHold } from '../../lib/workerSessionCredential.js';

export class InvalidRoleError extends Error {
  constructor(role: string, allowed: string[]) {
    super(
      `Role "${role}" is not allowed for this App's Agent (allowed: ${allowed.join(', ')})`,
    );
    this.name = 'InvalidRoleError';
  }
}

export class MaxMembersExceededError extends Error {
  constructor(maxMembers: number) {
    super(
      `This App's membership is full — at most ${maxMembers} members can join.`,
    );
    this.name = 'MaxMembersExceededError';
  }
}

/**
 * #6154: the typed refusal. `name` IS the GraphQL code (the resolvers surface `e.name`). The text is fixed:
 * it names no organization, member or user, so it reveals nothing beyond the refusal itself.
 */
export class OwnerNotOrgMemberError extends Error {
  constructor() {
    super('An owner of an organization\'s App must be a member of that organization.');
    this.name = 'OWNER_NOT_ORG_MEMBER';
  }
}

export class OrphanAppError extends Error {
  constructor(appId: string) {
    super(
      `App ${appId} has no installed Agents (orphan). Install an Agent ` +
        `via installAgentIntoApp / addAgentToApp before inviting members.`,
    );
    this.name = 'OrphanAppError';
  }
}

type InstallationPolicy = {
  maxMembers: number | 'unlimited';
  memberRoles: string[];
};

/**
 * #6154: refuse an `owner` grant on an organization's App to a user without a live OrgMember row of that
 * organization (`deletedAt` null on the row and on the organization, the `LIVE_ORG_MEMBERSHIP` predicate).
 * The row is written (a no-op update, below) in the writer's transaction: an org removal needs the row exclusively, so it
 * cannot slip between this read and the AppMember write. A user-owned App has no organization: no check.
 */
async function requireOwnerIsOrgMember(tx: Prisma.TransactionClient, appId: string, userId: string): Promise<void> {
  const app = await tx.app.findUniqueOrThrow({ where: { id: appId }, select: { organizationId: true } });
  if (app.organizationId === null) return;
  // #6516 (Bianca SEC P2): a no-op UPDATE, not FOR SHARE. The removal (`removeOrgMember`) locks this row FOR UPDATE inside a
  // SERIALIZABLE transaction whose snapshot may predate this admission; a mere row lock raises no serialization failure there,
  // so the removal's delete of the person's owner rows would not see the owner row written here and the person would be removed
  // yet stay owner. A written row makes the removal's lock fail with a serialization failure when it waits for this commit, and
  // it retries and sees the owner row. Under a removal that holds the row first, the UPDATE waits, re-reads deleted_at and refuses.
  const live = await tx.$queryRaw<Array<{ user_id: string }>>`
    UPDATE org_members om SET id = om.id
    FROM organizations o
    WHERE o.id = om.organization_id AND om.organization_id = ${app.organizationId} AND om.user_id = ${userId}
      AND om.deleted_at IS NULL AND o.deleted_at IS NULL
    RETURNING om.user_id`;
  if (live.length === 0) throw new OwnerNotOrgMemberError();
}

export async function ensureAppMember(
  db: PrismaClient | Prisma.TransactionClient,
  appId: string,
  userId: string,
  role: string,
  ctx: {
    actorId?: string | null;
    /**
     * #6862: the self-join door (a self-join never changes a role the person already holds, cor:dmo:050:04). It only ever creates: a
     * membership that exists, including one committed while this call waited, is returned as stored, with no role change, no
     * credential end and no capacity refusal. When this call opens its own transaction it is READ COMMITTED, so it sees that row.
     */
    createOnly?: boolean;
  } = {},
): Promise<{ priorRole: string | null; /** The role the row holds after this call. */ role: string }> {
  await db.app.findUniqueOrThrow({
    where: { id: appId },
    select: { id: true },
  });
  // 023-app-shape Phase 2b: App→Agent goes through AppAgent (N:M).
  // The oldest installed Agent governs capacity (maxMembers); roles are the
  // union over every installed Agent (#2171), read below inside the
  // transaction. #8875 (QAGN = a): the oldest installed Agent, not the App's
  // main Agent, so uninstalling the main Agent closes no door.
  const primaryAgentId = await getOldestInstalledAgentId(db, appId);
  if (primaryAgentId === null) throw new OrphanAppError(appId);

  const agent = await db.agent.findUniqueOrThrow({
    where: { id: primaryAgentId },
    select: { installationPolicy: true },
  });
  const policy = agent.installationPolicy as unknown as InstallationPolicy;

  // Updating an existing member's role: skip the maxMembers check (no new
  // seat is being consumed). Creating a new member: count + compare.
  const maxMembers = policy.maxMembers;
  const admit = async (tx: Prisma.TransactionClient): Promise<{ priorRole: string | null; role: string }> => {
    // #1573: maxMembers is count-then-act. Every door that adds a member
    // (joinApp, the GraphQL ensureAppMember) reaches this point, so one
    // exclusive per-App capacity lock held through the count and the insert
    // serializes them; two concurrent joins can no longer both see room.
    // A dedicated advisory key rather than an App-row lock: callers already
    // hold the App row FOR SHARE (withAuthorizedTx), and upgrading that to
    // FOR UPDATE would deadlock two joiners.
    if (maxMembers !== 'unlimited') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('app-capacity'), hashtext(${appId}))`;
    }
    // #2171: the deciding role check, after the capacity lock and under the
    // install-row and Agent-row fences, read together as one admission step.
    const offered = await lockAndLoadOfferedMemberRoles(tx, appId);
    if (!offered.installed) throw new OrphanAppError(appId);
    if (ctx.createOnly) {
      // Read after the locks (a READ COMMITTED caller sees what committed while it waited), and before the role is judged: a person
      // who is a member already is not refused for a role they were not given.
      const held = await tx.appMember.findUnique({ where: { appId_userId: { appId, userId } } });
      if (held) return { priorRole: held.role, role: held.role };
    }
    if (!offered.roles.includes(role)) throw new InvalidRoleError(role, offered.roles);
    if (role === 'owner') await requireOwnerIsOrgMember(tx, appId, userId);
    // createOnly has read the row above (and returned if it was there): nothing is held here.
    const existing = ctx.createOnly ? null : await tx.appMember.findUnique({
      where: { appId_userId: { appId, userId } },
    });
    if (!existing && maxMembers !== 'unlimited') {
      const current = await tx.appMember.count({ where: { appId } });
      if (current >= maxMembers) {
        throw new MaxMembersExceededError(maxMembers);
      }
    }

    if (ctx.createOnly) {
      // INSERT .. ON CONFLICT DO NOTHING: a manager's row for this person committed after the read above (a capacity-free App takes no
      // lock) is kept, never written over. Whatever is stored answers.
      const { count } = await tx.appMember.createMany({ data: [{ appId, userId, role, createdBy: ctx.actorId ?? null }], skipDuplicates: true });
      const stored = await tx.appMember.findUniqueOrThrow({ where: { appId_userId: { appId, userId } } });
      return { priorRole: count === 1 ? null : stored.role, role: stored.role };
    }
    await tx.appMember.upsert({
      where: { appId_userId: { appId, userId } },
      create: {
        appId,
        userId,
        role,
        createdBy: ctx.actorId ?? null,
      },
      update: {
        role,
        updatedBy: ctx.actorId ?? null,
      },
    });
    // #1880 S2b: a lower role can end the right to hold a worker (an owner-role member of a person's App).
    if (existing && existing.role !== role) await endCredentialsHolderMayNotHold(tx, userId, { appId });
    // #2766: the role the member held before this call, for the door that records the act.
    return { priorRole: existing?.role ?? null, role };
  };
  // A transaction-scoped lock needs a transaction: run in the caller's, or
  // open one.
  if ('$transaction' in db && typeof db.$transaction === 'function') {
    return db.$transaction((tx) => admit(tx), ctx.createOnly ? { isolationLevel: 'ReadCommitted' } : undefined);
  }
  return admit(db as Prisma.TransactionClient);
}
