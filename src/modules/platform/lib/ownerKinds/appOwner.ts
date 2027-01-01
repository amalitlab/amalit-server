/**
 * The App as an owner of a scope and of a memory config template, and as a scope's context (#6153; `core/needs.ts`,
 * "What can own a scope or a template"). Each member is the body `core`'s scope and template doors held for the App
 * until `core` asked a register (`core/lib/scopes.ts`, `core/api/graphql/schema/resolvers.memoryConfigTemplate.ts`),
 * moved with its reads, their order and their client. Loaded on the call by `../ownerKinds.ts`.
 */
import { isLifecycleActive } from '@hadron-memory/access-control';
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireOwnerOrOrgRole } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { appTenantRowFilter } from '../../../core/lib/auth/appIdTenant.js';
import type { OwnerKind } from '../../../core/needs.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { AppNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { resolveAppRef } from '../entityRef/appRef.js';
import { isAppParticipant } from '../auth/appParticipantRead.js';
import { listAppInstallationsWithDerivedLicense } from '../appAgent.js';
import { allowed } from '../../../core/lib/auth/allowed.js';
import { credentialIsNarrowed } from '../../../core/lib/auth/credentialReach.js';
import { sessionCredentialAppWhere } from '../auth/sessionCredentialReach.js';
import { AGENT_LINK_MEMORY_LIVE } from '../../../core/lib/agentLinkMemoryLive.js';

/**
 * An owner that is gone owns nothing a manager can reach. An organization's soft delete keeps its membership rows
 * (`softDeleteOrganizationCore` stamps the org only), so `requireOrgRole` alone would go on admitting its former
 * admins to its Apps' templates (#1369 review). The template doors' rule; the scope doors do not ask it.
 */
const LIVE_ORG_OR_NONE: Prisma.AppWhereInput = { OR: [{ organizationId: null }, { organization: { deletedAt: null } }] };

/** The scope doors' manage gate: a live, installed App, and ADMIN of its organization or its owner. */
async function managesForScope(ctx: Context, id: string): Promise<boolean> {
  // Live AND installed: an uninstalled App must not keep supplying its owner
  // to the write gate (Copilot on PR #1160) — same rule as the read side.
  const app = await ctx.db.app.findFirst({
    where: { id, deletedAt: null, uninstalledAt: null },
    select: { organizationId: true, ownerUserId: true },
  });
  if (!app) return false;
  return allowed(() => requireOwnerOrOrgRole(ctx, app, 'ADMIN'));
}

type ReadableAsk = Parameters<NonNullable<OwnerKind['scope']>['readableWhere']>[0];

/** The holder's own answer: what the App kind lists for a caller before a worker session's credential narrows it. */
async function holderReadableWhere({ ctx, memberOrgIds, platformAdmin }: ReadableAsk): Promise<Prisma.ScopeWhereInput | null> {
  // Platform admin: every LIVE App's scope but a user-owned App's that is not theirs (spec 047 strict ownership — the
  // same carve-out the memory gate makes). A soft-deleted App's scope is not listed (#6373): `canReadScope` hides it.
  if (platformAdmin) return { appId: { not: null }, app: { deletedAt: null }, NOT: { app: { ownerUserId: { not: null, notIn: [ctx.userId!] } } } };
  // App participation = AppMember at any role, org CONTRIBUTOR+, or user-owner.
  //
  // Under IMPERSONATION (#876 / #1094): `ctx.userId` is the TARGET, so the
  // identity-keyed arms below would answer about the target's memberships
  // ANYWHERE. Bound exactly as `isAppParticipant` / `isOwnerOrOrgMember` are —
  // `memberOrgIds` is already the one shared org (resolveOrgScope), the App arm
  // is confined to Apps of that org, and the user-owned arms (identity-scoped,
  // invisible to a support view) are dropped.
  const identityArms = ctx.impersonation ? [] : [{ ownerUserId: ctx.userId }];
  const contributorOrgIds = (
    await ctx.db.orgMember.findMany({
      where: {
        userId: ctx.userId,
        ...LIVE_ORG_MEMBERSHIP,
        role: { in: ['CONTRIBUTOR', 'ADMIN', 'OWNER'] },
        organizationId: { in: [...memberOrgIds] },
      },
      select: { organizationId: true },
    })
  ).map((m) => m.organizationId);
  const memberAppIds = (
    await ctx.db.appMember.findMany({ where: { userId: ctx.userId }, select: { appId: true } })
  ).map((m) => m.appId);
  return {
    app: {
      deletedAt: null,
      ...(ctx.impersonation ? { organizationId: { in: [...memberOrgIds] } } : {}),
      OR: [
        { id: { in: memberAppIds } },
        ...identityArms,
        ...(contributorOrgIds.length ? [{ organizationId: { in: contributorOrgIds } }] : []),
      ],
    },
  };
}

