/**
 * #6915 (item 2; follow-ups of the #6863 review, cor:api:010:02): the predicates a user merge acts on, written once for the
 * merge (`controller/operations/mergeUsers.ts`) and its preview (`mergeUsersPreview`, which counts what the merge will do).
 * A preview that restated them could drift from the merge and promise a merge that does something else.
 *
 * Every fragment binds the user id as a parameter; table and column names are literals of this file.
 */
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';

type Reader = Pick<PrismaClient, '$queryRaw'> | Prisma.TransactionClient;

/** The source's sign-ins the merge ends (`sign_ins`): every one still open. */
export const openSignInsOf = (userId: string) => Prisma.sql`user_id = ${userId} AND ended_at IS NULL`;

/** The source's API keys the merge revokes (`user_api_keys`): every live one, whatever its lineage (#5538). */
export const liveApiKeysOf = (userId: string) => Prisma.sql`user_id = ${userId} AND revoked_at IS NULL`;

/**
 * The source's codes the merge deletes, in `auth_codes` and in `auth_handoff_codes` alike (#1897, #5712): every unspent
 * one, and every one that descends from a sign-in. A spent code with no sign-in is a record and moves with the account.
 */
export const droppedCodesOf = (userId: string) => Prisma.sql`user_id = ${userId} AND (sign_in_id IS NOT NULL OR redeemed_at IS NULL)`;

/** The source's passkeys that refuse the merge (cor:aut:040:05): every unrevoked one. */
export const livePasskeysOf = (userId: string) => ({ ownerId: userId, revokedAt: null });

/**
 * The unacknowledged agent-task alarms whose owner chain names either account (#1706), which refuse the merge. A count only:
 * the caller may not read the Apps those alarms belong to.
 */
export async function openAlarmChainCount(db: Reader, sourceUserId: string, targetUserId: string): Promise<number> {
  const [{ count }] = await db.$queryRaw<Array<{ count: number }>>`
    SELECT count(*)::int AS count FROM agent_team_events
    WHERE severity = 'alarm' AND acknowledged_at IS NULL
      AND (chain @> ${JSON.stringify([{ userId: sourceUserId }])}::jsonb
        OR chain @> ${JSON.stringify([{ userId: targetUserId }])}::jsonb)`;
  return count;
}
