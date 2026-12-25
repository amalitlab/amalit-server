/** #4001 / cor:sec:060:03: a signed deletion deadline survives every client end. No values are read by the sweep. */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { safeErrorCode } from '../../../../shared/lib/safeErrorCode.js';
import { recordSecretEvent, type SecretActor } from './appSecrets.js';
import { ALREADY_ENDED } from '../grants/departure.js';
import { GRANT_DB_NOW } from '../grants/live.js';
import { READ_CLIENT_GRANT_ACTIONS } from './endReadClients.js';

/**
 * The signed, activated delete mark that is due, as ONE fragment for the candidate statement and the after-lock recheck
 * below, so the two can never judge due-ness differently (a one-statement shift of the expiry was an equivalent mutant,
 * hadron-server#4984 QA). Judged on the database clock. Callers add the secret id condition.
 */
const SIGNED_DELETE_MARK_DUE = Prisma.sql`g.action IN ('secret.reveal', 'secret.use')
  AND g.action_values->>'auto-delete' = 'delete' AND g.activated_at IS NOT NULL AND g.signature_id IS NOT NULL
  AND g.expires_at <= (clock_timestamp() AT TIME ZONE 'UTC')`;

/**
 * #5335 (cor:sec:060:03 arming rule, Decided #5217 Q6 "B"; the cor:sec:070:01 auto-delete exception refused): a mark deletes a
 * protected secret only when the secret carries `deleteAfterUse`, the owner's consent. Judged when the deletion fires, never
 * only at issuance, so a mark signed before this gate existed deletes nothing, and clearing the option disarms every live mark
 * (Proposed). An unprotected secret is armed by its mark alone, as before. ONE fragment over the secret row aliased `s`, used
 * by the sweep's candidate statement and its after-lock recheck.
 */
const SECRET_ARMED = Prisma.sql`(NOT s.protected OR s.delete_after_use)`;

/** The same rule for the last-read paths, read under the secret row lock the caller already holds. */
export async function secretArmedForAutoDelete(tx: Prisma.TransactionClient, secretId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ armed: boolean }>>`SELECT ${SECRET_ARMED} AS armed FROM secrets s WHERE s.id = ${secretId}`;
  return row?.armed === true;
}

export function autoDeleteLimitRefusal(autoDelete: boolean, expiresAt: Date | null, maxUses: number | null): {
  code: 'SECRET_AUTO_DELETE_NEEDS_LIMIT'; message: string;
} | null {
  return autoDelete && !expiresAt && maxUses === null
    ? { code: 'SECRET_AUTO_DELETE_NEEDS_LIMIT', message: 'An auto-delete mark needs a window or a read budget.' }
    : null;
}

/**
 * Caller holds the secret row lock. DELETE cascades all versions and its DB trigger ends all clients, preserving prior ends.
 *
 * #8528 (cor:acl:140:03, Vera V2(c); QACO = A): the same transaction ends every grant that names the secret, pending or active, as
 * SECRET_DELETED (`grants.secret_deleted_at`), for `secret.reveal` and `secret.use` alike (READ_CLIENT_GRANT_ACTIONS). Lock order: the
 * secret row (the caller), then the grant rows (id order, FOR UPDATE, judged after the lock), then the DELETE, then the stamp: the grant
 * guard admits the stamp only once the secret is gone. A grant already revoked, departed, stamped, expired, spent or past its action's
 * limits keeps its first end (ruling 0259; ALREADY_ENDED is the one fragment departure.ts uses). Done in code and not in a trigger, so
 * the previous image never stamps. No grant event: the stamp is the record. A failure of the stamp or the delete rolls back both.
 */