export const appOwnerKind: OwnerKind = {
  word: 'APP',
  column: 'appId',
  resolve: ({ db, ref }) => resolveAppRef(db, ref),
  async urnOf({ db, id, includeRemoved }) {
    const row = includeRemoved
      ? await db.app.findUnique({ where: { id }, select: { urn: true } })
      : await db.app.findFirst({ where: { id, deletedAt: null }, select: { urn: true } });
    return row?.urn ?? null;
  },
  scope: {
    async ownerForWrite({ ctx, ref }) {
      const { id } = await resolveAppRef(ctx.db, ref);
      const manages = await managesForScope(ctx, id);
      // The R7 reach partition (#6373, QGM B; as `updateApp`, cor:api:140:02): an App the caller cannot read (deleted,
      // or not theirs) answers as a missing one; a reader who does not manage it is refused by the caller's gate.
      if (!manages && !(await appOwnerKind.scope!.reads({ ctx, id }))) throw new AppNotFoundError(ref);
      return { id, manages };
    },
    manages: ({ ctx, id }) => managesForScope(ctx, id),
    async reads({ ctx, id }) {
      // An uninstalled App is kept read-only for its participants (#6373, QGL B; cor:dmo:050:21): `uninstalledAt` is not
      // tested here, only on the manage side. A soft-deleted App is gone for both.
      const app = await ctx.db.app.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, organizationId: true, ownerUserId: true },
      });
      return !!app && (await isAppParticipant(ctx, app));
    },
    async readableWhere(ask) {
      const where = await holderReadableWhere(ask);
      // hadron-internal#210 (cor:dmo:050:12): a worker session's credential keeps, of those, the Apps of its own App's owner (as
      // `isAppParticipant` narrows the point read), on every arm, the platform administrator's too; none when it reaches no App.
      if (!where || !credentialIsNarrowed(ask.ctx)) return where;
      const reach = ask.ctx.workerCredential?.id ? await sessionCredentialAppWhere(ask.ctx.db, ask.ctx.workerCredential.id) : null;
      // Closed on none: the Agent kind keeps its PUBLIC arm, an App has none.
      return reach ? { ...where, AND: [...[where.AND ?? []].flat(), { app: reach }] } : { id: { in: [] } };
    },
    inOrganizationWhere: async ({ organizationId }) => ({ app: { organizationId } }),
  },
  template: {
    async manages({ ctx, id }) {
      const app = await ctx.db.app.findFirst({
        where: { id, deletedAt: null, uninstalledAt: null, ...LIVE_ORG_OR_NONE },
        select: { id: true, organizationId: true, ownerUserId: true },
      });
      return !!app && (await allowed(() => requireOwnerOrOrgRole(ctx, app, 'ADMIN')));
    },
    async lockLive({ tx, id }) {
      // The App row alone: its organization's liveness is re-read on the next
      // statement, since a join would be re-checked against a stale row
      // (findings:for-share-with-a-join-drops-concurrently-moved-rows).
      const rows = await tx.$queryRaw<{ organization_id: string | null }[]>`
        SELECT "organization_id" FROM "apps"
        WHERE "id" = ${id} AND "deleted_at" IS NULL AND "uninstalled_at" IS NULL FOR SHARE`;
      const orgId = rows[0]?.organization_id ?? null;
      const live: unknown[] = rows.length && orgId
        ? await tx.$queryRaw`SELECT 1 FROM "organizations" WHERE "id" = ${orgId} AND "deleted_at" IS NULL FOR SHARE`
        : rows;
      return live.length > 0;
    },
    async managedWhere({ ctx, platformAdmin, adminOrgIds }) {
      // App owners: a user-owned App's owner (never a platform admin, never
      // impersonation), or an admin of the App's org.
      const appOr: Prisma.AppWhereInput[] = [];
      if (ctx.userId && !ctx.impersonation) appOr.push({ ownerUserId: ctx.userId });
      if (platformAdmin) appOr.push({ organization: { deletedAt: null } });
      else if (adminOrgIds.length) appOr.push({ organizationId: { in: [...adminOrgIds] } });
      return appOr.length ? { app: { deletedAt: null, uninstalledAt: null, AND: [LIVE_ORG_OR_NONE, { OR: appOr }] } } : null;
    },
  },
  context: {
    async of({ ctx, id }) {
      const app = await ctx.db.app.findFirst({
        where: { id, deletedAt: null, uninstalledAt: null },
        select: { id: true, organizationId: true, ownerUserId: true },
      });
      if (!app) return null;
      const admitted = ctx.userId ? await isAppParticipant(ctx, app) : ctx.appId === app.id;
      if (!admitted) return null;
      return {
        organizationId: app.organizationId,
        brings: [{ column: 'agentId', ids: (await listAppInstallationsWithDerivedLicense(ctx.db, app.id)).map((row) => row.agentId) }],
      };
    },
    async listedMemories({ db, id: appId }) {
      const app = await db.app.findFirst({
        where: { id: appId, deletedAt: null, uninstalledAt: null },
        select: { organizationId: true, ownerUserId: true },
      });
      if (!app) return [];
      const installs = await listAppInstallationsWithDerivedLicense(db, appId);
      const agents = await db.agent.findMany({
        where: { id: { in: installs.map((row) => row.agentId) } },
        select: {
          id: true, organizationId: true, deletedAt: true, memoryItems: {
            where: { deletedAt: null, memory: { ...AGENT_LINK_MEMORY_LIVE, class: { not: 'system' } } }, orderBy: { createdAt: 'asc' },
            select: { memoryId: true, memory: { select: { appId: true, ownerUserId: true } } },
          },
        },
      });
      const ids: string[] = [];
      for (const row of agents.map((agent) => ({ agent }))) {
        if (!row.agent || row.agent.deletedAt) continue;
        // The same three admissibility rules the gate applies to an install
        // (`getPrimaryAgentAccess` / `admissibleFoldRows`, Copilot on PR #1161):
        // a cross-org install needs a live AgentOrgGrant (same-org auto-passes;
        // a user-owned App has no org and rides its owner's subscription);
        if (app.organizationId !== null && app.organizationId !== row.agent.organizationId) {
          const grant = await db.agentOrgGrant.findUnique({
            where: { orgId_agentId: { orgId: app.organizationId, agentId: row.agent.id } },
          });
          if (!grant || !isLifecycleActive(grant)) continue;
        }
        for (const item of row.agent.memoryItems) {
          // an app-scoped memory row is THIS App's only (an Agent's items are
          // global to the Agent, so another App's rows ride along otherwise);
          if (item.memory.appId != null && item.memory.appId !== appId) continue;
          // a user-owned memory folds in only when the App shares its owner.
          if (item.memory.ownerUserId != null && item.memory.ownerUserId !== app.ownerUserId) continue;
          if (!ids.includes(item.memoryId)) ids.push(item.memoryId);
        }
      }
      const own = await db.memory.findMany({
        where: { ...appTenantRowFilter({ id: appId, organizationId: app.organizationId }), class: 'app', deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      for (const m of own) if (!ids.includes(m.id)) ids.push(m.id);
      return ids;
    },
    async organizationOf({ db, id }) {
      const app = await db.app.findUnique({ where: { id }, select: { organizationId: true } });
      return app?.organizationId ?? null;
    },
  },
};
