import { appInstallationWhere } from '../../../lib/appInstallations.js';
import { asMetadataOnlyRecord } from '../../../../core/lib/auth/metadataOnlyRecord.js';
import { platformAdminOpensAppMetadata } from '../../../lib/auth/platformAdminAppMetadata.js';
import { admitCredentialList, credentialReachesManagedApp } from './resolvers.instruction.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import type { ActInstruction } from '../../../../core/lib/auth/actInstruction.js';
// appQueries — extracted from resolvers.ts Query (split step 3). No behavior change.
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { AgentNotFoundError, AmbiguousLegacyUrnError, AppNotFoundError, UrnNotQualifiedError } from '../../../../../shared/lib/entityRef/errors.js';
import { sessionCredentialAppWhere } from '../../../lib/auth/sessionCredentialReach.js';
import { credentialIsNarrowed } from '../../../../core/lib/auth/credentialReach.js';
import { readableNestedAgent } from './resolvers.helpers.nestedAgent.js';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import {
  type Context,
  pageArgs,
  requireOrgRole,
  requireAppRead,
  liveOrgAppWhere,
  resolveOrgScope,
  APP_INCLUDE,
} from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { pageTake } from '../../../../../shared/api/graphql/pageBounds.js';
import { listPage, listPageArgs, type ListWindow } from '../../../../../shared/lib/listPage.js';
import { recordAppAdmission, userOwnedAppMemberWhere, orgAppMemberWhere, userOwnedAppOwnerMemberWhere, orgAppOwnerMemberWhere } from './resolvers.helpers.app.js';

/**
 * #3232 (cor:api:120:05): keyset continuation of the two key inventories, alongside offset and never instead. One helper
 * (`src/shared/lib/listPage.ts`, #4193) carries the cursor; these lists keep their own `limit` (cap 200, 0 = count only).
 * Shape refusals come first and read nothing: `after` with `offset`, or with a `limit` of 0 or less (the helper would
 * raise that size to 1, so it is refused here instead). Everything the cursor is bound to (list, resolved App id or
 * user, `includeHidden`) goes in `scope`, so a cursor from another list, App or filter is refused as one with a
 * tampered one, and only AFTER the inventory gate has run: a cursor carries no authority.
 */
function refuseKeyCursorMisuse(args: { after?: string | null; limit?: number | null; offset?: number | null }): void {
  if (args.after == null) return;
  if (args.offset != null || (args.limit != null && args.limit <= 0)) {
    throw new GraphQLError('Invalid page cursor or size.', { extensions: { code: 'BAD_USER_INPUT' } });
  }
}

/** The window of one key page: an offset page when no cursor is stated, else the decoded, scope-bound cursor. */
function keyPageWindow(args: { after?: string | null; limit?: number | null; offset?: number | null }, scope: string): ListWindow {
  const take = pageTake(args.limit);
  if (args.after == null) return { take, offset: pageArgs(args).skip, after: null, scope, order: 'createdAt-desc-id-desc' };
  return { ...listPageArgs({ after: args.after }, scope, 'createdAt-desc-id-desc'), take };
}

/**
 * Rows strictly after the cursor's anchor in (createdAt desc, id desc), the order both inventory scopes use (their `orderBy`
 * and the 'createdAt-desc-id-desc' cursor order above must change together); the anchor row itself need not exist.
 * `listPageArgs` has already checked the anchor: `id` a non-empty string and `createdAt` an exact ISO string, inside an
 * authenticated cursor, so no unchecked payload reaches this `new Date`. The cursor keeps milliseconds, which is the whole
 * precision of these columns (Prisma `DateTime` is `timestamp(3)`).
 */
function keyBoundary(window: ListWindow) {
  if (!window.after) return {};
  const createdAt = new Date(window.after.createdAt!);
  return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: window.after.id } }] };
}

/** `{ items, total, hasMore, nextCursor }`; a count-only page (`take` 0) has no rows and no cursor. */
function keyPageResult<T extends { id: string; createdAt: Date }>(rows: T[], window: ListWindow, total: number) {
  if (window.take === 0) return { items: [] as T[], total, hasMore: window.offset < total, nextCursor: null };
  return listPage(rows, window, total, row => ({ id: row.id, createdAt: row.createdAt.toISOString() }));
}

