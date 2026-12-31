/**
 * auth's type resolvers (hadron-server#6153, slice Y): the fields of auth's own types that need more than the default
 * read. Cut out of composition's resolvers.types.ts with no statement changed; the request context is auth's own
 * type (AuthRequest), which core's Context extends.
 *
 * A field of one of these types that points to a module above auth (Organization.memories, User.appMemberships)
 * is not here: the composition adds it to the whole schema, and auth's own endpoint does not have it.
 */
import { userRegistrySuspended } from './userRegistrySuspended.js';
import { GraphQLError, type GraphQLResolveInfo } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { PAGE_ARGS_DEFAULT, pageArgs, pageEnvelope, pageOfField } from '../../../../../shared/api/graphql/pageBounds.js';
import { log } from '../../../../../shared/lib/log/index.js';
import { authNeeds } from '../../../needs.js';
import { requireOrgRole } from '../../../lib/auth/requireOrgRole.js';
import { safeCanonicalUrn } from '../../../../../shared/lib/urnEmit.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { canSeeOrgMemberRole, canSeeUserPersonalFields } from '../../../lib/auth/userVisibility.js';
import { userUrn } from '../../../lib/userHandle.js';
import { agentRowToRef, memoryRowToRef, publicOrgAgentScope, publicOrgMemoryScope } from './publicRefs.js';
import { sharedOrganizations } from './sharedOrganizations.js';
import { isClosedOrganization } from '../../../lib/auth/closedOrganization.js';
import { loadUserOrganizationMemberships } from '../../../lib/auth/userOrganizationMemberships.js';
import { areOrganizationMembershipsWithheld, isKeyOrUserlessCaller } from '../../../lib/auth/userOrganizationMembershipsGate.js';

/**
 * #8815: where a field sits in the response, as the server's own names: the parent type of each field on the way down, then the
 * field itself (`Query > App > Organization.members`). The last frame is this field's own, so its type is the field's parent
 * type, and the field's name follows it after a dot. A response key is an alias the client chose, of any length, so none is
 * logged; list indices are left out, so one door logs one path however many rows it returns. A field frame graphql-js left
 * without a type name logs `?` in its place, so a gap shows rather than shortening the path.
 */
function doorPath(info: GraphQLResolveInfo): string {
  const parentTypes: string[] = [];
  for (let frame: GraphQLResolveInfo['path'] | undefined = info.path; frame; frame = frame.prev) {
    if (typeof frame.key === 'number') continue;
    parentTypes.unshift(frame.typename ?? '?');
  }
  return `${parentTypes.join(' > ')}.${info.fieldName}`;
}

