import { admitRateInTx } from './rateLimit/index.js';
import type { RateIdentity } from './rateLimit/identity.js';
import { createHash, randomBytes } from 'node:crypto';
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient, Role } from '../../../generated/prisma/index.js';
import { resolveUserRef } from './entityRef/userRef.js';
import type { AuthRequest } from './auth/authRequest.js';
import { LIVE_ORG_MEMBERSHIP } from './auth/liveOrgMembership.js';
import { ROLE_ORDER, orgRoleAtLeast } from './auth/orgRole.js';
import { requirePersonAsThemselves } from './auth/personAsThemselves.js';
import { isLoginMethod } from '../auth/jwt.js';
import { signInIsEnough, type SignInColumns } from './signIns/strongSignIns.js';
import { forbiddenError } from '../../../shared/lib/refusals.js';

export const MERGE_CONSENT_TTL_MS = 15 * 60 * 1000;
/** Live (unexpired, unconsumed) proofs one requester may hold (cor:api:010:02, #1770 ruling). */
export const MERGE_CONSENT_LIVE_CAP = 10;
/** A retired request is kept this long after the later of its expiry and consumption (cor:api:010:02). */
export const MERGE_CONSENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SCOPE = 'FULL_CONSOLIDATION';
const digest = (proof: string) => createHash('sha256').update(proof).digest('hex');
const denied = () => new GraphQLError('Both accounts must approve this merge after a fresh login. Request new consent.',
  { extensions: { code: 'MERGE_CONSENT_REQUIRED' } });

/**
 * amalit-server#9068 (hrn:node:hadronmemory.com:specs:cor:api:010:02; cor:aut:030:01 "Strong sign-ins"; QAJS): the one
 * refusal for an approval that isn't enough for its account, at approval and when the merge runs. Its text is fixed and
 * names no provider and no account, so it does not tell anyone which side failed or what that account holds.
 */
export const MERGE_STRONG_SIGN_IN_REQUIRED = 'MERGE_STRONG_SIGN_IN_REQUIRED';
export const strongSignInRequired = () => new GraphQLError(
  'This sign-in is not enough to approve this merge. Sign in with a provider that confirms the account and approve again, or contact support.',
  { extensions: { code: MERGE_STRONG_SIGN_IN_REQUIRED } });

/**
 * amalit-server#9068: whether both stored approvals are still enough for their accounts as they are now (each judged by
 * {@link signInIsEnough}): an account that gained a strong sign-in since it approved, or whose approving sign-in is gone
 * or no longer strong, is not. A method that is not a login method is not enough.
 */
export async function mergeApprovalsStillEnough(db: PrismaClient | Prisma.TransactionClient,
  source: SignInColumns, target: SignInColumns,
  methods: { sourceLoginMethod: string | null; targetLoginMethod: string | null }): Promise<boolean> {
  const enough = async (user: SignInColumns, method: string | null) => isLoginMethod(method) && signInIsEnough(db, user, method);
  return (await enough(source, methods.sourceLoginMethod)) && (await enough(target, methods.targetLoginMethod));
}

/** The org roles {@link orgRoleAtLeast} ranks at ADMIN or above, read from {@link ROLE_ORDER} so the two never drift. */
const ORG_SUPPORT_ROLES = (Object.keys(ROLE_ORDER) as Role[]).filter(r => orgRoleAtLeast(r, 'ADMIN'));

/**
 * amalit-server#8145, org support (cor:api:010:02 'Who May Call It'; Holger, 2026-12-23, QYH A): is `actorUserId` an
 * org ADMIN or OWNER of an org where BOTH accounts are live members? Every membership is read through
 * {@link LIVE_ORG_MEMBERSHIP}, so a revoked membership (the actor's or either account's) or a deleted org never
 * authorizes, and the actor's role is judged with {@link orgRoleAtLeast}, the ordering `requireOrgRole` uses.
 */
