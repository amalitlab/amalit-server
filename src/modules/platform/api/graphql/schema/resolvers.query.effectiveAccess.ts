/**
 * #6153: `Query.effectiveAccess`, moved verbatim out of `auth`'s org and user query map. It answers what a principal
 * may do with a memory, a node, an App or an Agent, so it needs `core` and `platform`; `auth` is to import nothing
 * from above. `composition` spreads this map directly after `orgQueries`.
 */
import { type Context, type MemoryRecordReadBatch, canOpenMemoryRecordById, isMemoryReadableCached, requireAppRead } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { callerCanAudit, computeEffectiveAccess, createEffectiveAccessMemo, credentialReachesAuditedResource, resolveResource as resolveAccessResource, type EffectiveAccessMemo, type ResolvedResource, type Subject } from '../../../lib/auth/effectiveAccess.js';
import { parseUrnInput } from '../../../../../shared/lib/urn.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { resolveNodeRef } from '../../../../core/lib/entityRef/nodeRef.js';
import { resolveOrgRef } from '../../../../auth/lib/entityRef/orgRef.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { thresholdRoles } from '../../../../auth/lib/auth/billingRole.js';
import { agentQueries } from './resolvers.query.agent.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { orgQueries } from '../../../../auth/api/graphql/schema/resolvers.query.org.js';
import { admitOperationRate } from '../../../../auth/lib/rateLimit/index.js';
import { transportRateIdentity } from '../../../../auth/lib/rateLimit/identity.js';
import { platformAdminActsOnUserOwnedMemory } from '../../../../core/lib/auth/platformAdminMemoryActs.js';

/**
 * May this caller OPEN the resolved resource? (`cor:acl:060:01`, amended
 * 2026-09-26; #1381.) A resource the caller cannot open answers the audit's
 * `NOT_FOUND` exactly as an unresolvable reference does.
 *
 * Answered by each kind's OWN read gate, never a copy of it:
 *  - memory → the record gate (`cor:api:140:03`: a caller who can open the
 *    record already knows the memory exists);
 *  - node → the node-content gate of its memory, the line `Query.node` draws;
 *  - every other kind → that kind's find-one query (`agent(ref:)`, …), or for
 *    an App the gate `app(ref:)` applies once resolved. `null`, or an ordinary
 *    authorization denial, means "cannot open"; any other error propagates.
 *
 * Deliberately NOT the audit's own `canRead`: that reports grants, and a
 * resource can be openable without one (a PUBLIC agent, for instance).
 */
async function callerCanOpenResource(ctx: Context, resolved: ResolvedResource, recordBatch?: MemoryRecordReadBatch): Promise<boolean> {
  // hadron-internal#191: a worker session's credential opens nothing of another owner than its own App's.
  if (ctx.workerCredential && !(await credentialReachesAuditedResource(ctx.db, ctx.workerCredential.id, resolved))) return false;
  // #8600: a list shares the record gate's per-caller snapshot across its memories (`recordBatch`); a point read passes none.
  if (resolved.kind === 'memory') return canOpenMemoryRecordById(ctx, resolved.memory.id, recordBatch);
  if (resolved.kind === 'node') return isMemoryReadableCached(ctx, resolved.memory.id);
  const findOne = async (): Promise<unknown> => {
    switch (resolved.kind) {
      case 'app':
        // The App query's OWN gate, applied to the already-resolved (live) App
        // — not the query itself, whose resolution step swallows EVERY error
        // into null and would turn an outage into "not found" (@codex /
        // @copilot, PR #1383).
        await requireAppRead(ctx, resolved.app);
        return resolved.app;
      case 'agent':
        return agentQueries.agent(null as never, { ref: resolved.agent.id }, ctx);
      case 'aiServiceConfig':
        return agentQueries.aiServiceConfig(null as never, { ref: resolved.config.id }, ctx);
      case 'organization':
        return orgQueries.organization(null as never, { ref: resolved.org.id }, ctx);
      case 'user':
        return orgQueries.user(null as never, { ref: resolved.user.id }, ctx);
    }
  };
  try {
    return (await findOne()) != null;
  } catch (error) {
    if (isAuthorizationDenial(error)) return false;
    throw error;
  }
}