/**
 * #2213 S2 — the admission and row scope of `appKeys`, built once so `appKeys`
 * and `appKeysPage` can never disagree about who sees which keys
 * (hrn:node:hadronmemory.com:specs:cor:api:120:04). Refuses before returning a
 * scope (#1744: whoever manages the App, as themselves; never an App key, a
 * bound worker or an impersonated request), so neither a count nor a page is
 * ever read for a refused caller. Live keys only, newest first; the id
 * tiebreak puts keys minted in the same instant in one order on every read.
 */
export async function appKeyInventoryScope(ctx: Context, appRef: string, instruction?: ActInstruction | null) {
  // 007-entity-id-or-urn: appRef may be ID, bare URN, or prefixed URN.
  const { id: appId } = await resolveAppRef(ctx.db, appRef);
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: appId } });
  // #7970: another owner's App answers a worker session's credential as an unknown App does (`resolveAppRef`).
  if (!(await credentialReachesManagedApp(ctx, app))) throw new AppNotFoundError(appRef);
  // #3311: a person as themselves, or their held worker on a validated instruction (one record per admitted call).
  await admitCredentialList(ctx, app, authorizationDenied, instruction, 'app-key.list', true);
  return {
    where: { appId, revokedAt: null } satisfies Prisma.AppKeyWhereInput,
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
  };
}

/**
 * #2213 S2 — the admission and row scope of `myUserApiKeys`, shared with
 * `myUserApiKeysPage` so both refuse the same callers with the same error and
 * count the same rows. Active AND revoked keys (025 FR-004: the owner's audit
 * log); keys the owner hid only with `includeHidden` (#2298).
 */
export function userApiKeyInventoryScope(ctx: Context, includeHidden: boolean | null | undefined) {
  if (!ctx.userId) {
    throw new GraphQLError(
      'myUserApiKeys requires a user-scoped credential.',
      { extensions: { code: 'UNAUTHENTICATED' } },
    );
  }
  // #876 class sweep: the target's personal API-credential inventory
  // (previews, labels, last-used stamps, active AND revoked) is
  // identity-scoped — never part of a shared-org support view.
  // #8814 (QAFY = B): answered IMPERSONATION_READ_ONLY, the one code for "an impersonated session was refused", so a client
  // need not guess from its own state. Thrown before any key row or count is read, and it names neither.
  if (ctx.impersonation) {
    throw new GraphQLError('This is a read-only impersonation session; the target\'s API keys are not part of a support view.', {
      extensions: { code: 'IMPERSONATION_READ_ONLY', http: { status: 403 } },
    });
  }
  return {
    where: { userId: ctx.userId, ...(includeHidden ? {} : { hiddenAt: null }) } satisfies Prisma.UserApiKeyWhereInput,
    // `id desc` tiebreaker on createdAt ties: deterministic ordering
    // regardless of millisecond ties.
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
  };
}

/**
 * #5965: `apps` admits its rows in the `where` itself (the caller's organizations, the platform role, or an App the caller is a
 * member of), so each organization's App on the page is recorded with the arm that admitted it: the organization or platform
 * arm from what the scope read already knows, and a member arm from ONE role read for the whole page (never one per App). A
 * row no arm names (none is expected) carries no record, and its fields decide as before.
 */
async function recordListAppAdmissions(
  ctx: Context,
  items: Array<{ id: string; organizationId: string | null; ownerUserId: string | null; deletedAt?: Date | null }>,
  platformAdmin: boolean,
  memberOrgIds: string[],
): Promise<void> {
  if (!ctx.userId || ctx.impersonation) return; // the member-only decision is false for these before any record is consulted
  const memberOrgIdSet = new Set(memberOrgIds);
  const rest: typeof items = [];
  for (const app of items) {
    if (app.ownerUserId !== null || app.organizationId === null || app.deletedAt) continue;
    if (platformAdmin) recordAppAdmission(ctx, app, { via: 'platform' });
    else if (memberOrgIdSet.has(app.organizationId)) recordAppAdmission(ctx, app, { via: 'organization' });
    else rest.push(app);
  }
  if (rest.length === 0) return;
  const rows = await ctx.db.appMember.findMany({
    where: {
      userId: ctx.userId,
      appId: { in: rest.map((a) => a.id) },
      app: { deletedAt: null, ...liveOrgAppWhere() },
    },
    select: { appId: true },
  });
  const memberOf = new Set(rows.map((m) => m.appId));
  for (const app of rest) {
    if (memberOf.has(app.id)) recordAppAdmission(ctx, app, { via: 'member' });
  }
}