export async function isMergeOrgSupport(db: PrismaClient | Prisma.TransactionClient, actorUserId: string,
  sourceUserId: string, targetUserId: string): Promise<boolean> {
  // #8394: one statement asks for one such org, instead of loading every membership of the three and judging in memory.
  // Each of the three memberships is live by the whole of LIVE_ORG_MEMBERSHIP, joined by AND and never copied in part or
  // spread, so a condition the shared predicate gains reaches all three and none of its keys is overwritten here. The
  // actor's role is one orgRoleAtLeast(role, 'ADMIN') admits.
  const liveIn = (userId: string) => ({ members: { some: { AND: [{ userId }, LIVE_ORG_MEMBERSHIP] } } });
  const found = await db.orgMember.findFirst({
    where: {
      AND: [
        { userId: actorUserId, role: { in: ORG_SUPPORT_ROLES }, organization: { AND: [liveIn(sourceUserId), liveIn(targetUserId)] } },
        LIVE_ORG_MEMBERSHIP,
      ],
    },
    select: { organizationId: true },
  });
  return found !== null;
}

/**
 * amalit-server#8145 (cor:api:010:02 'Who May Call It'): may this live user start a merge of the ordered pair?
 * Either account's holder (Holger's ruling relayed at #8945, option A); a platform ADMIN/OWNER as support; or an org
 * admin as support ({@link isMergeOrgSupport}, QYH A). Execution asks the same of its starter (QYI A: only whoever
 * started a merge executes it), so a starter who has since lost that standing cannot spend the proof.
 */
export async function mayStartUserMerge(db: PrismaClient | Prisma.TransactionClient, actor: { id: string; roles: Role[] },
  sourceUserId: string, targetUserId: string, { lock = false }: { lock?: boolean } = {}): Promise<boolean> {
  if (actor.id === sourceUserId || actor.id === targetUserId) return true;
  if (actor.roles.some(r => r === 'ADMIN' || r === 'OWNER')) return true;
  if (lock) {
    // Only the merge transaction can hold the lock to commit; a lock taken on the pool would end with its statement.
    if ('$transaction' in db) throw new Error('mayStartUserMerge: lock needs the merge transaction, not the pool client');
    await lockMergeOrgSupportStanding(db, actor.id, sourceUserId, targetUserId);
  }
  return isMergeOrgSupport(db, actor.id, sourceUserId, targetUserId);
}

/**
 * amalit-server#8395 (cor:api:010:02 'Executing it'; option A): hold an org-support starter's standing for the rest of the
 * merge transaction. Only an org with a membership row for all three of the starter and both accounts can make the starter
 * org support, and a row added meanwhile can only add standing, so only those orgs and the three users' rows in them are
 * locked, orgs first, each in id order: the order membership writes take them (the org's anchor row in withAuthorizedTx,
 * then the member row). A concurrent demotion, removal or org deletion then waits for the merge or is seen by it. Revoked
 * rows and deleted orgs are locked too: their state is part of the judgement.
 *
 * Each row is locked at the strength the merge will later need, so the merge never upgrades a lock it holds (a shared
 * lock upgraded while another holder does the same deadlocks: deleteOrganization holds its org FOR SHARE, then asks FOR
 * UPDATE). The merge rewrites an org row whose audit columns name the source (FOR NO KEY UPDATE), and moves or deletes
 * both accounts' membership rows and rewrites any of the three users' rows naming the source in its audit columns (FOR
 * UPDATE); the rest are only read (FOR SHARE). The strengths mirror what `mergeUsers` writes (its AUDIT_USER_COLUMNS rewrite and
 * its org_members move and delete). The audit columns of both tables are pinned by resolvers.mergeSupportRace8395.test.ts;
 * any other new write there needs the matching strength here.
 *
 * #8420, the choices kept (each is deliberate, not an oversight):
 * - Item 1: the filter takes every org with a row for all three users, revoked rows and deleted orgs included, and does
 *   not narrow to live ones. The merge moves or deletes the source's and target's revoked rows too, and an org it rewrites
 *   may be deleted, so those rows are written either way; locking them here, org first, keeps one order for every write.
 *   Leaving them out would make the merge take them later, unordered. What the wider set costs is the deadlock of a third
 *   member's `deleteUser` against the merge (40P01), which fails closed (the merge or the other side is the victim) and which the merge re-runs when it is the victim.
 * - Item 2: `rewritten` and `written` are read before the locks. A concurrent write that sets an audit column to the
 *   source in that gap leaves a row held FOR SHARE that the merge then upgrades; the upgrade can deadlock with another
 *   transaction that holds a conflicting lock on the row and waits for one the merge holds (one that also upgrades a shared
 *   lock, or one that takes the org's rows in another order). Postgres picks the victim: it can be the other side, whose
 *   caller sees 40P01, or the merge, which re-runs on its own 40P01 and reads the new flag. Nothing is merged on a stale
 *   reading, so the gap is accepted rather than closed with a second pass.
 */