/**
 * The one answer for a resource that is absent AND for one the caller may not
 * open (#374, Holger's ruling QJG = A; cor:acl:060:01, cor:api:140:03). Both
 * throws go through here so the message and `extensions` can never drift
 * apart: a marker that told them apart would be an existence oracle.
 * `subject` says which INPUT missed ('user' | 'resource'); the code stays
 * `NOT_FOUND`.
 */
function resourceNotFound(): GraphQLError {
  return new GraphQLError('Resource not found', { extensions: { code: 'NOT_FOUND', subject: 'resource' } });
}

/**
 * #8701's scope (the gate): a person's knowledge or group memory. An App or system memory a person owns stays `NOT_FOUND`.
 * Personal and private memories and chat holdings are refused twice: by this set and again by the predicate.
 */
const SELF_AUDIT_ADMIN_CLASSES: ReadonlySet<string> = new Set(['knowledge', 'group']);

/**
 * #8701 (#1734 acceptance 7; hrn:node:hadronmemory.com:specs:cor:acl:010:01 R2): is this a platform ADMIN or OWNER asking
 * about THEMSELVES on a person's knowledge or group memory, by the platform role alone? Such a caller cannot open the
 * record (`memory(ref)` stays null), so without this the self-audit answered `NOT_FOUND`; admitted, the audit reports
 * manage without read or write (`PLATFORM_ROLE`). Never a personal or private memory, an App or system memory, a chat
 * holding, or a node (content).
 *
 * The role rule is the delete gate's own predicate (`platformAdminActsOnUserOwnedMemory`), so the two agree on WHO acts;
 * this audit narrows it further to {@link SELF_AUDIT_ADMIN_CLASSES}. Only the person themselves: not under impersonation,
 * as a run, through an App or App key, or through a worker session's credential. The role is the STORED one, never the
 * token's, so a demoted admin with a live token still gets `NOT_FOUND`
 * (hrn:node:hadronmemory.com:hadron-server:findings:token-role-precheck-answers-before-live-role-gate).
 */
function platformAdminAuditsOwnRoleManagedMemory(ctx: Context, self: AuditSubject | null, resolved: ResolvedResource): boolean {
  if (!self || resolved.kind !== 'memory' || !SELF_AUDIT_ADMIN_CLASSES.has(resolved.memory.class)) return false;
  if (ctx.workerCredential || ctx.appId || ctx.appKeyId) return false;
  return platformAdminActsOnUserOwnedMemory({ ...ctx, roles: thresholdRoles(self.roles) ?? [] }, resolved.memory);
}

/** The `FORBIDDEN` the audit's caller gates answer, one text for every one of them. */
function auditForbidden(): GraphQLError {
  return new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
}

/**
 * #8600: the most resources one `effectiveAccesses` call takes. A longer list is refused `BAD_USER_INPUT` before any work,
 * never cut (hrn:node:hadronmemory.com:specs:cor:api:040:02, hrn:node:hadronmemory.com:specs:cor:api:120:04).
 */
export const EFFECTIVE_ACCESSES_MAX = 200;

type AuditSubject = NonNullable<Awaited<ReturnType<Context['db']['user']['findUnique']>>>;

/**
 * The subject, the user whose access is audited. Accepts a User id OR a `hrn:user:<handle>` URN (spec cor:urn:010:01),
 * resolved via the same resolveUserRef the `resource` side uses. Unknown / soft-deleted subject → NOT_FOUND.
 */
