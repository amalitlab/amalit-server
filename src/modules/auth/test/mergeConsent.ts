import type { PrismaClient } from '../../../generated/prisma/index.js';
import { randomBytes, createHash } from 'node:crypto';
import { mergeUsers as consolidate, type MergeUsersArgs } from '../controller/operations/mergeUsers.js';
import { strongSignIns } from '../lib/signIns/strongSignIns.js';

/** Synthetic pre-approved proof for tests of pre-existing transfer behavior, not auth tests. */
export async function approvedMergeProof(db: PrismaClient, sourceUserId: string, targetUserId: string, requestedBy = targetUserId): Promise<string> {
  const proof = randomBytes(32).toString('hex');
  const at = new Date();
  // #9068: each side approves with a sign-in enough for its account: its strong one if it has one, else an emailed link.
  const methodOf = async (id: string) => {
    const user = await db.user.findUnique({ where: { id } });
    return (user ? (await strongSignIns(db, user))[0] : undefined) ?? 'email';
  };
  const [sourceLoginMethod, targetLoginMethod] = await Promise.all([methodOf(sourceUserId), methodOf(targetUserId)]);
  await db.userMergeConsent.create({ data: {
    proofHash: createHash('sha256').update(proof).digest('hex'), sourceUserId, targetUserId,
    requestedBy, createdAt: at, expiresAt: new Date(at.getTime() + 900_000),
    sourceLoginAt: at, sourceLoginMethod, targetLoginAt: at, targetLoginMethod,
  } });
  return proof;
}

/** Supply an admin executor when old bookkeeping tests omit an actor, plus the consent prerequisite. */
export async function mergeUsers(db: PrismaClient, args: MergeUsersArgs) {
  const actorUserId = args.actorUserId ?? (await db.user.create({ data: { roles: ['ADMIN'] } })).id;
  return consolidate(db, { ...args, actorUserId, consentProof: args.consentProof ?? await approvedMergeProof(db, args.sourceUserId, args.targetUserId, actorUserId) });
}