export async function lockMergeOrgSupportStanding(tx: Prisma.TransactionClient, actorUserId: string, sourceUserId: string,
  targetUserId: string): Promise<void> {
  const userIds = [actorUserId, sourceUserId, targetUserId];
  const orgs = await tx.$queryRaw<Array<{ id: string; rewritten: boolean }>>`
    SELECT o.id, (${sourceUserId} IN (o.created_by, o.updated_by, o.deleted_by)) IS TRUE AS rewritten FROM organizations o
     WHERE o.id IN (SELECT organization_id FROM org_members WHERE user_id = ANY(${userIds}::text[])
                     GROUP BY organization_id HAVING count(DISTINCT user_id) = 3)
     ORDER BY o.id`;
  for (const org of orgs) {
    if (org.rewritten) await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${org.id} FOR NO KEY UPDATE`;
    else await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${org.id} FOR SHARE`;
  }
  if (orgs.length === 0) return;
  const members = await tx.$queryRaw<Array<{ id: string; written: boolean }>>`
    SELECT m.id, (m.user_id IN (${sourceUserId}, ${targetUserId})
                  OR ${sourceUserId} IN (m.created_by, m.updated_by, m.deleted_by)) IS TRUE AS written FROM org_members m
     WHERE m.organization_id = ANY(${orgs.map((o) => o.id)}::text[]) AND m.user_id = ANY(${userIds}::text[])
     ORDER BY m.id`;
  for (const m of members) {
    if (m.written) await tx.$queryRaw`SELECT id FROM org_members WHERE id = ${m.id} FOR UPDATE`;
    else await tx.$queryRaw`SELECT id FROM org_members WHERE id = ${m.id} FOR SHARE`;
  }
}

/**
 * Begin an exact ordered-pair consent; only its SHA-256 digest is persisted.
 * Refuses `MERGE_CONSENT_LIMIT_REACHED`, writing nothing, when the requester
 * already holds {@link MERGE_CONSENT_LIVE_CAP} live proofs (cor:api:010:02).
 *
 * The requester is one {@link mayStartUserMerge} admits: either account's
 * holder, a platform ADMIN/OWNER, or an org admin of an org both accounts are
 * live members of (amalit-server#8145, cor:api:010:02 'Who May Call It').
 * Judged again under the account locks, so a requester deleted or demoted
 * before the lock is refused.
 *
 * `charged`: the caller already charged this attempt to CREDENTIALS before it
 * resolved any ref (a requester who is no platform admin, #8292), so it is not
 * charged a second time here.
 */