async function loadAuditSubject(ctx: Context, user: string): Promise<AuditSubject> {
  let subjectUser: AuditSubject | null = null;
  try {
    const { id: subjectId } = await resolveUserRef(ctx.db, user);
    subjectUser = await ctx.db.user.findUnique({ where: { id: subjectId } });
  } catch (e) {
    // Only a genuine miss collapses to NOT_FOUND. A malformed URN
    // (UrnNotQualifiedError → URN_NOT_QUALIFIED) and unexpected DB/runtime
    // errors must propagate, not be masked as a misleading NOT_FOUND.
    if (!(e instanceof UserNotFoundError)) throw e;
    subjectUser = null;
  }
  if (!subjectUser) {
    throw new GraphQLError('User not found', { extensions: { code: 'NOT_FOUND', subject: 'user' } });
  }
  return subjectUser;
}

/**
 * Resolve the resource ref (id or fully-qualified URN). Dispatches on URN type exactly like resolveUrn; a bare id falls
 * through to AiServiceConfig (the only URN-less kind). Unresolvable → null.
 */
function resolveAuditResource(ctx: Context, resource: string): Promise<ResolvedResource | null> {
  return resolveAccessResource(ctx.db, resource, {
    parseType: (ref) => parseUrnInput(ref).type,
    resolveMemoryRef,
    resolveNodeRef,
    resolveAppRef,
    resolveAgentRef,
    resolveOrgRef,
    resolveUserRef,
  });
}

/**
 * Admin impersonation: the read-only session may audit ONLY resources owned by its shared org — never identity-scoped
 * resources (user-owned, personal/private — even the target's own) and never other orgs'. True when the session's scope
 * refuses this resource.
 */
function impersonationRefuses(ctx: Context, resolved: ResolvedResource): boolean {
  if (!ctx.impersonation) return false;
  const impOrgId = ctx.impersonation.orgId;
  const resourceOrgId =
    resolved.kind === 'memory' || resolved.kind === 'node'
      ? resolved.memory.ownerUserId === null &&
        resolved.memory.class !== 'personal' &&
        resolved.memory.class !== 'private'
        ? resolved.memory.organizationId
        : null
      : resolved.kind === 'app'
        ? resolved.app.ownerUserId === null
          ? resolved.app.organizationId
          : null
        : resolved.kind === 'agent'
          ? resolved.agent.ownerUserId === null
            ? resolved.agent.organizationId
            : null
          : resolved.kind === 'organization'
            ? resolved.org.id
            : resolved.kind === 'aiServiceConfig'
              ? resolved.config.organizationId
              : null;
  return resourceOrgId !== impOrgId;
}

/**
 * The audit's gates for ONE resolved resource, in the one order both forms keep: the impersonation scope (FORBIDDEN), the
 * open check (NOT_FOUND), the caller gate (FORBIDDEN). Each depends on the resource's owner, so a list asks them per
 * resource (#8600, Vera's FIT); only the lookups `recordBatch` memoizes are shared.
 */
