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

/** Polls the database clock (at TIMESTAMP(3), as the merge function compares) until it is strictly later than the consent's own created_at (compared in SQL, so a session time zone moves neither side). */
async function waitUntilClockPasses(db: PrismaClient, consentId: string): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    const [{ later }] = await db.$queryRaw<{ later: boolean }[]>`SELECT ((clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) > c.created_at) AS later FROM user_merge_consents c WHERE c.id = ${consentId}`;
    if (later) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('the database clock did not pass the consent stamp');
}

/** Synthetic pre-approved proof for tests of pre-existing transfer behavior, not auth tests. */
export async function approvedMergeProof(db: PrismaClient, sourceUserId: string, targetUserId: string, requestedBy = targetUserId, methods: ApprovalMethods = {}): Promise<string> {
  const proof = randomBytes(32).toString('hex');
  const at = new Date();
  // #5212: the database stamps created_at (the clock at the insert; a createdAt written here would be ignored, so none is), so the login
  // times are written AFTER the insert, from that stamp: an approval counts only if its login is not older than created_at. The merge must
  // then start in a later millisecond than created_at, because hadron_record_user_merge needs a consent created by an earlier transaction
  // (compared at TIMESTAMP(3)): the poll below waits for the database clock to pass that stamp (#9780 item 7: it was a fixed 3 ms).
  const row = await db.userMergeConsent.create({ data: {
    proofHash: createHash('sha256').update(proof).digest('hex'), sourceUserId, targetUserId,
    requestedBy, expiresAt: new Date(at.getTime() + 900_000),
  } });
  await db.userMergeConsent.update({ where: { id: row.id }, data: {
    sourceLoginAt: row.createdAt, sourceLoginMethod: methods.source ?? 'email', targetLoginAt: row.createdAt, targetLoginMethod: methods.target ?? 'email',
  } });
  await waitUntilClockPasses(db, row.id);
  return proof;
}

/** Supply an admin executor when old bookkeeping tests omit an actor, plus the consent prerequisite. */
export async function mergeUsers(db: PrismaClient, args: MergeUsersArgs & { approvalMethods?: ApprovalMethods }) {
  const actorUserId = args.actorUserId ?? (await db.user.create({ data: { roles: ['ADMIN'] } })).id;
  return consolidate(db, { ...args, actorUserId, consentProof: args.consentProof ?? await approvedMergeProof(db, args.sourceUserId, args.targetUserId, actorUserId, args.approvalMethods) });
}