export async function beginUserMergeConsent(db: PrismaClient, sourceUserId: string, targetUserId: string, requestedBy: string,
  rateIdentity: RateIdentity, { charged = false }: { charged?: boolean } = {}) {
  if (sourceUserId === targetUserId) throw denied();
  const proof = randomBytes(32).toString('hex');
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id IN (${sourceUserId}, ${targetUserId}, ${requestedBy}) ORDER BY id FOR SHARE`;
    const [source, target, actor] = await Promise.all([sourceUserId, targetUserId, requestedBy].map(id => tx.user.findUnique({ where: { id } })));
    if (!source || source.deletedAt || !target || target.deletedAt || !actor || actor.deletedAt ||
      !(await mayStartUserMerge(tx, actor, sourceUserId, targetUserId))) throw denied(); // Conceal invalid/deleted requester or parties with one refusal.
    // #1770: serialize one requester's begins so the count below and the
    // insert act as one step; concurrent begins cannot pass the cap together.
    // Taken after the authorization refusal, so only an authorized requester
    // learns its own count. Advisory, so it adds no row-lock order to the merge's.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('merge-consent-cap'), hashtext(${requestedBy}))`;
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS now`;
    const live = await tx.userMergeConsent.count({ where: { requestedBy, consumedAt: null, expiresAt: { gt: now } } });
    if (live >= MERGE_CONSENT_LIVE_CAP) throw new GraphQLError(
      `You already have ${MERGE_CONSENT_LIVE_CAP} merge requests waiting. Complete one or let it expire, then start another.`,
      { extensions: { code: 'MERGE_CONSENT_LIMIT_REACHED', limit: MERGE_CONSENT_LIVE_CAP } });
    if (!charged) await admitRateInTx(tx, 'CREDENTIALS', rateIdentity);
    // #5212: the database stamps created_at itself (the trigger on user_merge_consents, from the clock at the insert). #9780: the trigger
    // also moves expires_at by the step it moves created_at, so the lifetime written here (expires_at - created_at, exactly
    // MERGE_CONSENT_TTL_MS) is counted from that stamp: one write, and the proof lives MERGE_CONSENT_TTL_MS after the creation time it records.
    const created = await tx.userMergeConsent.create({ data: { proofHash: digest(proof), sourceUserId, targetUserId, requestedBy,
      scope: SCOPE, createdAt: now, expiresAt: new Date(now.getTime() + MERGE_CONSENT_TTL_MS) } });
    return { proof, expiresAt: created.expiresAt };
  });
}

/**
 * amalit-server#8394 (item 6 of #8373): the ONE gate of the three merge doors (begin, approve, execute), which
 * hrn:node:hadronmemory.com:specs:cor:api:010:02 'Who May Call It' makes person-only: "Never an App key, an App, an
 * impersonated session, or a session bound to a worker". It is the shared person gate ({@link requirePersonAsThemselves}:
 * no user, an impersonation, a run principal, a worker credential, a bound or ambiguous MCP worker, a refused session
 * binding, a worker-bound session row), plus the three credential shapes that gate admits and a merge still refuses:
 * an API key (`apiKeyId`, OAuth client keys included), an App (`appId`), and any session-bound caller (`sessionId`,
 * a session with no worker included: only an unbound sign-in credential merges accounts). All refuse FORBIDDEN, before
 * any proof or ref is read. Returns the person's user id.
 */
export async function requireMergePerson(ctx: AuthRequest): Promise<string> {
  if (ctx.apiKeyId || ctx.appId || ctx.sessionId) throw forbiddenError();
  return requirePersonAsThemselves(ctx, forbiddenError);
}

/**
 * A signed login callback claim, not JWT issuance/refresh, proves re-authentication.
 *
 * amalit-server#8299 (hrn:node:hadronmemory.com:specs:cor:api:010:02, 'Who May Call It': "Never an App key, an App, an
 * impersonated session, or a session bound to a worker"): only a person acting as themselves approves, judged by the
 * shared person gate as begin is since #8292. Every other principal (an API key, an App, an impersonation, a
 * session-bound caller, a refused session binding, a worker credential, a bound or ambiguous MCP worker, a run
 * principal) is refused FORBIDDEN, the spec's code for a caller who may not approve, before the proof is read.
 * MERGE_CONSENT_REQUIRED stays the answer for a problem with the proof or the fresh login.
 */
export async function approveUserMergeConsent(ctx: AuthRequest, proof: string, sourceRef: string, targetRef: string): Promise<boolean> {
  const userId = await requireMergePerson(ctx);
  const login = ctx.login;
  if (!login || !Number.isSafeInteger(login.at) || !isLoginMethod(login.method)) throw denied();
  const proofHash = digest(proof);
  const hint = await ctx.db.userMergeConsent.findUnique({ where: { proofHash } });
  if (!hint || (userId !== hint.sourceUserId && userId !== hint.targetUserId)) throw denied();
  // Only a party with signed login evidence reaches ref resolution. Conceal missing or
  // mismatched refs with the same consent refusal; reveal no account metadata.
  let sourceId: string, targetId: string;
  try {
    const [source, target] = await Promise.all([resolveUserRef(ctx.db, sourceRef), resolveUserRef(ctx.db, targetRef)]);
    sourceId = source.id;
    targetId = target.id;
  } catch { throw denied(); }
  if (sourceId !== hint.sourceUserId || targetId !== hint.targetUserId) throw denied();
  return ctx.db.$transaction(async tx => {
    // Same lock order as merging: accounts first, then consent. Neither a
    // merge nor a delete can invalidate a signer after this gate.
    await tx.$queryRaw`SELECT id FROM users WHERE id IN (${hint.sourceUserId}, ${hint.targetUserId}) ORDER BY id FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM user_merge_consents WHERE proof_hash = ${proofHash} FOR UPDATE`;
    const consent = await tx.userMergeConsent.findUnique({ where: { proofHash } });
    const accounts = await tx.user.findMany({ where: { id: { in: [hint.sourceUserId, hint.targetUserId] }, deletedAt: null } });
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS now`;
    if (!consent || consent.sourceUserId !== sourceId || consent.targetUserId !== targetId || accounts.length !== 2 || consent.consumedAt || consent.scope !== SCOPE ||
      consent.expiresAt <= now || login.at < consent.createdAt.getTime() || login.at > now.getTime()) throw denied();
    const source = userId === consent.sourceUserId;
    const approver = accounts.find(a => a.id === userId);
    if (!approver) throw denied();
    // First approval is sealed: while it is still enough, a later call changes nothing. #9068 (BLIND F1): once the sealed
    // approval is no longer enough for the account as it is now (it gained a strong sign-in, or the approving one is gone
    // or no longer strong, or its stored method is no login method), the merge refuses and that account approves again,
    // and a new approval that is enough replaces it. The approval's identity (which account) never changes; its method
    // and time may be renewed by that replacement (BLIND F3).
    const sealedMethod = source ? consent.sourceLoginMethod : consent.targetLoginMethod;
    if (source ? consent.sourceLoginAt : consent.targetLoginAt) {
      if (isLoginMethod(sealedMethod) && await signInIsEnough(tx, approver, sealedMethod)) return true;
    }
    // #9068: an account with a strong sign-in approves with a strong one; judged on the row held above, before any write.
    if (!(await signInIsEnough(tx, approver, login.method))) throw strongSignInRequired();
    await tx.userMergeConsent.update({ where: { id: consent.id }, data: source
      ? { sourceLoginAt: new Date(login.at), sourceLoginMethod: login.method }
      : { targetLoginAt: new Date(login.at), targetLoginMethod: login.method } });
    return true;
  });
}

