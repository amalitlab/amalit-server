import type { PrismaClient } from '../../../generated/prisma/index.js';
import { randomBytes, createHash } from 'node:crypto';
import { mergeUsers as consolidate, type MergeUsersArgs } from '../controller/operations/mergeUsers.js';
import type { LoginMethod } from '../auth/jwt.js';

/**
 * The login method each side approved with, written out by the fixture (amalit-server#9133, BLIND item 6): never derived by
 * the production predicate, so a fault in it cannot hide behind a helper that computes the same answer. Both default to an
 * emailed link, which is enough for an account with no strong sign-in; a fixture whose account has one names its method.
 */
export type ApprovalMethods = { source?: LoginMethod; target?: LoginMethod };

/** Synthetic pre-approved proof for tests of pre-existing transfer behavior, not auth tests. */
export async function approvedMergeProof(db: PrismaClient, sourceUserId: string, targetUserId: string, requestedBy = targetUserId, methods: ApprovalMethods = {}): Promise<string> {
  const proof = randomBytes(32).toString('hex');
  const at = new Date();
  await db.userMergeConsent.create({ data: {
    proofHash: createHash('sha256').update(proof).digest('hex'), sourceUserId, targetUserId,
    requestedBy, createdAt: at, expiresAt: new Date(at.getTime() + 900_000),
    sourceLoginAt: at, sourceLoginMethod: methods.source ?? 'email', targetLoginAt: at, targetLoginMethod: methods.target ?? 'email',
  } });
  return proof;
}

/** Supply an admin executor when old bookkeeping tests omit an actor, plus the consent prerequisite. */
export async function mergeUsers(db: PrismaClient, args: MergeUsersArgs & { approvalMethods?: ApprovalMethods }) {
  const actorUserId = args.actorUserId ?? (await db.user.create({ data: { roles: ['ADMIN'] } })).id;
  return consolidate(db, { ...args, actorUserId, consentProof: args.consentProof ?? await approvedMergeProof(db, args.sourceUserId, args.targetUserId, actorUserId, args.approvalMethods) });
}