async function admitAudit(
  ctx: Context,
  subjectUser: AuditSubject,
  resolved: ResolvedResource,
  recordBatch?: MemoryRecordReadBatch,
): Promise<'ADMITTED' | 'NOT_FOUND' | 'FORBIDDEN'> {
  // Runs before the self-audit shortcut below, which would otherwise let the impersonated context (userId = target)
  // self-audit out of scope.
  if (impersonationRefuses(ctx, resolved)) return 'FORBIDDEN';

  // cor:acl:060:01 (amended 2026-09-26, #1381): a resource the caller cannot
  // open answers exactly as the unresolvable one — for a memory or a
  // node in one, whoever the caller is (cor:api:140:03); for any other kind,
  // on a self-audit. Checked BEFORE the caller gate, so "NOT_FOUND before
  // FORBIDDEN" covers the unopenable case too. The cost, accepted by the
  // ruling: a user who knows a URN can't use the audit to learn why they
  // can't reach it — attempting the operation now says "not found" too.
  //
  // AFTER the impersonation gate above, deliberately: that gate is #875's
  // own scoped refusal for a platform admin's support session, which the
  // amendment does not address and which no outsider can reach.
  const auditsSelf = !!ctx.userId && subjectUser.id === ctx.userId;
  const memoryShaped = resolved.kind === 'memory' || resolved.kind === 'node';
  // #1946: an Agent too, whoever is audited: a cross-subject audit of an
  // Agent the caller can't open used to answer FORBIDDEN (callerCanAudit)
  // where an absent one answers NOT_FOUND, an existence oracle.
  const concealed = memoryShaped || resolved.kind === 'agent';
  const roleManagedSelfAudit = platformAdminAuditsOwnRoleManagedMemory(ctx, auditsSelf ? subjectUser : null, resolved);
  if ((concealed || auditsSelf) && !roleManagedSelfAudit && !(await callerCanOpenResource(ctx, resolved, recordBatch))) return 'NOT_FOUND';
  // Who may CALL this — the same visibility bar as the underlying grant
  // tables. A non-privileged caller gets FORBIDDEN, never a silent empty
  // result, so the audit command can't probe access it isn't allowed to.
  //
  // Self-audit is always allowed (issue #364): a user auditing their OWN
  // effective access learns nothing they couldn't already infer by trying
  // the operation, so there's no info-leak. Every other (cross-subject)
  // case stays gated by callerCanAudit exactly as before.
  if (
    !auditsSelf &&
    !(await callerCanAudit(ctx.db, { userId: ctx.userId, roles: thresholdRoles(ctx.roles), workerCredentialId: ctx.workerCredential?.id }, resolved))
  ) {
    return 'FORBIDDEN';
  }
  return 'ADMITTED';
}

/** The answer for an admitted resource, with the loaded User row attached so the User field resolvers work off it. */
async function auditAnswer(ctx: Context, subjectUser: AuditSubject, resolved: ResolvedResource, memo?: EffectiveAccessMemo) {
  const result = await computeEffectiveAccess(
    ctx.db,
    memo?.subject ?? auditSubjectOf(subjectUser),
    resolved,
    { restrictOrgId: ctx.impersonation?.orgId, memo },
  );
  return { ...result, user: subjectUser };
}

/** #5012: BILLING grants no effective access; the shared Subject type names the four threshold roles. */
function auditSubjectOf(subjectUser: AuditSubject): Subject {
  return { id: subjectUser.id, roles: thresholdRoles(subjectUser.roles) ?? [] };
}