/** Consume BOTH fresh-login approvals under the merge's account locks, before any transfer. */
export async function consumeUserMergeConsent(tx: Prisma.TransactionClient, proof: string | undefined,
  sourceUserId: string, targetUserId: string, actorUserId: string | null | undefined) {
  if (!proof || !actorUserId) throw denied();
  const proofHash = digest(proof);
  // clock_timestamp (not transaction-start now()) checks expiry after a wait.
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE user_merge_consents SET consumed_at = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE proof_hash = ${proofHash} AND source_user_id = ${sourceUserId} AND target_user_id = ${targetUserId}
      AND requested_by = ${actorUserId}
      AND scope = ${SCOPE} AND consumed_at IS NULL AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
      AND source_login_at >= created_at AND target_login_at >= created_at
      AND source_login_method IS NOT NULL AND target_login_method IS NOT NULL
    RETURNING id`;
  if (rows.length !== 1) throw denied();
  const c = await tx.userMergeConsent.findUniqueOrThrow({ where: { id: rows[0].id } });
  return { consentHash: proofHash, consentReceipt: {
    scope: c.scope, sourceUserId, targetUserId, requestedBy: c.requestedBy, createdAt: c.createdAt.toISOString(), expiresAt: c.expiresAt.toISOString(),
    sourceLoginAt: c.sourceLoginAt!.toISOString(), sourceLoginMethod: c.sourceLoginMethod!,
    targetLoginAt: c.targetLoginAt!.toISOString(), targetLoginMethod: c.targetLoginMethod!, consumedAt: c.consumedAt!.toISOString(),
  } };
}

/**
 * True when `proof` was spent by a committed merge of exactly this ordered pair
 * that `actorUserId` requested. Only the proof's holder and requester can make
 * this true, so it reveals nothing about anyone else's proofs. #1770 uses it to
 * tell a concurrent merge's loser that the merge happened (`MERGE_ALREADY_APPLIED`).
 */
export async function mergeConsentAlreadyApplied(db: PrismaClient, proof: string, sourceUserId: string,
  targetUserId: string, actorUserId: string | null | undefined): Promise<boolean> {
  if (!actorUserId) return false;
  const merge = await db.userMerge.findUnique({ where: { consentHash: digest(proof) } });
  const receipt = merge?.consentReceipt as { requestedBy?: unknown } | null | undefined;
  return !!merge && merge.sourceUserId === sourceUserId && merge.targetUserId === targetUserId && receipt?.requestedBy === actorUserId;
}

/**
 * One bounded retention pass (cor:api:010:02, #1770): delete at most
 * `batchSize` retired requests whose later of expiry and consumption is at
 * least {@link MERGE_CONSENT_RETENTION_MS} before `now`, oldest first.
 * A live proof always expires after `now`, so it is never eligible; a merge's
 * sealed receipt lives in `user_merges` and is never touched. Returns the
 * number deleted; repeated passes converge to 0.
 */
export async function sweepRetiredMergeConsents(db: PrismaClient,
  { now = new Date(), batchSize = 500 }: { now?: Date; batchSize?: number } = {}): Promise<number> {
  const cutoff = new Date(now.getTime() - MERGE_CONSENT_RETENTION_MS);
  const eligible = { expiresAt: { lte: cutoff }, OR: [{ consumedAt: null }, { consumedAt: { lte: cutoff } }] };
  const batch = await db.userMergeConsent.findMany({ where: eligible, orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
    take: batchSize, select: { id: true } });
  if (batch.length === 0) return 0;
  // Re-apply the predicate at delete time, so a pass deletes nothing it did not select as eligible.
  const { count } = await db.userMergeConsent.deleteMany({ where: { ...eligible, id: { in: batch.map(r => r.id) } } });
  return count;
}

/**
 * amalit-server#8145 (QYI A: only whoever started a merge executes it): the ordered pair of the consent `proof` names,
 * scoped to the caller: only if `requestedBy` is the one who started it, in any state; else null. Execution asks this before it resolves any account reference,
 * so a caller holding no proof of its own learns nothing about the refs it names. Spending the proof still judges
 * the approvals, the expiry and single use ({@link consumeUserMergeConsent}).
 */
export async function requestedMergePair(db: PrismaClient, proof: string, requestedBy: string) {
  return db.userMergeConsent.findFirst({ where: { proofHash: digest(proof), requestedBy, scope: SCOPE },
    select: { sourceUserId: true, targetUserId: true } });
}

/** Read an approved proof without spending or extending it, before resolving any account references. */
export async function readApprovedUserMergeConsent(db: PrismaClient, proof: string | null | undefined, requestedBy: string) {
  if (!proof) throw denied();
  const proofHash = digest(proof);
  const rows = await db.$queryRaw<{ sourceUserId: string; targetUserId: string; sourceLoginMethod: string; targetLoginMethod: string }[]>`
    SELECT source_user_id AS "sourceUserId", target_user_id AS "targetUserId",
           source_login_method AS "sourceLoginMethod", target_login_method AS "targetLoginMethod"
    FROM user_merge_consents
    WHERE proof_hash = ${proofHash} AND requested_by = ${requestedBy} AND scope = ${SCOPE}
      AND consumed_at IS NULL AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
      AND source_login_at >= created_at AND target_login_at >= created_at
      AND source_login_method IS NOT NULL AND target_login_method IS NOT NULL`;
  if (rows.length !== 1) throw denied();
  return rows[0];
}

/** One non-enumerating refusal for all invalid preview proof and account combinations. */
export const mergeConsentRequired = denied;