export async function deleteLockedAppSecret(
  tx: Prisma.TransactionClient, secret: { id: string; ownerId: string; name: string },
  actor: SecretActor = { userId: null, workerId: null, sessionId: null },
  /** #4635 (cor:sec:010:05): the read client (and run) whose read or signed window caused this deletion; absent for a manual delete. */
  cause: { clientId?: string | null; runId?: string | null } = {},
): Promise<void> {
  const newest = await tx.secretVersion.findFirst({ where: { secretId: secret.id }, orderBy: { versionNo: 'desc' }, select: { versionNo: true } });
  await recordSecretEvent(tx, { ownerId: secret.ownerId, secretId: secret.id, secretName: secret.name, kind: 'DELETE', versionNo: newest?.versionNo ?? null, actor, clientId: cause.clientId ?? null, runId: cause.runId ?? null });
  // Lock first, judge second (two statements, as departure.ts): a grant that expired while this waited for the row lock is judged on
  // the clock AFTER the lock, so it keeps its first end instead of being stamped.
  const grantIds = (await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM grants
     WHERE app_id = ${secret.ownerId} AND action IN (${Prisma.join(READ_CLIENT_GRANT_ACTIONS)}) AND action_values->>'secret' = ${secret.id}
       AND revoked_at IS NULL AND holder_departed_at IS NULL AND secret_deleted_at IS NULL
     ORDER BY id FOR UPDATE`)).map((r) => r.id);
  await tx.secret.delete({ where: { id: secret.id } });
  if (grantIds.length > 0) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE grants SET secret_deleted_at = ${GRANT_DB_NOW}, updated_at = ${GRANT_DB_NOW}
       WHERE id = ANY(${grantIds}::text[]) AND revoked_at IS NULL AND holder_departed_at IS NULL AND secret_deleted_at IS NULL
         AND NOT ${ALREADY_ENDED}`);
  }
}

/**
 * Bounded pass (up to 20 batches of 500), secret then grant order. Lock secrets with SKIP LOCKED; judge signed terms in a SECOND statement after
 * the lock, on the database clock. Revocation, departure and client ended_at deliberately do not cancel a signed deadline
 * (Holger ruling 1A). An unsigned/pending grant never deletes, nor does a protected secret without `deleteAfterUse` (#5335). A row id, never its reusable name, is the deletion identity.
 */
export async function sweepSecretAutoDelete(db: PrismaClient, batchSize = 500): Promise<number> {
  let total = 0;
  // Keyset cursor (#4635, review P3): the next batch starts after the last id this one SELECTED, so a secret that keeps
  // failing, or one a reader holds, can never be re-selected into the same batch slot and starve those behind it.
  let cursor = '';
  for (let batch = 0; batch < 20; batch++) {
    const { selected, deleted, last } = await db.$transaction(async tx => {
    const secrets = await tx.$queryRaw<Array<{ id: string; owner_id: string; name: string }>>`
      SELECT s.id, s.owner_id, s.name FROM secrets s
      WHERE s.owner_type = 'app' AND s.id > ${cursor} AND ${SECRET_ARMED} AND EXISTS (
        SELECT 1 FROM secret_read_clients c JOIN grants g ON g.id = c.grant_id
        WHERE c.secret_id = s.id AND c.app_id = s.owner_id AND g.app_id = c.app_id
          AND g.action_values->>'secret' = s.id AND ${SIGNED_DELETE_MARK_DUE})
      ORDER BY s.id LIMIT ${batchSize} FOR UPDATE OF s SKIP LOCKED`;
    let deleted = 0;
    for (const s of secrets) {
      const [due] = await tx.$queryRaw<Array<{ id: string; client_id: string }>>`
        SELECT g.id, c.id AS client_id FROM secrets s JOIN secret_read_clients c ON c.secret_id = s.id JOIN grants g ON g.id = c.grant_id
        WHERE s.id = ${s.id} AND ${SECRET_ARMED} AND c.app_id = ${s.owner_id} AND g.app_id = c.app_id
          AND g.action_values->>'secret' = ${s.id} AND ${SIGNED_DELETE_MARK_DUE} ORDER BY g.expires_at, c.id LIMIT 1`;
      if (!due) continue;
      // #4635: one secret whose deletion fails must not roll back, or block, the others in its batch. Its own writes
      // (the DELETE event, the secret, the version and client cascade) are undone by the savepoint; the row stays due
      // and is tried again next tick. Only a fixed tag and an error code are logged, never an id, name or value.
      await tx.$executeRaw`SAVEPOINT secret_auto_delete_one`;
      let ok = false;
      try {
        await deleteLockedAppSecret(tx, { id: s.id, ownerId: s.owner_id, name: s.name }, undefined, { clientId: due.client_id });
        ok = true;
      } catch (err) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT secret_auto_delete_one`;
        console.error('secret_sweep.auto_delete_row_failed', { code: safeErrorCode(err) });
      }
      // Released outside the try, on both paths, so a failed RELEASE can never run the rollback above on a gone savepoint.
      await tx.$executeRaw`RELEASE SAVEPOINT secret_auto_delete_one`;
      if (ok) deleted++;
    }
    return { selected: secrets.length, deleted, last: secrets.length ? secrets[secrets.length - 1].id : cursor };
    }, { timeout: 30_000 });
    total += deleted;
    cursor = last;
    if (selected < batchSize) break;
  }
  return total;
}