export const effectiveAccessQueries = {
    effectiveAccess: async (
      _: unknown,
      { user, resource }: { user: string; resource: string },
      ctx: Context,
    ) => {
      const subjectUser = await loadAuditSubject(ctx, user);
      const resolved = await resolveAuditResource(ctx, resource);
      if (!resolved) {
        throw resourceNotFound();
      }
      const verdict = await admitAudit(ctx, subjectUser, resolved);
      if (verdict === 'NOT_FOUND') throw resourceNotFound();
      if (verdict === 'FORBIDDEN') throw auditForbidden();
      return auditAnswer(ctx, subjectUser, resolved);
    },

    /**
     * #8600: `effectiveAccess` for a list of resources, one entry per resource in the order asked. Each entry is the single
     * form's answer for that resource, with the single form's refusals placed so a list can carry them (QAEB = A, Holger,
     * 2026-12-25):
     *  - a resource that is absent and one the caller may not open: that entry is null, the same null for both (the single
     *    form's `NOT_FOUND`; cor:acl:060:01, cor:api:140:03);
     *  - a refusal about the caller (the impersonation scope, the caller gate): the whole call fails `FORBIDDEN`, the same
     *    error whichever and however many resources refused, so the answer never says which;
     *  - an unknown subject: the whole call fails with the single form's `NOT_FOUND` (`subject: user`);
     *  - more than {@link EFFECTIVE_ACCESSES_MAX} resources: `BAD_USER_INPUT`, before any work (cor:api:040:02).
     * The gates run per resource (they depend on each resource's owner); the subject is read once, and the per-caller and
     * per-subject lookups are memoized for this call only, so a page of system memories costs a bounded number of
     * statements instead of one full audit each.
     */
    effectiveAccesses: async (
      _: unknown,
      { user, resources }: { user: string; resources: string[] },
      ctx: Context,
    ) => {
      // #8699 (cor:api:260:02, QAET = A, gate ruling on #8828 F1): a weighted operation in FAN_OUT_READS. A call refused
      // before any resource is resolved (over the cap, an unknown subject) spends one unit, as does an empty list (answered []). A call that starts
      // resolving spends N, N = the resources named (a repeated or absent one included), whatever its outcome: a whole-call
      // FORBIDDEN found at the last name has paid for every name. The single form is not charged.
      const rateIdentity = ctx.limiterIdentity ?? transportRateIdentity(ctx);
      await admitOperationRate(ctx, ctx.db, 'FAN_OUT_READS', rateIdentity);
      if (resources.length > EFFECTIVE_ACCESSES_MAX) {
        throw new GraphQLError(
          `effectiveAccesses: ${resources.length} resources exceeds the ${EFFECTIVE_ACCESSES_MAX}-resource cap. Split into smaller calls; the list form does not silently truncate.`,
          { extensions: { code: 'BAD_USER_INPUT' } },
        );
      }
      const subjectUser = await loadAuditSubject(ctx, user);
      // The rest of the charge, before the first resource is resolved. Refused here (RATE_LIMITED), the call has read no
      // resource and the one unit stays spent.
      if (resources.length > 1) await admitOperationRate(ctx, ctx.db, 'FAN_OUT_READS', rateIdentity, resources.length - 1);
      // The three loops below run one resource at a time, on purpose. The shared lookups do not need it: `recordBatch` and the
      // memo's system-memory batch store each lookup's promise before it is awaited (`??=`, and a map entry set at once), so
      // two resources in flight would share one read. What does: (1) the admission loop stops at the first FORBIDDEN, so no
      // statement is spent on the resources after it; (2) one call holds one pool connection at a time, where up to
      // EFFECTIVE_ACCESSES_MAX resources in flight would hold many and queue other requests past the pool's start deadline.
      // A change to bounded concurrency must keep (1), and keep the batches filling by promise.
      // A duplicate ref is judged once and answered at each of its places.
      const distinct = [...new Set(resources)];
      const resolvedByRef = new Map<string, ResolvedResource>();
      for (const ref of distinct) {
        const resolved = await resolveAuditResource(ctx, ref);
        if (resolved) resolvedByRef.set(ref, resolved);
      }
      // The record gate's snapshot is shared across the list, with the list's memories named, so each one's open check is
      // the point read's answer (a PUBLIC memory the caller has no tie to included).
      const recordBatch: MemoryRecordReadBatch = {
        publicTargetIds: [...resolvedByRef.values()].flatMap((r) => (r.kind === 'memory' ? [r.memory.id] : [])),
      };
      const admitted = new Map<string, ResolvedResource>();
      for (const [ref, resolved] of resolvedByRef) {
        const verdict = await admitAudit(ctx, subjectUser, resolved, recordBatch);
        // One answer for the whole list, the same error whichever resource caused it.
        if (verdict === 'FORBIDDEN') throw auditForbidden();
        if (verdict === 'ADMITTED') admitted.set(ref, resolved);
      }
      const memo = createEffectiveAccessMemo(
        auditSubjectOf(subjectUser),
        ctx.impersonation ? { restrictOrgId: ctx.impersonation.orgId } : undefined,
      );
      const answers = new Map<string, Awaited<ReturnType<typeof auditAnswer>>>();
      for (const [ref, resolved] of admitted) answers.set(ref, await auditAnswer(ctx, subjectUser, resolved, memo));
      return resources.map((ref) => answers.get(ref) ?? null);
    },
};
