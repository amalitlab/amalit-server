import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { admitRate, admitContactFormRate, admitWaitingListRate } from '../../../lib/rateLimit/index.js';
// orgMutations — extracted from resolvers.ts Mutation (split step 2). No behavior change.
import { GraphQLError } from 'graphql';
import { assertNoReservedJsonKey } from '../../../../../shared/lib/jsonKeyReserved.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { parsePolicyLink } from '@hadron-memory/access-control';
import { resolveOrgRef } from '../../../lib/entityRef/orgRef.js';
import { resolveUserRef, resolveUserRefOrEmail } from '../../../lib/entityRef/userRef.js';
import { requirePersonAsThemselves } from '../../../lib/auth/personAsThemselves.js';
import { requireFreshPortalPerson } from '../../../lib/auth/freshPortalSignIn.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../lib/auth/liveOrgMembership.js';
import { attachOrganizationMembers } from '../../../lib/auth/userOrganizationMemberships.js';
import { AmbiguousUserRefError, UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../../../shared/lib/urn.js';
import {
  normalizeHandle,
  normalizeHandleOrNull,
} from '../../../lib/userHandle.js';
import { mergeUsers } from '../../../controller/operations/mergeUsers.js';
import { isEmailSenderConfigured, sendContactFormMessage } from '../../../auth/email.js';
import {
  beginUserMergeConsent, approveUserMergeConsent, isMergeOrgSupport, mergeConsentRequired, requestedMergePair, requireMergePerson,
} from '../../../lib/userMergeConsent.js';
import {
  deleteUserAccount,
  SoleOrgOwnerError,
  soleOrgOwnerScan,
} from '../../../controller/operations/deleteUser.js';
import { logOwnerLimitChanges, type OwnerLimitChange } from '../../../lib/ownerLimits/changes.js';
import { runAfterCommit } from '../../../lib/runAfterCommit.js';
import { softDeleteOrganizationCore } from '../../../controller/operations/softDeleteOrganization.js';
import { inRegistryMode, reserveGeneratedHandle, reserveRenameClaim, reserveRootClaim, withClaimedRoot, type RootClaim } from '../../../lib/registry/claimedRoot.js';
import { RenameRaced } from '../../../lib/registry/renameRefusals.js';
import { validateOrgRoot } from '../../../lib/org/orgRoot.js';
import { renameOrganizationRootInTx, rethrowOrgUrnTaken } from '../../../lib/org/renameOrganizationRoot.js';
import { renameUserHandleInTx } from '../../../lib/user/renameUserHandle.js';
import { retryOnSerializationFailure } from '../../../../../shared/lib/serializableRetry.js';
import {
  mintPrincipal,
  ensureUserPrincipal,
  RootNameTakenError,
} from '../../../lib/principal/mintPrincipal.js';
import { rethrowRootNameErrors } from '../../../lib/principal/rootNameErrors.js';
import {
  Prisma,
  type Role,
} from '../../../../../generated/prisma/index.js';
import type { AuthRequest, AuthRequestBase } from '../../../lib/auth/authRequest.js';
import { isPlatformAdmin, requireRole, withoutPlatformRole } from '../../../lib/auth/platformRole.js';
import { orgRoleAtLeast } from '../../../lib/auth/orgRole.js';
import { requireOrgRole } from '../../../lib/auth/requireOrgRole.js';
import { managesOrgOnlyByPlatformRole } from '../../../lib/auth/platformRoleAloneOnOrg.js';
import { authorizationDenied } from '../../../lib/auth/authorizationDenied.js';
import { resolveRequiredOrgRef, resolveRequiredUserRef } from './refArgs.js';
import { ORG_OWN_INCLUDE } from './orgInclude.js';
import { withAuthorizedTx } from './authorizedTx.js';
import { AuthoritySnapshotStale } from '../../../lib/auth/authorityAnchors.js';
import { assertIssuerInvitationSnapshotFresh, revokeOrgInvitationsByIssuer } from '../../../lib/auth/revokeOrgInvitations.js';
import { refuseBillingMemberRole, refuseCombinedBillingRole } from '../../../lib/auth/billingRole.js';
import { logUserRolesChanged } from '../../../lib/auth/userRolesChanged.js';
import { unauthenticatedError } from '../../../../../shared/lib/refusals.js';
import { forbiddenError } from '../../../../../shared/lib/refusals.js';
import { assertInviteLimits, inviteExpiresAt, inviteMaxActivations } from '../../../lib/invitationLimits.js';
import { authNeeds } from '../../../needs.js';
import {
  actConfirmationEnabled,
  confirmActOrStage,
  confirmDeletionWithoutPasskey,
  deliverConfirmationRefusal,
  PasskeyNowRequired,
  passkeyStateChanged,
  type ConfirmationContext,
} from '../../../lib/actConfirmation/requests.js';

/** The sole-owner block as the API answers it: every organization that needs another owner first, in one answer. */
function soleOrgOwnerRefusal(error: SoleOrgOwnerError): GraphQLError {
  return new GraphQLError(error.message, {
    extensions: { code: 'SOLE_ORG_OWNER', organizations: error.organizations.map((o) => ({ id: o.id, name: o.name })) },
  });
}

/**
 * #2822 (QIG = A): the `organizations.urn` unique is a second holder of an org root besides the principal pool: an org
 * that never got a principal still holds its root here. Its violation is the same fact as the pool's, "that name is
 * held", so it maps to the same `RootNameTakenError` and so the same `CONFLICT`, byte for byte, whoever holds it.
 */

/** #2871: expected org-member refusals are typed so the boundary does not mask them. */
const orgMemberRefusal = (code: 'CONFLICT' | 'NOT_FOUND', message: string) =>
  new GraphQLError(message, { extensions: { code } });

/**
 * #6857: does `userRef` name the caller? A ref that names nobody, or no one person, is "not me", so that the role gate
 * answers it: a caller below ADMIN learns nothing about which users exist. Any other failure is thrown.
 */
async function namesCaller(db: AuthRequest['db'], userRef: string, userId: string): Promise<boolean> {
  try {
    return (await resolveUserRefOrEmail(db, userRef.trim())).id === userId;
  } catch (e) {
    if (e instanceof UserNotFoundError || e instanceof AmbiguousUserRefError || e instanceof UrnNotQualifiedError) return false;
    throw e;
  }
}

/**
 * #6857 (hrn:node:hadronmemory.com:specs:cor:dmo:040:03, "Who may leave", QAW A; question QPE A): may this caller end
 * their OWN membership whatever their role? Only a person acting as themselves who holds a live membership. A worker
 * session, an impersonation, an App run, a refused or ambiguous binding and a principal with no user do not, and
 * neither does a non-member or an ex-member: each is judged by the role gate, as before. The last-owner guard is the
 * write's, not this gate's.
 */
async function mayLeaveOnOwn(ctx: AuthRequestBase, orgId: string): Promise<boolean> {
  const notInPerson = new Error('not a person acting as themselves');
  let userId: string;
  try {
    userId = await requirePersonAsThemselves(ctx, () => notInPerson);
  } catch (e) {
    if (e === notInPerson) return false;
    throw e;
  }
  const live = await ctx.db.orgMember.findFirst({
    where: { organizationId: orgId, userId, ...LIVE_ORG_MEMBERSHIP },
    select: { id: true },
  });
  return live !== null;
}

/**
 * #7261 (cor:acl:010:01, QLY = A): a platform admin who holds the platform role alone does not let themselves in to an
 * organization, nor change their own role there. Asked before the transaction and again inside it, on the live roles.
 * `userId` is the person the door would admit or re-role; the refusal is the role gate's own answer. Lowering one's own role
 * is refused too, as raising it is: the rule is about touching one's own membership through the platform role, not its direction.
 */
async function refuseSelfAdmissionByPlatformRole(ctx: AuthRequestBase, orgId: string, userId: string | null | undefined): Promise<void> {
  if (userId && userId === ctx.userId && (await managesOrgOnlyByPlatformRole(ctx, orgId))) throw authorizationDenied();
}

/** The gate of `removeOrgMember`, asked before the transaction and again inside it. `self` is the caller's own id when the ref names them. */
async function requireRemovalStanding(ctx: AuthRequestBase, orgId: string, self: string | null): Promise<void> {
  if (self && (await mayLeaveOnOwn(ctx, orgId))) return;
  await requireOrgRole(ctx, orgId, 'ADMIN');
}

/** #2867: acceptInvitation's typed refusals, so the boundary does not mask them. */
const invitationNotFound = () =>
  new GraphQLError('Invitation not found', { extensions: { code: 'NOT_FOUND' } });
const invitationRevoked = () =>
  new GraphQLError('Invitation has been revoked', { extensions: { code: 'BAD_USER_INPUT' } });

export const orgMutations = {
    updateMyProfile: async (
      _: unknown,
      { name, handle, email }: { name?: string; handle?: string | null; email?: string | null },
      ctx: AuthRequest,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      // A handle is the hrn:user:<handle> slug — normalize to lowercase-canonical
      // and validate (#325). `undefined` leaves it unchanged; an illegal handle
      // throws. spec 047: handle is NOT NULL, so it can no longer be cleared —
      // an explicit null/empty is a BAD_USER_INPUT rather than a silent null.
      if (handle !== undefined && (!handle || handle.trim() === '')) {
        throw new GraphQLError('handle is required and cannot be cleared.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      // spec 047: a handle change re-namespaces every user-owned entity URN
      // (`@<old>:…` → `@<new>:…`). Do the User update + the URN propagation in
      // ONE transaction so a handle can never diverge from the URNs that embed
      // it (a half-rename would orphan `@<old>:…` App/Agent/Memory URNs).
      const userId = ctx.userId;
      // amalit-server#8926: in registry mode a handle change is a claim of the new name with the old name's receipt, offered only on the
      // server that holds it. The current handle is read under the lock below, so it is read once more BEFORE the transaction to reserve
      // the new name; the transaction checks that nothing moved in between.
      // #8959: the name to reserve is judged against the stored handle read here (a holder of a `tmp-` handle who sends it back is not
      // renaming); it is judged again under the lock below, against the row as locked, and a change in between that the reservation no longer supports is RenameRaced.
      // One case answers differently: a held `tmp-` name that stopped being the stored one in between (two concurrent requests) is
      // refused under the lock as a new `tmp-` claim (BAD_USER_INPUT, `reserved-word-slug`) before the RenameRaced test. Nothing is
      // written, and no reservation was made for it (at the first read the name was the stored one, so it was no rename). The
      // refusal wins, and a retry then sees the stored name.
      const before = handle !== undefined ? await ctx.db.user.findUnique({ where: { id: userId }, select: { handle: true, principalId: true } }) : null;
      const newHandle = handle !== undefined ? normalizeHandle(handle, before?.handle) : undefined;
      const beforeHandle = normalizeHandleOrNull(before?.handle ?? null);
      return (async () => {
        const claim: RootClaim = newHandle && before && newHandle !== beforeHandle ? await reserveRenameClaim(newHandle, before.principalId) : { name: newHandle ?? '', reservation: null };
        return withClaimedRoot(ctx.db, claim, async (tx) => {
          // Lock the user row FOR UPDATE before reading the current handle, so a
          // concurrent updateMyProfile can't let us read a stale handle and then
          // skip / mis-target the propagation (gemini review, #686 — mirrors the
          // org-rename lock). A plain SELECT would not serialize the two writers.
          const locked = await tx.$queryRaw<{ handle: string | null; principal_id: string | null; email: string | null }[]>`
            SELECT handle, principal_id, email FROM users WHERE id = ${userId} FOR UPDATE
          `;
          if (locked.length === 0) throw unauthenticatedError();
          const current = locked[0];
          // #8959: the handle is judged HERE, against the row read under the lock, so "unchanged" is decided on the stored
          // handle and not on an earlier read: a holder of a `tmp-` handle who sends it back keeps it (cor:urn:010:01), and
          // only the prefix refusal is skipped for it. Every other refusal comes before any write, as before.
          const handleData: { handle?: string } = handle !== undefined ? { handle: normalizeHandle(handle, current.handle) } : {};
          const lockedHandle = handleData.handle;
          // Identity addresses require proof of control. Profile edits cannot
          // establish or replace one; an unchanged form field is a no-op.
          if (email !== undefined && (email?.trim().toLowerCase() || null) !== (current.email?.trim().toLowerCase() || null)) {
            throw new GraphQLError('Email changes require verification and cannot be made through profile updates.', {
              extensions: { code: 'BAD_USER_INPUT' },
            });
          }
          // `normalizeHandleOrNull` on the stored handle is a defensive no-op
          // (already normalized) that also yields the null oldHandle the
          // propagation uses to skip the entry_node_urn rewrites.
          const oldHandle = normalizeHandleOrNull(current.handle);
          const renaming = !!lockedHandle && lockedHandle !== oldHandle;
          // A rename that was not reserved (the handle changed between the read and the lock), or one that moved on meanwhile.
          if (inRegistryMode() && ((renaming && !claim.reservation) || (claim.reservation && (oldHandle !== beforeHandle || (current.principal_id ?? null) !== (before?.principalId ?? null))))) {
            throw new RenameRaced();
          }
          // #692: a handle change mints the NEW root's principal first, tombstones the OLD name, re-points the user and cascades the URNs
          // (`renameUserHandleInTx`, amalit-server#8927: the same operation the open-claims job runs).
          let updated;
          let newPrincipalId: string | null = null;
          if (renaming) {
            const renamed = await renameUserHandleInTx(tx, {
              userId,
              oldHandle,
              oldPrincipalId: current.principal_id,
              newHandle: lockedHandle,
              ...(name !== undefined ? { data: { name } } : {}),
            });
            updated = renamed.user;
            newPrincipalId = renamed.newPrincipalId;
          } else {
            updated = await tx.user.update({
              where: { id: userId },
              data: { ...(name !== undefined ? { name } : {}), ...handleData },
            });
          }
          return { value: updated, minted: renaming && newPrincipalId ? { kind: 'user' as const, userId, principalId: newPrincipalId } : null };
        });
      })().catch(rethrowRootNameErrors);
    },

    updateUserRoles: async (
      _: unknown,
      { userId, roles }: { userId: string; roles: Role[] },
      ctx: AuthRequest,
    ) => {
      requireRole(ctx, 'ADMIN');
      const { user, before } = await withAuthorizedTx(
        ctx,
        [{ kind: 'user', id: userId }],
        async (txCtx) => { requireRole(txCtx, 'ADMIN'); },
        async (tx) => {
          // #5090 BLIND P3-6: a role named twice is stored once.
          const unique = [...new Set(roles)];
          // #5012 ruling 10.1: BILLING stands alone (judged after the gate, before the write).
          refuseCombinedBillingRole(unique);
          // Read under the FOR UPDATE afterLock took, so `before` is the row this write replaces.
          const prior = await tx.user.findUnique({ where: { id: userId }, select: { roles: true } });
          const updated = await tx.user.update({ where: { id: userId }, data: { roles: unique } });
          // #1880 S2b: a platform role taken away can end what the person held through it, in any organization. No outside
          // client: this transaction is READ COMMITTED (set below), so it has no snapshot to compare and needs no second connection.
          if (prior?.roles.some((role) => !unique.includes(role))) await authNeeds.use('personAccessReduced')(tx, null, userId, null);
          return { user: updated, before: prior?.roles ?? [] };
        },
        {
          lockMode: 'exclusive',
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
          afterLock: async (tx) => {
            // The actor's role was already read under FOR SHARE. Upgrade only
            // the target row: upgrading a shared actor row in two unrelated
            // role changes could deadlock the two transactions.
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
          },
        },
      );
      // #5012: after commit, so a rolled-back change logs nothing.
      logUserRolesChanged({ actor: ctx.userId ?? 'unknown', target: userId, before, after: user.roles });
      return user;
    },

    /**
     * amalit-server#8145 (cor:api:010:02 'Who May Call It', Holger's ruling relayed at #8945, option A): either
     * account's holder starts the consent, with no platform role; a platform admin still may, as support; and so may
     * an org ADMIN or OWNER of an org where both accounts are live members (QYH A, `isMergeOrgSupport`). Org
     * administration authorizes nothing else: a one-sided org admin and an org member refuse as an unrelated caller
     * does. Only an unbound person credential starts one: API keys (OAuth ones included), Apps, impersonation and
     * session-bound callers refuse FORBIDDEN, as before.
     *
     * A caller who is no platform admin learns nothing about the refs: a ref that names no live account and a pair
     * the caller may not start refuse with the same FORBIDDEN, before anything is written. A platform admin keeps
     * the ref errors it saw on main.
     *
     * #8292 BLIND P2: such a caller may still name itself and any ref, and a proof against FORBIDDEN tells whether
     * that ref names an account. So every attempt it makes is charged to CREDENTIALS before a ref resolves: a miss
     * costs what a hit costs, and once the budget is spent both answer RATE_LIMITED. What stays is a probe bounded by
     * that budget (and only while the class is ENFORCING), the same bound the sign-in paths carry.
     */
    beginMergeUsersConsent: async (_: unknown, { source, target }: { source: string; target: string }, ctx: AuthRequest) => {
      // #8394: the one gate of the three merge doors (person-only, cor:api:010:02; #8292 BLIND F5).
      const userId = await requireMergePerson(ctx);
      const callerIsPlatformAdmin = isPlatformAdmin(ctx);
      const rateIdentity = ctx.limiterIdentity ?? transportRateIdentity(ctx);
      if (!callerIsPlatformAdmin) await admitRate(ctx.db, 'CREDENTIALS', rateIdentity);
      let s: { id: string }, t: { id: string };
      try {
        [s, t] = await Promise.all([resolveUserRef(ctx.db, source), resolveUserRef(ctx.db, target)]);
      } catch (e) {
        if (callerIsPlatformAdmin || !(e instanceof UserNotFoundError || e instanceof UrnNotQualifiedError || e instanceof UrnParseError ||
          e instanceof AmbiguousUserRefError)) throw e;
        throw forbiddenError();
      }
      if (!callerIsPlatformAdmin && userId !== s.id && userId !== t.id && !(await isMergeOrgSupport(ctx.db, userId, s.id, t.id)))
        throw forbiddenError();
      return beginUserMergeConsent(ctx.db, s.id, t.id, userId, rateIdentity, { charged: !callerIsPlatformAdmin });
    },

    approveMergeUsersConsent: async (_: unknown, { proof, source, target }: { proof: string; source: string; target: string }, ctx: AuthRequest) =>
      approveUserMergeConsent(ctx, proof, source, target),

    /**
     * amalit-server#8145 (cor:api:010:02 'Who May Call It'; Holger, 2026-12-23, QYI A): only whoever started a merge
     * executes it, once both accounts approved, with no platform role (#1642's platform-admin gate is gone). Only an
     * unbound person credential executes, through the shared person gate, as for begin (#8292 BLIND F5).
     *
     * The proof is judged before any ref resolves: a caller who did not start this proof (no proof, an unknown one,
     * or another requester's) is refused MERGE_CONSENT_REQUIRED, the refusal a proof for a different requester always
     * got, and learns nothing about the refs it names. The starter naming a pair that is not the proof's gets the
     * same refusal, whether or not the refs name accounts or name one account twice (#8392: no answer tells two refs
     * outside the proof apart, or carries an account id). `mergeUsers` then re-judges the starter's standing and
     * spends the proof under the account locks.
     */
    mergeUsers: async (
      _: unknown,
      { input }: { input: { source: string; target: string; consentProof?: string } },
      ctx: AuthRequest,
    ) => {
      const userId = await requireMergePerson(ctx); // #8394: the one gate of the three merge doors
      if (!input.consentProof) throw new GraphQLError('Both accounts must consent before merging.', { extensions: { code: 'MERGE_CONSENT_REQUIRED' } });
      const pair = await requestedMergePair(ctx.db, input.consentProof, userId);
      if (!pair) throw mergeConsentRequired();
      let sourceUserId: string, targetUserId: string;
      try {
        [{ id: sourceUserId }, { id: targetUserId }] = await Promise.all([
          resolveUserRef(ctx.db, input.source),
          resolveUserRef(ctx.db, input.target),
        ]);
      } catch (e) {
        if (e instanceof UserNotFoundError || e instanceof UrnNotQualifiedError || e instanceof UrnParseError ||
          e instanceof AmbiguousUserRefError) throw mergeConsentRequired();
        throw e;
      }
      // #8392: the proof's pair is the first thing judged about the resolved refs, so a pair outside it (two refs to one
      // account included) answers as an unknown ref does and carries no id. No proof names a same-account pair
      // (`beginUserMergeConsent` refuses one), so no same-user check is needed here; the operation keeps its own.
      if (sourceUserId !== pair.sourceUserId || targetUserId !== pair.targetUserId) throw mergeConsentRequired();
      return mergeUsers(ctx.db, {
        sourceUserId,
        targetUserId,
        actorUserId: userId,
        consentProof: input.consentProof,
      });
    },

    /**
     * deleteUser — self-serve account deletion (#662; Apple 5.1.1(v)).
     * CRUD-named principal-OR-self delete (conventions:crud-mutation-naming):
     * omitted userRef means "me"; a platform ADMIN/OWNER may name another
     * user. The heavy lifting (org auto-resolve, owned-data erasure, scrub)
     * lives in controller/operations/deleteUser.ts.
     */
    deleteUser: async (
      _: unknown,
      { userRef, reason }: { userRef?: string | null; reason?: string | null },
      ctx: AuthRequest,
    ) => {
      // A user credential is REQUIRED — an App key has no "me" and no
      // platform role axis, so it cannot delete accounts.
      if (!ctx.userId) {
        throw new GraphQLError('deleteUser requires an authenticated user', {
          extensions: { code: 'UNAUTHENTICATED' },
        });
      }
      // hadron-internal#29 (cor:aut:020:03, QXD = A): the FIRST gate, on both paths: a person on a fresh portal sign-in.
      // Judged before the blank ref, the target, SOLE_ORG_OWNER, the cooling-off and staging; the passkey confirmation
      // below stacks second when its switches are on. With them off, the fresh sign-in alone suffices.
      await requireFreshPortalPerson(ctx);
      // #3016 (cor:aut:020:03): only an OMITTED (or null) userRef means "me".
      // A supplied ref that is empty after JS trim ('', spaces, a stray U+FEFF
      // BOM, an empty template variable) names nobody, so it is refused here,
      // before the principal check and before any target resolution. The
      // refusal does not depend on role or on any user row, so it reveals
      // nothing, and it can never fall through to erasing the caller.
      if (userRef != null && !userRef.trim()) {
        throw new GraphQLError('userRef is blank; omit it to delete your own account.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      const forbidden = () =>
        new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
      // NON-throwing boolean principal check FIRST: the owner-or-self shape
      // must resolve the target before it can authorize, so every resolution
      // failure has to collapse into the same FORBIDDEN for non-principals —
      // otherwise NOT_FOUND-vs-FORBIDDEN becomes a user-enumeration oracle
      // (conventions:crud-mutation-naming, the deleteMemoryShare trap).
      const platformAdmin = isPlatformAdmin(ctx);
      let targetUserId: string;
      if (userRef == null) {
        // Omitted target = "me" (the self-service path; needs no role — a
        // platform admin's own admin bit never blocks their own deletion).
        targetUserId = ctx.userId;
      } else {
        try {
          ({ id: targetUserId } = await resolveUserRef(ctx.db, userRef));
        } catch (error) {
          // Non-principals get ONE indistinguishable error whether the named
          // user exists, doesn't exist, or the ref is malformed. Principals
          // get the real resolution error.
          if (!platformAdmin) throw forbidden();
          throw error;
        }
      }
      if (!platformAdmin && targetUserId !== ctx.userId) throw forbidden();
      // #1647 (cor:aut:020:03): erasing ANOTHER user's account takes a reason — trimmed, 1-500 Unicode code points.
      // Judged only AFTER the uniform FORBIDDEN above, so a non-admin never learns anything about reason or target.
      let auditReason: string | undefined;
      if (targetUserId !== ctx.userId) {
        const trimmed = (reason ?? '').trim();
        const length = [...trimmed].length;
        if (length < 1 || length > 500) {
          throw new GraphQLError('A reason of 1-500 characters is required to delete another user.', {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        auditReason = trimmed;
      }
      // #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040, QJR = A): the deletion needs the acting person's passkey
      // confirmation. Judged after every refusal above; the call stages a request and answers with its link, and the
      // completion runs this door again, consuming the confirmation inside the deletion transaction.
      // amalit-server#9719 (Holger, 2026-12-31; hrn:node:hadronmemory.com:specs:cor:aut:020:03): the one exception, a
      // person with no live passkey deleting their own account, is deleted in this call with nothing staged; the deletion
      // transaction judges "no live passkey" again (confirmDeletionWithoutPasskey).
      const terms = { door: 'deleteUser', targetUserId, reason: auditReason ?? null };
      const cctx = ctx as AuthRequest & ConfirmationContext;
      const actorId = ctx.userId;
      const failClosed = () => new GraphQLError('The deletion could not be staged for confirmation.', { extensions: { code: 'INTERNAL_SERVER_ERROR' } });
      const stage = () => withAuthorizedTx(ctx, [{ kind: 'user', id: targetUserId }],
        async (txCtx) => { if (txCtx.userId !== actorId) throw forbidden(); },
        async (tx, txCtx) => {
          // #7225: the sole-owner block is told before any passkey prompt; the deletion judges it again under its locks.
          // Advisory (#7240): this scan runs without the deletion's locks (the target's memberships and their
          // organizations, `runDeletionTxn`), so a membership may change after it; the completion re-runs the deletion,
          // which judges the block again under those locks and refuses SOLE_ORG_OWNER if it appeared since.
          // By design, a caller that is not a person as themselves but may delete this account (an App key, a worker
          // session, a run) is answered SOLE_ORG_OWNER here before confirmActOrStage refuses it
          // PASSKEY_CONFIRMATION_REQUIRED: the gate's off answer is the same refusal, so nothing new is disclosed.
          const { blockers } = await soleOrgOwnerScan(tx, targetUserId);
          if (blockers.length > 0) throw soleOrgOwnerRefusal(new SoleOrgOwnerError(blockers));
          return confirmActOrStage(tx, txCtx, 'ACCOUNT_DELETE', terms);
        });
      let withoutPasskey = false;
      if (actConfirmationEnabled() && !cctx.actConfirmation) {
        const staged = await stage();
        if (staged instanceof GraphQLError) throw staged;
        // #9719: with the gate on and no completion in the context, the gate answers null only for the exception, a
        // person deleting their own account who has no live passkey. Anything else fails closed: it never reaches the
        // deletion below (#7225 BLIND P2-3).
        // amalit-server#9748 (L-F1): this line is more than a repeat of the gate's own target check (mutant M5 survives
        // the tests for that reason). The switches are read twice, here and again inside the gate, so if they are turned
        // off in between, the gate answers null for ANY target, an administrator naming another account included. This
        // line is then the only thing that keeps that call from going on to the deletion with the exception's hook.
        // What it stops would only equal the switches-off behaviour, so it is not a hole; it stays, to keep the
        // exception to oneself.
        // amalit-server#9833: the door reads the switches a third time. Off now, the null is that race: nothing was
        // deleted, staged or audited, and the call, sent again, is judged afresh, so the answer is the retryable
        // PASSKEY_STATE_CHANGED (the own-account path's answer, its meaning unchanged). Still on, nothing explains the
        // null, and the call fails closed with INTERNAL_SERVER_ERROR.
        if (targetUserId !== actorId) throw actConfirmationEnabled() ? failClosed() : passkeyStateChanged();
        withoutPasskey = true;
      }
      const confirm = cctx.actConfirmation
        ? async (tx: Prisma.TransactionClient) => { await confirmActOrStage(tx, cctx, 'ACCOUNT_DELETE', terms); }
        : withoutPasskey ? (tx: Prisma.TransactionClient) => confirmDeletionWithoutPasskey(tx, ctx.db, cctx, terms) : undefined;
      try {
        await deleteUserAccount(ctx.db, {
          targetUserId, actorUserId: ctx.userId, reason: auditReason,
          ...(confirm ? { confirm } : {}),
        });
      } catch (error) {
        if (error instanceof SoleOrgOwnerError) throw soleOrgOwnerRefusal(error);
        // #9719: a passkey appeared before the deletion took its locks; nothing was deleted. Ask for it: stage the
        // confirmation (or refuse a passkey still cooling off) in a transaction of its own, as for any person with one.
        // amalit-server#9748 (B-F6): a re-stage that answers null found no live passkey any more (revoked again in
        // between, or the switches turned off): nothing was deleted or staged. The person's passkeys changed during the
        // call, so the answer is the retryable PASSKEY_STATE_CHANGED, not INTERNAL_SERVER_ERROR; sent again, the call is
        // judged afresh.
        if (error instanceof PasskeyNowRequired) {
          const staged = await stage();
          throw staged instanceof GraphQLError ? staged : passkeyStateChanged();
        }
        throw error;
      }
      return true;
    },

    // ── Organization management ─────────────────────────────────────────

    createOrganization: async (
      _: unknown,
      { name, urn }: { name: string; urn: string },
      ctx: AuthRequest,
    ) => {
      requireRole(ctx, 'READER');
      // #376: store only a bare org slug — a scheme-prefixed / colon-bearing
      // value would later cascade a corrupt `<orgUrn>:` prefix into children.
      // #1733: a bare, legal org root, dotted or not (validateOrgRoot).
      validateOrgRoot(urn);
      // #692: mint the org's principal (cross-kind pool uniqueness) and create
      // the org + owner in ONE transaction, so a name can never be half-claimed.
      // amalit-server#8926: on a server that has joined a registry, the URN SLUG (never the display name) is reserved first and confirmed
      // as the transaction's last statement; on an island this is the transaction as it was.
      const org = await reserveRootClaim(urn)
        .then((claim) => withClaimedRoot(ctx.db, claim, async (tx) => {
          const principal = await mintPrincipal(tx, { kind: 'org', name: urn });
          const created = await tx.organization
            .create({
              data: {
                name,
                urn,
                principalId: principal.id,
                createdBy: ctx.userId ?? ctx.clientId ?? null,
              },
            })
            .catch((err: unknown) => rethrowOrgUrnTaken(err, urn));
          if (ctx.userId) {
            await tx.orgMember.create({
              data: { organizationId: created.id, userId: ctx.userId, role: 'OWNER', canInvite: true, createdBy: ctx.userId },
            });
          }
          return { value: created, minted: { kind: 'org' as const, principalId: principal.id } };
        }))
        .catch(rethrowRootNameErrors);
      return ctx.db.organization.findUniqueOrThrow({ where: { id: org.id }, include: ORG_OWN_INCLUDE });
    },

    updateOrganization: async (
      _: unknown,
      {
        ref: id,
        name,
        urn,
        listedOnMarketplace,
        policy,
      }: { ref: string; name?: string; urn?: string; listedOnMarketplace?: boolean; policy?: unknown },
      ctx: AuthRequest,
    ) => {
      // 007-entity-id-or-urn: id may be ID, bare URN, or prefixed URN.
      const { id: resolvedId } = await resolveOrgRef(ctx.db, id);
      await requireOrgRole(ctx, resolvedId, 'ADMIN');

      // #510: the org-layer action-policy link (cor:acl:040:02). Explicit
      // null clears the link (= no restriction); omitted preserves.
      if (policy !== undefined && policy !== null && parsePolicyLink(policy) == null) {
        throw new GraphQLError('policy must be { allow: string[] } or null.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      assertNoReservedJsonKey({ policy }); // #5733: after the ADMIN gate, before any write

      // #376: reject a malformed org URN BEFORE storing or cascading it.
      // `propagateOrgUrnRename` treats `<orgUrn>:` as an unambiguous prefix
      // boundary on every child URN; a scheme-prefixed / colon-bearing value
      // (e.g. the canonical `hrn:org:<slug>` the read resolver emits) would
      // corrupt every child in the one bulk rewrite. Fail loud here instead.
      // Validate whenever a urn is PROVIDED (incl. an empty string — which a
      // `String` GraphQL arg permits) so malformed input is rejected loudly
      // rather than silently dropped by the `if (!urn)` no-change fast-path;
      // only an omitted / explicit-null urn skips validation.
      // #8959: a root the organization holds is judged against the row read under its lock (below), so an update that
      // leaves a `tmp-` root unchanged is not refused for its prefix. An empty string never reaches that read: refuse it now.
      if (urn === '') validateOrgRoot(urn);

      const data = {
        ...(name ? { name } : {}),
        ...(urn ? { urn } : {}),
        // NOT NULL column: treat an explicit null like an omitted arg (no
        // change) rather than letting Prisma attempt a NULL write (Copilot #688).
        ...(listedOnMarketplace != null ? { listedOnMarketplace } : {}),
        ...(policy !== undefined ? { policy: policy as never } : {}),
      };

      // Fast path: no URN change requested → a plain update.
      if (!urn) {
        return ctx.db.organization
          .update({
            where: { id: resolvedId },
            data,
            include: ORG_OWN_INCLUDE,
          });
      }

      // The org URN is denormalized into the `urn` column of every Memory,
      // Agent and App it owns (baked in at creation as `<orgUrn>::…`). Renaming
      // the org URN must rewrite those child copies too, or they dangle (issue
      // #337) — `propagateOrgUrnRename`. Lock the org row and read its current
      // urn INSIDE the transaction (FOR UPDATE) so a concurrent rename can't make
      // the rewrite source stale, then rewrite the children in the same tx so
      // they commit (or roll back) together.
      // amalit-server#8926: in registry mode a rename of the slug is a claim of the new one with the old name's receipt. The old slug is
      // read under the lock below, so it is read once more BEFORE the transaction to reserve the new name; the transaction checks that
      // nothing moved in between. The display-name path above makes no registry call.
      const before = await ctx.db.organization.findUnique({ where: { id: resolvedId }, select: { urn: true, principalId: true } });
      // #8959: refused here, before any registry call, judged against the stored root; judged again under the lock below.
      validateOrgRoot(urn, before?.urn);
      return (async () => {
        // No reservation when nothing changes name (an update of the same slug, with other settings): no registry call.
        const claim: RootClaim = before && before.urn !== urn ? await reserveRenameClaim(urn, before.principalId) : { name: urn, reservation: null };
        return withClaimedRoot(ctx.db, claim, async (tx: Prisma.TransactionClient) => {
          const [locked] = await tx.$queryRaw<{ urn: string; principal_id: string | null }[]>`
            SELECT urn, principal_id FROM organizations WHERE id = ${resolvedId} FOR UPDATE
          `;
          const oldUrn = locked?.urn;
          // The root is judged under the lock, with the held root passed in; refused before any write of this transaction.
          // As for a handle above: a held `tmp-` root that stopped being the stored one in between is refused here (BAD_USER_INPUT)
          // before the RenameRaced test below; nothing is written, and the refusal wins.
          validateOrgRoot(urn, oldUrn);
          const renaming = !!oldUrn && oldUrn !== urn;
          // A rename that was not reserved (the organization changed between the read and the lock), or one that moved on meanwhile.
          if (inRegistryMode() && ((renaming && !claim.reservation) || (claim.reservation && (locked?.urn !== before?.urn || (locked?.principal_id ?? null) !== (before?.principalId ?? null))))) {
            throw new RenameRaced();
          }
          // #692: a rename mints the NEW root's principal first, tombstones the OLD name, re-points the org and cascades
          // (`renameOrganizationRootInTx`, amalit-server#8927: the same operation the open-claims job runs).
          let updated;
          let newPrincipalId: string | null = null;
          if (renaming) {
            const renamed = await renameOrganizationRootInTx(tx, {
              organizationId: resolvedId,
              oldUrn: oldUrn as string,
              oldPrincipalId: locked?.principal_id ?? null,
              newUrn: urn,
              data,
              include: ORG_OWN_INCLUDE,
              actor: ctx.userId ?? ctx.clientId ?? null,
            });
            updated = renamed.organization;
            newPrincipalId = renamed.newPrincipalId;
          } else {
            updated = await tx.organization.update({ where: { id: resolvedId }, data, include: ORG_OWN_INCLUDE });
          }
          return { value: updated, minted: renaming && newPrincipalId ? { kind: 'org' as const, principalId: newPrincipalId } : null };
        });
      })().catch(rethrowRootNameErrors);
    },

    deleteOrganization: async (_: unknown, { ref }: { ref: string }, ctx: AuthRequest) => {
      requireRole(ctx, 'ADMIN');
      // 007-entity-id-or-urn: ref may be ID, bare URN, or prefixed URN.
      const { id: resolvedId } = await resolveOrgRef(ctx.db, ref);
      // Atomically soft-delete the org and hard-delete its org-scoped secrets
      // (#677) — the ONE org soft-delete cascade, shared with deleteUser's
      // sole-member-org branch (see softDeleteOrganizationCore for the
      // idempotency + secret-sweep rationale).
      const { afterCommit, limitChanges } = await withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: resolvedId }],
        async (txCtx) => { requireRole(txCtx, 'ADMIN'); },
        async (tx) => {
          const limitChanges: OwnerLimitChange[] = [];
          const afterCommit = await softDeleteOrganizationCore(tx, resolvedId, undefined, ctx.userId ?? ctx.clientId ?? null, limitChanges);
          return { afterCommit, limitChanges };
        },
        { lockMode: 'exclusive', allowDeletedOrg: true },
      );
      // #4828: after the commit, once authorization has been judged, ask the Telegram and Slack tools to drop their side.
      runAfterCommit(`deleteOrganization org=${resolvedId}`, [{ name: 'chat tools', run: afterCommit }]);
      logOwnerLimitChanges(ctx.userId ?? ctx.clientId ?? null, limitChanges);
      return true;
    },

    linkGithubApp: async (
      _: unknown,
      { orgRef, installationId }: { orgRef: string; installationId: number },
      ctx: AuthRequest,
    ) => {
      // 007-entity-id-or-urn: orgRef may be ID, bare URN, or prefixed URN.
      const { id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgRef);
      await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
      return ctx.db.organization.update({
        where: { id: resolvedOrgId },
        data: { githubInstallationId: installationId },
        include: ORG_OWN_INCLUDE,
      });
    },

    updateOrgGithubApp: async (
      _: unknown,
      { orgRef, appId, privateKey }: { orgRef: string; appId: string; privateKey: string },
      ctx: AuthRequest,
    ) => {
      // 007-entity-id-or-urn: orgRef may be ID, bare URN, or prefixed URN.
      const { id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgRef);
      await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
      const encrypted = encryptToken(privateKey);
      return ctx.db.organization.update({
        where: { id: resolvedOrgId },
        data: { githubAppId: appId, githubAppPrivateKeyEncrypted: encrypted },
        include: ORG_OWN_INCLUDE,
      });
    },

    unlinkGithubApp: async (
      _: unknown,
      { orgRef }: { orgRef: string },
      ctx: AuthRequest,
    ) => {
      // 007-entity-id-or-urn: orgRef may be ID, bare URN, or prefixed URN.
      const { id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgRef);
      await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
      return ctx.db.organization.update({
        where: { id: resolvedOrgId },
        data: {
          githubInstallationId: null,
          githubAppId: null,
          githubAppPrivateKeyEncrypted: null,
        },
        include: ORG_OWN_INCLUDE,
      });
    },

    // ── User invitations ────────────────────────────────────────────────

    createUserInvitation: async (
      _: unknown,
      {
        orgRef,
        memberRole,
        name,
        email,
        githubUsername,
        maxActivations,
        expiresInDays,
      }: {
        orgRef: string; memberRole: string;
        name?: string; email?: string; githubUsername?: string;
        maxActivations?: number; expiresInDays?: number;
      },
      ctx: AuthRequest,
    ) => {
      // 007-entity-id-or-urn: orgRef may be ID, bare URN, or prefixed URN.
      const { id: resolvedOrgId } = await resolveOrgRef(ctx.db, orgRef);
      const slug = generateId().slice(0, 16);
      const invite = await withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: resolvedOrgId }],
        (txCtx) => requireOrgRole(txCtx, resolvedOrgId, 'ADMIN'),
        async (tx, txCtx) => {
          // cor:dmo:040:03: only an owner (or a platform admin) offers the owner role. Judged first, in the transaction,
          // so a refused caller gets the same answer whatever the other values are.
          if (memberRole === 'OWNER') await requireOrgRole(txCtx, resolvedOrgId, 'OWNER');
          // #2984: judged after the role gate, so a refused caller gets the same answer whatever the values.
          assertInviteLimits({ expiresInDays, maxActivations });
          // #5012: BILLING is a platform role, never an invitation's (judged after the gate, before the write).
          refuseBillingMemberRole(memberRole);
          // #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040): an OWNER offer needs the sender's passkey confirmation,
          // given when the invitation is created. Judged last, before the write; the completed page shows the slug once.
          if (memberRole === 'OWNER') {
            const staged = await confirmActOrStage(tx, txCtx, 'OWNER_GRANT', {
              door: 'createUserInvitation', organizationId: resolvedOrgId, memberRole: 'OWNER',
              name: name ?? null, email: email ?? null, githubUsername: githubUsername ?? null,
              maxActivations: maxActivations ?? null, expiresInDays: expiresInDays ?? null,
            });
            if (staged) return staged;
          }
          return tx.userInvitation.create({
            data: {
              id: generateId(),
              slug,
              senderUserId: ctx.userId ?? null,
              organizationId: resolvedOrgId,
              memberRole: (memberRole as Role) ?? 'READER',
              name: name ?? null,
              email: email ?? null,
              githubUsername: githubUsername ?? null,
              maxActivations: inviteMaxActivations(maxActivations),
              expiresAt: inviteExpiresAt(expiresInDays),
              createdBy: ctx.userId ?? ctx.clientId ?? null,
            },
            include: { sender: true, organization: true, activations: true },
          });
        },
      );
      const created = deliverConfirmationRefusal(invite);
      // #8588: the caller passed this organization's ADMIN gate above, so its roster is theirs to read; attached, read only if selected.
      return {
        ...created,
        organization: created.organization && attachOrganizationMembers(ctx, created.organization),
        activationCount: created.activations.length,
      };
    },

    inviteUser: async (
      _: unknown,
      { name, email, githubUsername, maxActivations, expiresInDays }: {
        name?: string; email?: string; githubUsername?: string;
        maxActivations?: number; expiresInDays?: number;
      },
      ctx: AuthRequest,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      assertInviteLimits({ expiresInDays, maxActivations }); // #2984
      const slug = generateId().slice(0, 16);
      const invite = await ctx.db.userInvitation.create({
        data: {
          id: generateId(),
          slug,
          senderUserId: ctx.userId,
          organizationId: null,
          memberRole: 'READER',
          name: name ?? null,
          email: email ?? null,
          githubUsername: githubUsername ?? null,
          maxActivations: inviteMaxActivations(maxActivations),
          expiresAt: inviteExpiresAt(expiresInDays),
          createdBy: ctx.userId,
        },
        include: { sender: true, organization: true, activations: true },
      });
      return { ...invite, activationCount: invite.activations.length };
    },

    acceptInvitation: async (
      _: unknown,
      { slug }: { slug: string },
      ctx: AuthRequest,
    ) => {
      if (!ctx.userId) {
        throw new GraphQLError('You must be signed in to accept an invitation', {
          extensions: { code: 'UNAUTHENTICATED' },
        });
      }

      // Resolve only the anchor shape outside the transaction. The invitation
      // and activation decisions are re-read after its row lock below.
      const candidate = await ctx.db.userInvitation.findUnique({
        where: { slug }, select: { id: true, organizationId: true, senderUserId: true },
      });
      if (!candidate) throw invitationNotFound();
      return withAuthorizedTx(
        ctx,
        [
          ...(candidate.organizationId ? [{ kind: 'org' as const, id: candidate.organizationId }] : []),
          ...(candidate.senderUserId ? [{ kind: 'user' as const, id: candidate.senderUserId }] : []),
        ],
        async () => {},
        async (tx, txCtx) => {
          const invite = await tx.userInvitation.findUnique({
            where: { id: candidate.id }, include: { activations: true },
          });
          if (!invite || invite.deletedAt || invite.organizationId !== candidate.organizationId ||
              invite.senderUserId !== candidate.senderUserId) {
            throw invitationNotFound();
          }
          if (invite.expiresAt && invite.expiresAt < new Date()) throw new GraphQLError('Invitation has expired', { extensions: { code: 'BAD_USER_INPUT' } });
          if (invite.maxActivations && invite.activations.length >= invite.maxActivations) {
            throw new GraphQLError('Invitation has reached its maximum number of uses', {
              extensions: { code: 'CONFLICT' },
            });
          }
          if (invite.activations.some((a) => a.userId === ctx.userId)) {
            throw new GraphQLError('You have already accepted this invitation', {
              extensions: { code: 'CONFLICT' },
            });
          }
          if (invite.organizationId && invite.senderUserId) {
            const issuer = await tx.user.findFirst({
              where: { id: invite.senderUserId, deletedAt: null }, select: { roles: true },
            });
            if (!issuer) throw invitationRevoked();
            try {
              await requireOrgRole({
                ...txCtx, userId: invite.senderUserId, roles: issuer.roles,
                apiKeyId: undefined, appId: undefined, clientId: undefined,
                impersonation: undefined,
                // cor:dmo:040:03: an OWNER offer stands only while its issuer is still an owner (or a platform admin).
              }, invite.organizationId, invite.memberRole === 'OWNER' ? 'OWNER' : 'ADMIN');
            } catch (error) {
              if (error instanceof GraphQLError && error.extensions.code === 'FORBIDDEN') {
                throw invitationRevoked();
              }
              throw error;
            }
          }

          // #7261 (cor:acl:010:01): a platform admin does not let themselves in by accepting the invitation they issued.
          if (invite.organizationId && invite.senderUserId === ctx.userId) {
            await refuseSelfAdmissionByPlatformRole(txCtx, invite.organizationId, ctx.userId);
          }

          await tx.userInvitationActivation.create({
            data: {
              id: generateId(), invitationId: invite.id, userId: ctx.userId!, createdBy: ctx.userId,
            },
          });
          // A tombstoned composite membership is reactivated, with every
          // revoked capability cleared. A live membership remains a no-op.
          if (invite.organizationId) {
            const existing = await tx.orgMember.findUnique({
              where: { organizationId_userId: { organizationId: invite.organizationId, userId: ctx.userId! } },
            });
            if (!existing) {
              await tx.orgMember.create({
                data: {
                  id: generateId(), organizationId: invite.organizationId, userId: ctx.userId!,
                  role: invite.memberRole as Role, createdBy: ctx.userId,
                },
              });
            } else if (existing.deletedAt) {
              await tx.orgMember.update({
                where: { organizationId_userId: { organizationId: invite.organizationId, userId: ctx.userId! } },
                data: {
                  deletedAt: null, deletedBy: null, role: invite.memberRole as Role,
                  canInvite: false, updatedBy: ctx.userId,
                },
              });
            }
          }
          return true;
        },
        {
          afterLock: async (tx) => {
            await tx.$queryRaw`SELECT id FROM user_invitations WHERE id = ${candidate.id} FOR UPDATE`;
            if (candidate.organizationId) {
              await tx.$queryRaw`
                SELECT id FROM org_members
                WHERE organization_id = ${candidate.organizationId} AND user_id = ${ctx.userId} FOR UPDATE`;
            }
          },
        },
      );
    },

    // ── Organization membership ─────────────────────────────────────────

    addOrgMember: async (
      _: unknown,
      {
        orgRef,
        userRef,
        role,
      }: {
        orgRef: string;
        userRef: string;
        role: string;
      },
      ctx: AuthRequest,
    ) => {
      // #764 (was 007-entity-id-or-urn): orgRef/userRef accept id / URN / (org)
      // handle / (user) email. Resolve the org + admin-gate FIRST, then resolve
      // the user (auth before revealing user existence).
      const resolvedOrgId = await resolveRequiredOrgRef(ctx.db, orgRef);
      await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
      const resolvedUserId = await resolveRequiredUserRef(ctx.db, userRef);
      await refuseSelfAdmissionByPlatformRole(ctx, resolvedOrgId, resolvedUserId);
      return deliverConfirmationRefusal(await withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: resolvedOrgId }, { kind: 'user', id: resolvedUserId }],
        async (txCtx) => {
          await requireOrgRole(txCtx, resolvedOrgId, 'ADMIN');
          await refuseSelfAdmissionByPlatformRole(txCtx, resolvedOrgId, resolvedUserId); // #7261, on the live roles
        },
        async (tx, txCtx) => {
          // cor:dmo:040:03: only an owner (or a platform admin) gives the owner role.
          if (role === 'OWNER') await requireOrgRole(txCtx, resolvedOrgId, 'OWNER');
          // #5012: BILLING is a platform role, never a member's (judged after the gate, before the write).
          refuseBillingMemberRole(role);
          // Membership revocation is a soft delete, so the composite (org,
          // user) PK may hold a tombstone. Reactivate it rather than insert a
          // duplicate, but never let the pre-transaction read decide this.
          const existing = await tx.orgMember.findUnique({
            where: { organizationId_userId: { organizationId: resolvedOrgId, userId: resolvedUserId } },
          });
          if (existing && !existing.deletedAt) {
            throw orgMemberRefusal('CONFLICT', 'User is already a member of this organization');
          }
          // #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040): giving the OWNER role needs the acting person's passkey
          // confirmation. Judged after every refusal above, before the write.
          if (role === 'OWNER') {
            const staged = await confirmActOrStage(tx, txCtx, 'OWNER_GRANT', {
              door: 'addOrgMember', organizationId: resolvedOrgId, userId: resolvedUserId, role: 'OWNER',
            });
            if (staged) return staged;
          }
          if (existing) {
            return tx.orgMember.update({
              where: { organizationId_userId: { organizationId: resolvedOrgId, userId: resolvedUserId } },
              data: {
                deletedAt: null,
                deletedBy: null,
                role: role as Role,
                // Revocation clears ALL membership capabilities.
                canInvite: false,
                updatedBy: ctx.userId ?? ctx.clientId ?? null,
              },
              include: { user: true },
            });
          }
          return tx.orgMember.create({
            data: { id: generateId(), organizationId: resolvedOrgId, userId: resolvedUserId, role: role as Role, createdBy: ctx.userId ?? ctx.clientId ?? null },
            include: { user: true },
          });
        },
        { afterLock: async (tx) => {
          await tx.$queryRaw`SELECT id FROM org_members WHERE organization_id = ${resolvedOrgId} AND user_id = ${resolvedUserId} FOR UPDATE`;
        } },
      ));
    },

    updateOrgMember: async (
      _: unknown,
      {
        orgRef,
        userRef,
        role,
      }: {
        orgRef: string;
        userRef: string;
        role: string;
      },
      ctx: AuthRequest,
    ) => {
      // #764: orgRef/userRef accept id / URN / (org) handle / (user) email.
      const resolvedOrgId = await resolveRequiredOrgRef(ctx.db, orgRef);
      await requireOrgRole(ctx, resolvedOrgId, 'ADMIN');
      const resolvedUserId = await resolveRequiredUserRef(ctx.db, userRef);
      await refuseSelfAdmissionByPlatformRole(ctx, resolvedOrgId, resolvedUserId);
      // #1544: the last-owner guard is count-then-act, so the read, the count
      // and the write share ONE SERIALIZABLE transaction. Two admins demoting
      // (or removing) the org's two owners at once would otherwise each count
      // two and both commit, leaving zero owners. Every writer that can lower
      // the owner count is SERIALIZABLE (removeOrgMember, deleteUser), so
      // Postgres aborts one side and the retry re-decides on the winner's
      // committed state (conventions:count-then-act-serializable-txn).
      let existingRole: Role | null = null;
      return deliverConfirmationRefusal(await retryOnSerializationFailure(() => withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: resolvedOrgId }, { kind: 'user', id: resolvedUserId }],
        async (txCtx) => {
          await requireOrgRole(txCtx, resolvedOrgId, 'ADMIN');
          await refuseSelfAdmissionByPlatformRole(txCtx, resolvedOrgId, resolvedUserId); // #7261, on the live roles
        },
        async (tx, txCtx) => {
        // cor:dmo:040:03: giving the owner role, or changing an owner's, takes an owner (or a platform admin). Judged on the
        // caller's live role, before the typed miss and the last-owner guard, so the refusal does not depend on the target.
        // #7261 (cor:acl:010:01, QLY A): a caller changing their OWN role is judged as the person they are, not through the
        // platform role: their own change to or from OWNER is judged on their organization role alone, so an ADMIN cannot raise
        // themselves to OWNER and an OWNER may step down, unless they are the last owner (the guard below).
        if (role === 'OWNER' || existingRole === 'OWNER') {
          await requireOrgRole(resolvedUserId === ctx.userId ? withoutPlatformRole(txCtx) : txCtx, resolvedOrgId, 'OWNER');
        }
        // #5012: BILLING is a platform role, never a member's (judged after the gate, before any write).
        refuseBillingMemberRole(role);
        // The typed miss comes only after the in-transaction authorize that
        // runs before this write: a caller revoked before or while queued must
        // get FORBIDDEN (or 40001), never learn the target is absent (#2871).
        if (!existingRole) throw orgMemberRefusal('NOT_FOUND', 'User is not a member of this organization');
        // #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040): giving the OWNER role to someone who is not one needs the
        // acting person's passkey confirmation. Judged after the gates and the typed miss, before any write; the role the
        // member had is part of the terms, so a change of it before completion makes the request stale.
        if (role === 'OWNER' && existingRole !== 'OWNER') {
          const staged = await confirmActOrStage(tx, txCtx, 'OWNER_GRANT', {
            door: 'updateOrgMember', organizationId: resolvedOrgId, userId: resolvedUserId, role: 'OWNER', fromRole: existingRole,
          });
          if (staged) return staged;
        }
        // Demoting the last LIVE owner would leave the org unmanageable — same
        // invariant removeOrgMember enforces (PR-480 Gemini review; the gap
        // predates the lifecycle change but this is its home).
        if (existingRole === 'OWNER' && role !== 'OWNER') {
          const owners = await tx.orgMember.count({
            where: { organizationId: resolvedOrgId, role: 'OWNER', deletedAt: null },
          });
          if (owners <= 1) {
            throw orgMemberRefusal('CONFLICT', 'Cannot demote the last owner of an organization');
          }
        }
        if ((existingRole === 'OWNER' || existingRole === 'ADMIN') &&
            role !== 'OWNER' && role !== 'ADMIN') {
          await assertIssuerInvitationSnapshotFresh(tx, ctx.db, resolvedOrgId, resolvedUserId);
          await revokeOrgInvitationsByIssuer(
            tx, resolvedOrgId, resolvedUserId, ctx.userId ?? ctx.clientId ?? null,
          );
        }
        const updated = await tx.orgMember.update({
          where: { organizationId_userId: { organizationId: resolvedOrgId, userId: resolvedUserId } },
          data: { role: role as Role },
          include: { user: true },
        });
        // #1880 S2b: asked unless the new role covers the old one. BILLING has no rank to compare with, so it is asked.
        if (existingRole === 'BILLING' || !orgRoleAtLeast(role, existingRole)) await authNeeds.use('personAccessReduced')(tx, ctx.db, resolvedUserId, resolvedOrgId);
        return updated;
        },
        {
          afterLock: async (tx) => {
            // The authority anchor is held before these row locks. Under
            // SERIALIZABLE the actor's locking read forces 40001 if a revoke
            // committed while this transaction waited on the anchor.
            const rows = await tx.$queryRaw<Array<{ role: Role }>>`
              SELECT role FROM org_members
              WHERE organization_id = ${resolvedOrgId} AND user_id = ${resolvedUserId}
                AND deleted_at IS NULL FOR UPDATE`;
            const fresh = await ctx.db.$queryRaw<Array<{ role: Role }>>`
              SELECT role FROM org_members
              WHERE organization_id = ${resolvedOrgId} AND user_id = ${resolvedUserId}
                AND deleted_at IS NULL`;
            if (Boolean(rows[0]) !== Boolean(fresh[0])) throw new AuthoritySnapshotStale();
            existingRole = rows[0]?.role ?? null;
            if (ctx.userId) {
              await tx.$queryRaw`
                SELECT id FROM org_members
                WHERE organization_id = ${resolvedOrgId} AND user_id = ${ctx.userId}
                  AND deleted_at IS NULL FOR SHARE`;
            }
          },
          lockMode: 'exclusive',
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      )));
    },

    removeOrgMember: async (
      _: unknown,
      {
        orgRef,
        userRef,
      }: {
        orgRef: string;
        userRef: string;
      },
      ctx: AuthRequest,
    ) => {
      // #764: orgRef/userRef accept id / URN / (org) handle / (user) email.
      const resolvedOrgId = await resolveRequiredOrgRef(ctx.db, orgRef);
      // #6857: ending one's own membership needs no role; removing anyone else needs ADMIN. When the ref names the
      // caller, the target IS the caller's id, never a second read of the ref.
      const self = ctx.userId && (await namesCaller(ctx.db, userRef, ctx.userId)) ? ctx.userId : null;
      await requireRemovalStanding(ctx, resolvedOrgId, self);
      const resolvedUserId = self ?? (await resolveRequiredUserRef(ctx.db, userRef));
      // #1544: one SERIALIZABLE transaction for the read, the last-owner count
      // and the revocation, for the reason updateOrgMember gives above.
      await retryOnSerializationFailure(() => withAuthorizedTx(
        ctx,
        [{ kind: 'org', id: resolvedOrgId }, { kind: 'user', id: resolvedUserId }],
        (txCtx) => requireRemovalStanding(txCtx, resolvedOrgId, self),
        async (tx, txCtx) => {
        const member = await tx.orgMember.findUnique({
          where: { organizationId_userId: { organizationId: resolvedOrgId, userId: resolvedUserId } },
        });
        // cor:dmo:040:03: removing an owner takes an owner (or a platform admin); a revoked ex-owner row reads the same.
        if (member?.role === 'OWNER') await requireOrgRole(txCtx, resolvedOrgId, 'OWNER');
        // A user who never held a row is not a member (#2871); a revoked row is
        // the idempotent case below.
        if (!member) throw orgMemberRefusal('NOT_FOUND', 'User is not a member of this organization');
        // Already revoked → idempotent success. Checked BEFORE the last-owner
        // guard: a revoked ex-OWNER isn't in the live owners count, so the
        // guard would otherwise mis-fire "last owner" on a no-op re-removal.
        if (member.deletedAt) return;
        // Cannot remove the last LIVE owner (revoked owners don't count — and
        // this implicitly protects personal workspaces, whose user is the sole
        // OWNER of their personal org).
        if (member.role === 'OWNER') {
          const owners = await tx.orgMember.count({
            where: { organizationId: resolvedOrgId, role: 'OWNER', deletedAt: null },
          });
          if (owners <= 1) {
            throw orgMemberRefusal('CONFLICT', 'Cannot remove the last owner of an organization');
          }
        }
        await assertIssuerInvitationSnapshotFresh(tx, ctx.db, resolvedOrgId, resolvedUserId);
        // Revocation is a SOFT delete (OrgMember carries the audit tuple; the
        // platform hard-deletes only pure join rows — cor:dmo:010:04). Every
        // read/auth gate filters deletedAt, and rejoin reactivates the row via
        // addOrgMember / invitation acceptance, so history is preserved without
        // ever authorizing a revoked member.
        await tx.orgMember.update({
          where: { organizationId_userId: { organizationId: resolvedOrgId, userId: resolvedUserId } },
          data: { deletedAt: new Date(), deletedBy: ctx.userId ?? ctx.clientId ?? null },
        });
        await revokeOrgInvitationsByIssuer(
          tx, resolvedOrgId, resolvedUserId, ctx.userId ?? ctx.clientId ?? null,
        );
        // #1880 S2b: before the grants, whose row locks are this transaction's last.
        await authNeeds.use('personAccessReduced')(tx, ctx.db, resolvedUserId, resolvedOrgId);
        // #4171 (Holger ruling A, epic #1975): leaving the organization ends the person's grants in this organization's Apps, in
        // this transaction, AFTER the membership soft delete (the SQL guard admits the stamp only on proof the person is no longer
        // a live member). Not in the already-removed early return above; a rejoin revives nothing.
        // #4180: the cause tells leaving (the person removed themselves) from being removed by an administrator: `left`
        // (recorded ORG_LEFT) is any member leaving (#6857) or an administrator removing their own membership. The comparison
        // is on ctx.userId, the acting person: a worker session acts as its holder, so an ADMIN holder removing themselves
        // through their worker is `left`; an App-key caller has no userId and is always `removed`
        // (recorded ORG_REMOVED). #6153: the grants are `platform`'s, so the door asks through `auth`'s register (`needs.ts`).
        await authNeeds.use('endDepartedMemberGrants')(tx, resolvedOrgId, resolvedUserId, ctx.userId === resolvedUserId ? 'left' : 'removed');
        },
        {
          lockMode: 'exclusive',
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          afterLock: async (tx) => {
            const rows = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT id FROM org_members
              WHERE organization_id = ${resolvedOrgId} AND user_id = ${resolvedUserId} FOR UPDATE`;
            const fresh = await ctx.db.$queryRaw<Array<{ id: string }>>`
              SELECT id FROM org_members
              WHERE organization_id = ${resolvedOrgId} AND user_id = ${resolvedUserId}`;
            if (Boolean(rows[0]) !== Boolean(fresh[0])) throw new AuthoritySnapshotStale();
            if (ctx.userId) {
              await tx.$queryRaw`
                SELECT id FROM org_members
                WHERE organization_id = ${resolvedOrgId} AND user_id = ${ctx.userId}
                  AND deleted_at IS NULL FOR SHARE`;
            }
          },
        },
      ));
      return true;
    },

    // ── Memory management ────────────────────────────────────────────────

    joinWaitingList: async (
      _: unknown,
      { email, requestedFeatures }: { email: string; requestedFeatures?: string },
      ctx: AuthRequest,
    ) => {
      await admitWaitingListRate(ctx.db, ctx.limiterIdentity);
      const address = email.trim().toLowerCase();
      // A repeated address adds no row and the answer is the same, also for simultaneous calls (#9648): the unique index on
      // `email` decides, and the insert that loses it (ON CONFLICT DO NOTHING) adds nothing.
      await ctx.db.waitingListItem.createMany({
        data: [{ email: address, requestedFeatures: requestedFeatures ?? null }],
        skipDuplicates: true,
      });
      return true;
    },

    sendContactMessage: async (
      _: unknown,
      { name, email, message }: { name: string; email: string; message: string },
      ctx: AuthRequest,
    ) => {
      const contactEmail = process.env.CONTACT_EMAIL?.trim();
      if (!isEmailSenderConfigured() || !contactEmail) throw new Error('Email service not configured');
      // #7110 (Joran, #7153): through the shared sender, so a message the provider refuses is an error, not `true`.
      await admitContactFormRate(ctx.db, ctx.limiterIdentity);
      await sendContactFormMessage(contactEmail, { name, email, message });
      return true;
    },

    // ── Chat API ────────────────────────────────────────────────────────

    createAppUser: async (
      _: unknown,
      { externalId, handle, name, email }: { externalId: string; handle?: string; name?: string; email?: string },
      ctx: AuthRequest,
    ) => {
      if (!ctx.appId) throw forbiddenError('Forbidden: App Key required');
      const app = await ctx.db.app.findUniqueOrThrow({ where: { id: ctx.appId } });
      if (app.createUserPermission === 'DENY') {
        throw forbiddenError('Forbidden: this app cannot create users');
      }
      // App-provided profile data cannot establish a verified identity.
      if (email?.trim()) {
        throw new GraphQLError('Email cannot be established through App user provisioning.', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      // Idempotent: return existing user if already created under this app
      const existing = await ctx.db.user.findFirst({
        where: { externalAppId: ctx.appId, externalId, deletedAt: null },
      });
      if (existing) return existing;

      // Handle is NOT NULL (spec 047). Honor an explicit, legal app-supplied
      // handle; otherwise assign a RANDOM one. App end-users are addressed by
      // (externalAppId, externalId), not by handle, and aren't the `@handle`
      // owner persona — so we deliberately do NOT seed from name/email/externalId
      // (that would leak app-internal PII into a global handle). The seed is
      // gated through normalizeHandleOrNull so an illegal value (a name, an
      // email) normalizes to null → bare random, never sanitized into a handle.
      // amalit-server#8925 (S3c): the name is reserved at the registry as well (a supplied handle the registry holds falls back to a
      // random one, exactly as a local collision does), and the transaction confirms it as its last statement. On an island both are no-ops.
      // App users are claimed as they are: the supplied handle or the generated one, never a temporary handle (P-26).
      const seeds = [normalizeHandleOrNull(handle)];
      return reserveGeneratedHandle(ctx.db, { seeds })
        // #692: create the app-user + mint its pool principal in one transaction.
        .then((claim) =>
          withClaimedRoot(
            ctx.db,
            claim,
            async (tx, claimed) => {
              const user = await tx.user.create({
                data: {
                  externalAppId: ctx.appId,
                  externalId,
                  identityProvider: 'APP',
                  handle: claimed.name,
                  name: name ?? null,
                  createdBy: ctx.appId,
                },
              });
              const principalId = await ensureUserPrincipal(tx, user);
              return { value: user, minted: principalId ? { kind: 'user' as const, userId: user.id, principalId } : null };
            },
            { regenerate: () => reserveGeneratedHandle(ctx.db, { seeds }) },
          ),
        )
        .catch(rethrowRootNameErrors);
    },

};