export const appQueries = {
    // #473 — the uniform paginated app list; replaces the org-ADMIN
    // apps(orgRef!) and the member myApps. App doesn't carry a userId, so org
    // membership is the routing; platform ADMIN/OWNER unscoped get every
    // live App. orgRef follows cor:api:100:01 (member -> scope, non-member ->
    // empty page, no disclosure, no admin bypass).
    apps: async (
      _: unknown,
      {
        filter,
        orgRef,
        limit,
        offset,
      }: {
        filter?: { ownedByMe?: boolean | null; agentRef?: string | null } | null;
        orgRef?: string | null;
        limit?: number | null;
        offset?: number | null;
      },
      ctx: Context,
    ) => {
      const take = clampListTake(limit);
      const skip = Math.max(0, offset ?? 0);
      const f = filter ?? {};
      // #2343: apps that install an Agent. The match is the AppAgent join
      // (there is no primary-agent column), so `App.agents`' read-gate drops
      // cannot hide the target. The VALUE goes through the Agent read gate
      // first: an unreadable, deleted, malformed or nonexistent agent all
      // answer the same empty page, so the filter is no existence oracle.
      // Only "this ref names nothing" is swallowed; a database error is not.
      let agentClause: Record<string, unknown> = {};
      // Omitted and null skip the filter; an explicit value, including the empty
      // string, must resolve or answer the empty page.
      if (f.agentRef != null) {
        let target: { id: string } | null = null;
        try {
          const { id } = await resolveAgentRef(ctx.db, f.agentRef);
          target = await readableNestedAgent(ctx, await ctx.db.agent.findUnique({
            where: { id },
            select: { id: true, deletedAt: true, visibility: true, organizationId: true, ownerUserId: true },
          }));
        } catch (error) {
          if (!(error instanceof AgentNotFoundError || error instanceof UrnNotQualifiedError || error instanceof AmbiguousLegacyUrnError)) throw error;
        }
        if (!target) return { items: [], total: 0 };
        agentClause = appInstallationWhere(target.id);
      }
      let where: Record<string, unknown>;
      let callerIsPlatformAdmin = false; // #5965: the caller's platform role; set for an org-scoped list too, where it only means "not member-only" (an admin is never withheld)
      let memberOrgIdsOfList: string[] = [];
      if (f.ownedByMe) {
        // #782 — the caller's OWN user-owned (org-less) Apps only, for ALL
        // callers INCLUDING platform ADMIN/OWNER: owner scope is never an
        // admin-bypass surface (mirrors the owner-only personal/private
        // memories slice). Org-less by definition, so orgRef is not consulted;
        // App-key callers (no ctx.userId) get an empty page.
        // #876: identical to the agents list — user-owned Apps are
        // identity-scoped and invisible under impersonation. These carry the
        // sharper payload: a leaked App handed over its own scalar fields;
        // keys and members now also enforce their own read gate (#1521).
        if (!ctx.userId || ctx.impersonation) return { items: [], total: 0 };
        where = { deletedAt: null, organizationId: null, ownerUserId: ctx.userId, ...agentClause };
      } else {
        const scope = await resolveOrgScope(ctx, orgRef);
        if (!scope) return { items: [], total: 0 };
        const isPlatformAdmin =
          !!ctx.roles?.includes('ADMIN') || !!ctx.roles?.includes('OWNER');
        const scopedToOrg = scope.scopedOrgId != null;
        memberOrgIdsOfList = scope.memberOrgIds;
        // Admin unscoped reach applies only WITHOUT an orgRef — the active-org
        // selection is a membership concept (cor:api:100:01).
        callerIsPlatformAdmin = isPlatformAdmin;
        if (isPlatformAdmin && !scopedToOrg) {
          // Every live App EXCEPT another user's user-owned App — spec 047
          // strict ownership (a user-owned App is owner-only; an admin sees
          // only their own). "org-owned OR mine" as a flat OR.
          // #2089: plus the user-owned Apps they hold a CURRENT owner-role
          // membership on (by membership, never by the admin bypass).
          const adminClauses: Record<string, unknown>[] = [
            { ownerUserId: null },
            { ownerUserId: ctx.userId ?? '__none__' },
          ];
          // hadron-internal#106 (cor:dmo:050:12): under an agent filter, the owner-role arm only, as `Agent.apps` (a plain
          // member is withheld the install fact, cor:dmo:050:02); without one, a member of any role, as before.
          if (ctx.userId && !ctx.impersonation) {
            adminClauses.push(f.agentRef == null ? userOwnedAppMemberWhere(ctx.userId) : userOwnedAppOwnerMemberWhere(ctx.userId));
          }
          where = { deletedAt: null, OR: adminClauses, ...agentClause };
        } else {
          // Org-scoped view. In the DEFAULT (no orgRef) view, also surface the
          // caller's OWN user-owned Apps (org NULL) so a personal App the caller
          // just created is visible. A specific-org selection excludes them.
          const ownerClauses: Record<string, unknown>[] = [
            { organizationId: { in: scope.memberOrgIds } },
          ];
          // #876: as with agents, the DEFAULT view folded user-owned Apps in,
          // so the leak did not depend on filter.ownedByMe.
          if (!scopedToOrg && ctx.userId && !ctx.impersonation) {
            ownerClauses.push({ ownerUserId: ctx.userId });
            // #2089: user-owned Apps the caller is a member of. In the `where` itself, so count and paging see them.
            // #5761 (R1, cor:dmo:050:04): and an organization's App the caller is a member of, in the organization or not.
            // hadron-internal#106 (cor:dmo:050:02, :12): under an agent filter these arms take the OWNER role only, the audience
            // of `Agent.apps`: a plain member is withheld the install fact, an owner-role member holds the owner's
            // right to it.
            if (f.agentRef == null) {
              ownerClauses.push(userOwnedAppMemberWhere(ctx.userId), orgAppMemberWhere(ctx.userId));
            } else {
              ownerClauses.push(userOwnedAppOwnerMemberWhere(ctx.userId), orgAppOwnerMemberWhere(ctx.userId));
            }
          }
          where = { deletedAt: null, OR: ownerClauses, ...agentClause };
        }
      }
      // hadron-internal#202 (cor:dmo:050:12): a worker session's credential lists only the Apps of its own App's owner, in
      // the `where` so the count and the paging see the bound.
      if (credentialIsNarrowed(ctx)) {
        const reached = ctx.workerCredential?.id ? await sessionCredentialAppWhere(ctx.db, ctx.workerCredential.id) : null;
        if (!reached) return { items: [], total: 0 };
        where = { AND: [where, reached] };
      }
      const [total, items] = await Promise.all([
        ctx.db.app.count({ where }),
        take === 0
          ? Promise.resolve([])
          : ctx.db.app.findMany({
              where,
              include: APP_INCLUDE,
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
              skip,
              take,
            }),
      ]);
      await recordListAppAdmissions(ctx, items, callerIsPlatformAdmin, memberOrgIdsOfList);
      return { items, total };
    },

    app: async (_: unknown, { ref }: { ref: string }, ctx: Context) => {
      // 007-entity-id-or-urn: ref may be ID, bare URN, or prefixed URN.
      // Soft "not found" (return null) preserves existing semantics —
      // resolveAppRef would throw on missing/deleted, so swallow.
      let resolvedId: string;
      try {
        ({ id: resolvedId } = await resolveAppRef(ctx.db, ref));
      } catch (e) {
        // #4893/#2975: only a name-resolution outcome is the soft null; a database fault propagates.
        if (!isAppRefResolutionFailure(e)) throw e;
        return null;
      }
      const app = await ctx.db.app.findUnique({ where: { id: resolvedId }, include: APP_INCLUDE });
      if (!app || app.deletedAt) return null;
      // #473: org MEMBER (or platform ADMIN) — the myApps exposure bar; the
      // pre-473 org-ADMIN gate was stricter than the list a plain member
      // could already read this App through. Admin-only material (keys,
      // decrypted AI config) keeps its own gates (appKeys / resolveAIConfig).
      // #2089: the App-specific read gate (org arms unchanged, plus a current
      // owner-role member of a user-owned App). Children stay gated per field.
      // hadron-internal#110 (cor:api:120:01): an App the caller may not read answers as a missing App does, null, by id and by
      // address alike. Only the gate's denial is that answer; any other failure (a database fault) propagates.
      let admission: Awaited<ReturnType<typeof requireAppRead>>;
      try {
        admission = await requireAppRead(ctx, app);
      } catch (e) {
        if (!isAuthorizationDenial(e)) throw e;
        // #8700 (QAES = a, cor:acl:060:01): a platform admin by the stored role alone opens a person's App as its METADATA
        // record: a marked copy every other field answers nothing on (`metadataOnlyRecord.ts`), and never an admission
        // (#5965), which would open the fields that trust one. Anyone else gets the same null as a missing App.
        if (await platformAdminOpensAppMetadata(ctx, app)) return asMetadataOnlyRecord('App', app);
        return null;
      }
      // #5965: the member-only decision is taken from the statement that admitted the App, and carried on the object this read
      // returns: a fresh shallow copy per resolution, so two aliases or two operations never share a record. Not a role cache.
      return admission ? recordAppAdmission(ctx, { ...app }, admission) : app;
    },

    myApp: async (_: unknown, __: unknown, ctx: Context) => {
      // Returns the App for the current AppKey (ctx.appId set by auth middleware).
      if (!ctx.appId) return null;
      return ctx.db.app.findUnique({
        where: { id: ctx.appId, deletedAt: null },
        include: APP_INCLUDE,
      });
    },

    appKeys: async (_: unknown, { appRef, instruction }: { appRef: string; instruction?: ActInstruction | null }, ctx: Context) => {
      // #1744: inventory is manager-only, including under impersonation.
      return ctx.db.appKey.findMany(await appKeyInventoryScope(ctx, appRef, instruction));
    },

    // #2213 S2: `appKeys` as a page — the same gate, rows and order, with the real total.
    appKeysPage: async (
      _: unknown,
      args: { appRef: string; limit?: number | null; offset?: number | null; after?: string | null; instruction?: ActInstruction | null },
      ctx: Context,
    ) => {
      refuseKeyCursorMisuse(args);
      const { where, orderBy } = await appKeyInventoryScope(ctx, args.appRef, args.instruction);
      const window = keyPageWindow(args, `appKeysPage:${where.appId}`);
      const [total, items] = await ctx.db.$transaction([
        ctx.db.appKey.count({ where }),
        ctx.db.appKey.findMany({ where: { AND: [where, keyBoundary(window)] }, orderBy, take: window.take + 1, skip: window.offset }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return keyPageResult(items, window, total);
    },

    // 025-oauth-for-mcp FR-004: list caller's own user-scoped API keys
    // (active + revoked — deliberate difference from `appKeys` query,
    // which returns active-only for the admin app-key list; this query
    // powers the user's self-service audit log so revoked keys must
    // remain visible). AppKey-resolved callers rejected (no user
    // context).
    //
    // `id desc` tiebreaker on createdAt ties (cuid is monotonic-ish so
    // this is effectively a fingerprint); guarantees deterministic
    // ordering regardless of millisecond ties.
    myUserApiKeys: async (_: unknown, { includeHidden }: { includeHidden?: boolean } = {}, ctx: Context) => {
      return ctx.db.userApiKey.findMany(userApiKeyInventoryScope(ctx, includeHidden));
    },

    // #2213 S2: `myUserApiKeys` as a page — the same refusals, rows and order, with the real total.
    myUserApiKeysPage: async (
      _: unknown,
      args: { includeHidden?: boolean | null; limit?: number | null; offset?: number | null; after?: string | null },
      ctx: Context,
    ) => {
      refuseKeyCursorMisuse(args);
      const { where, orderBy } = userApiKeyInventoryScope(ctx, args.includeHidden);
      const window = keyPageWindow(args, `myUserApiKeysPage:${where.userId}:${args.includeHidden ? 'hidden' : 'visible'}`);
      const [total, items] = await ctx.db.$transaction([
        ctx.db.userApiKey.count({ where }),
        ctx.db.userApiKey.findMany({ where: { AND: [where, keyBoundary(window)] }, orderBy, take: window.take + 1, skip: window.offset }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return keyPageResult(items, window, total);
    },
};