export const authTypeResolvers = {
  // #562: the current request's principal. `principalType`/`appId`/`agentId`
  // resolve from the source object the Query.authContext resolver returns;
  // `user` and `apiKey` are loaded lazily from the ids it threaded so the
  // fields cost nothing when the client doesn't select them. `user` is the
  // full User type, so it inherits the same PII field-gating as `me` (the
  // viewer IS the user here, so name/email are visible to them).
  AuthContext: {
    user: (
      src: { userId: string | null },
      _: unknown,
      ctx: AuthRequest,
    ) => (src.userId ? ctx.db.user.findUnique({ where: { id: src.userId } }) : null),
    apiKey: (
      src: { apiKeyId: string | null },
      _: unknown,
      ctx: AuthRequest,
    ) => (src.apiKeyId ? ctx.db.userApiKey.findUnique({ where: { id: src.apiKeyId } }) : null),
  },
  // #384: a member's org role is itself gated. Visible only to the member
  // themselves, platform admins, and co-members whose own role in that org is
  // ADMIN/OWNER. Withheld (null) otherwise — so a READER/CONTRIBUTOR member
  // can't read everyone else's role off the member list. Other OrgMember
  // fields keep default resolution.
  OrgMember: {
    role: async (
      m: { userId: string; organizationId: string; role: string },
      _: unknown,
      ctx: AuthRequest,
    ) => ((await canSeeOrgMemberRole(ctx, m)) ? m.role : null),
  },
  // amalit-server#9563 (F10): the directory's state words are lowercase in `RootHolder`; the SDL enum is uppercase like every other enum.
  RenameServer: {
    state: (h: { state: string }) => h.state.toUpperCase(),
  },
  User: {
    // amalit-server#8935: from the registry's feed (`users.registry_suspended_at`); a person and a platform admin read it, null for anyone else.
    registrySuspended: userRegistrySuspended,
    organizationMemberships: async (u: { id: string }, _: unknown, ctx: AuthRequest) => {
      // #7504: one decision for the list and its flag (`organizationMembershipsWithheld`, below).
      if (await areOrganizationMembershipsWithheld(ctx, u.id)) return [];
      // #6779: the gate above is per User; the read is shared with the other Users of this request's page.
      return loadUserOrganizationMemberships(ctx, u.id);
    },
    organizationMembershipsWithheld: (u: { id: string }, _: unknown, ctx: AuthRequest) => areOrganizationMembershipsWithheld(ctx, u.id),
    sharedOrganizations: (u: { id: string }, args: { limit?: number | null; offset?: number | null }, ctx: AuthRequest) =>
      sharedOrganizations(u.id, args, ctx),
    // amalit-server#8926: shown to the person themselves only (a profile read by anyone else, or an admin acting as them, gets null).
    renameServer: async (u: { id: string; principalId?: string | null }, _: unknown, ctx: AuthRequest) => {
      // Not while an admin acts as the person: `ctx.userId` is then the person's id (Victor's FIT on #9451).
      if (!ctx.userId || ctx.impersonation || ctx.userId !== u.id || !u.principalId) return null;
      return authNeeds.use('rootHolderServer')(ctx.db, u.principalId);
    },
    // Canonical hrn:user:<handle> URN (spec cor:urn:010:01) — lowercase, and
    // null for a handle-less or not-URN-legal (grandfathered) handle.
    urn: (u: { handle?: string | null }) => userUrn(u.handle),
    // #1522: a readable relation (such as AppMember.user) can carry a User
    // who is not readable through Query.user. Keep identity available, while
    // checking the target User before resolving account and policy data.
    policy: async (u: { id: string; policy?: unknown }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.policy ?? null) : null,
    identityProvider: async (u: { id: string; identityProvider?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.identityProvider ?? null) : null,
    externalId: async (u: { id: string; externalId?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.externalId ?? null) : null,
    externalAppId: async (u: { id: string; externalAppId?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.externalAppId ?? null) : null,
    linkedAt: async (u: { id: string; linkedAt?: Date | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.linkedAt ?? null) : null,
    // #8094 (item 7 of #7702): a worker session's credential acts with no platform role (`carriesNoPlatformRole`), so on the
    // holder's own row it shows the roles the request acts with (`ctx.roles`, `[]` by construction), not the row's.
    roles: async (u: { id: string; roles?: string[] }, _: unknown, ctx: AuthRequest) => {
      if (ctx.workerCredential && u.id === ctx.userId) return ctx.roles ?? [];
      return (await canSeeUserPersonalFields(ctx, u.id)) ? (u.roles ?? []) : [];
    },
    maxReferrals: async (u: { id: string; maxReferrals?: number | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.maxReferrals ?? null) : null,
    // #384: field-level visibility. name/email are PII — withheld (null)
    // from any viewer who isn't the user themselves, a platform admin, or a
    // co-member of one of the user's orgs. Applied here so EVERY surface that
    // returns a User (searchUsers, me, OrgMember.user, MemoryShare.*, the
    // public invitation.sender, …) gets the same guarantee server-side.
    name: async (u: { id: string; name?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.name ?? null) : null,
    email: async (u: { id: string; email?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.email ?? null) : null,
    // #837: provider subject ids, behind the SAME #384 gate as name/email.
    // They are opaque identifiers rather than addresses, but they are still
    // account-linkage data — ungated they let any caller correlate an Amalit
    // account with a Google/Apple identity across services. The stated use
    // case (pre-merge duplicate triage) is a platform admin or the user
    // themselves, both of which this gate admits, so nothing is lost.
    //
    // `externalId` and other account metadata use the #384 gate as of #1522.
    googleId: async (u: { id: string; googleId?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.googleId ?? null) : null,
    appleId: async (u: { id: string; appleId?: string | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.appleId ?? null) : null,
    // #2574 (Holger V28, hrn:node:hadronmemory.com:specs:cor:acl:070:01): the
    // numeric GitHub id sits with name and email behind the SAME #384 gate;
    // only admin duplicate triage uses it. `githubUsername` and `avatarUrl`
    // are identity, so they stay default-resolved for any signed-in viewer
    // and the username stays the public search key of cor:acl:070:02.
    githubId: async (u: { id: string; githubId?: number | null }, _: unknown, ctx: AuthRequest) =>
      (await canSeeUserPersonalFields(ctx, u.id)) ? (u.githubId ?? null) : null,
  },
  Organization: {
    // cor:api:120:03: the organization row is read by the caller the list scopes in; its roster is read by a person. An App key, or
    // a caller with no user id, gets an empty list. The test of the caller kind is shared with `User.organizationMemberships`.
    // The rows are the parent's: preloaded (`ORG_OWN_INCLUDE`), or a function attached after the door's gate passed (the #6779
    // batcher's, `attachOrganizationMembers` on the nested doors, #8588), which GraphQL's default field resolver would have called
    // with these arguments. An organization closed to this caller (cor:acl:110:02 S3) lists nothing. This field never reads a
    // roster of its own: a row that arrives with neither is a door that skipped its gate, and fails loudly rather than reading a
    // roster nobody checked. #8619: the server log names the organization and the field path, so the door can be found; the
    // client's error does not, and neither carries member data. #8815: the path is server type names (`doorPath`), never the
    // response keys, which are aliases the client chose.
    members: (o: { id?: string; members?: unknown }, args: unknown, ctx: AuthRequest, info: GraphQLResolveInfo) => {
      if (isKeyOrUserlessCaller(ctx)) return [];
      if (isClosedOrganization(o)) return [];
      if (typeof o.members === 'function') return o.members(args, ctx, info);
      if (Array.isArray(o.members)) return o.members;
      log.error(
        { event: 'organization.members_without_roster', organizationId: o.id ?? null, path: doorPath(info) },
        'a door returned an organization without its roster',
      );
      throw new Error('Organization.members: this door returned an organization without its roster (#8588).');
    },
    /**
     * #9342 (cor:api:120:04): a page of `members` itself, called for this parent (the roster the door attached, never one read
     * here), in its order (createdAt, then id, already total). An empty roster is an empty page with total 0.
     */
    membersPage: pageOfField('members', (): unknown => authTypeResolvers.Organization.members),
    hasGithubAppPrivateKey: (o: { githubAppPrivateKeyEncrypted?: string | null }) => !!o.githubAppPrivateKeyEncrypted,
    // amalit-server#8926: shown to those who may rename the organization (its admins), through the shared gate; null for anyone else.
    renameServer: async (o: { id?: string; principalId?: string | null }, _: unknown, ctx: AuthRequest) => {
      if (!o.id || !o.principalId) return null;
      try {
        await requireOrgRole(ctx, o.id, 'ADMIN');
      } catch (err) {
        // Only the gate's refusal is "not for you"; a database error is not.
        if (err instanceof GraphQLError) return null;
        throw err;
      }
      return authNeeds.use('rootHolderServer')(ctx.db, o.principalId);
    },
    // 298: Canonicalize URN on read. Converts legacy single-colon hierarchy
    // to canonical spec-021 double-colon form for both legacy and migrated rows.
    urn: (o: { urn?: string | null }) => {
      if (!o.urn) throw new Error('Organization URN is required but not found (partial query?)');
      return safeCanonicalUrn('org', o.urn);
    },
  },
  // cor:acl:080:02 — sanitized public view of a discoverable org. Only the org's
  // PUBLIC footprint is exposed; nothing here traverses to members / private
  // memories / apps / credentials. The parent object is already gated to a
  // discoverable org by Query.publicOrganization.
  PublicOrganization: {
    urn: (o: { urn?: string | null }) => {
      if (!o.urn) throw new Error('Organization URN is required but not found (partial query?)');
      return safeCanonicalUrn('org', o.urn);
    },
    // #3873 (cor:api:120:04): the plain fields are bounded to the default page, superseded by the `...Page` siblings
    // below. Both read through ONE scope per kind, so a page, its total and the plain field cannot disagree about which
    // rows the public gate admits. Order is (name, id): the id tiebreak keeps rows with equal names from skipping or
    // repeating across pages.
    publicMemories: async (o: { id: string }, _: unknown, ctx: AuthRequest) => {
      const rows = await ctx.db.memory.findMany({ ...publicOrgMemoryScope(o.id), take: PAGE_ARGS_DEFAULT });
      return rows.map(memoryRowToRef);
    },
    publicAgents: async (o: { id: string }, _: unknown, ctx: AuthRequest) => {
      const rows = await ctx.db.agent.findMany({ ...publicOrgAgentScope(o.id), take: PAGE_ARGS_DEFAULT });
      return rows.map(agentRowToRef);
    },
    publicMemoriesPage: async (o: { id: string }, args: { limit?: number | null; offset?: number | null }, ctx: AuthRequest) => {
      const { take, skip } = pageArgs(args);
      const scope = publicOrgMemoryScope(o.id);
      const [total, rows] = await ctx.db.$transaction([
        ctx.db.memory.count({ where: scope.where }),
        ctx.db.memory.findMany({ ...scope, take, skip }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return pageEnvelope(rows.map(memoryRowToRef), total, skip);
    },
    publicAgentsPage: async (o: { id: string }, args: { limit?: number | null; offset?: number | null }, ctx: AuthRequest) => {
      const { take, skip } = pageArgs(args);
      const scope = publicOrgAgentScope(o.id);
      const [total, rows] = await ctx.db.$transaction([
        ctx.db.agent.count({ where: scope.where }),
        ctx.db.agent.findMany({ ...scope, take, skip }),
      ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
      return pageEnvelope(rows.map(agentRowToRef), total, skip);
    },
  },
};
