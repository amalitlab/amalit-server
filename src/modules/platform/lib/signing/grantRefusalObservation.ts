/**
 * #4546 (cor:acl:140:07): an anonymous observation of a verified ineligible proof. The proof spend has ALREADY committed;
 * this best-effort writer must never roll it back or change the bare refusal. No signer or failure reason is stored.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';

export interface GrantRefusalObservation {
  requestId: string;
  grantId: string;
  /** The proof transaction's DB clock, not a delayed writer's arrival time. */
  attemptedAt: Date;
}

/**
 * A separate bounded transaction holds no prover/authority anchors: grant, then request, then judge on the DB clock.
 * The open/unexpired predicate mirrors effectiveRequestState in requests.ts. GREATEST preserves the latest proof time
 * even if two independent observations acquire the grant in the reverse order. A lock/database/pool failure only loses
 * this optional observation; proof consumption and the caller's uniform refusal have already been decided.
 */
export async function recordGrantRefusalObservation(db: PrismaClient, observation: GrantRefusalObservation): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      // Prisma binds Date as timestamptz; normalize to the column's naive UTC before GREATEST, independent of session TZ.
      await tx.$executeRaw`SET LOCAL lock_timeout = '750ms'`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '1000ms'`;
      await tx.$queryRaw`SELECT id FROM grants WHERE id = ${observation.grantId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM grant_signing_requests
        WHERE id = ${observation.requestId} AND grant_id = ${observation.grantId} FOR UPDATE`;
      await tx.$executeRaw`UPDATE grant_signing_requests SET last_refused_at = GREATEST(last_refused_at, (${observation.attemptedAt}::timestamptz AT TIME ZONE 'UTC'))
        WHERE id = ${observation.requestId} AND grant_id = ${observation.grantId}
          AND state = 'open' AND expires_at > hadron_signing_now()`;
    }, { maxWait: 1000, timeout: 1500 });
  } catch (error) {
    // Optional observability only: never turn this into an eligibility decision, expose identifiers, or print DB errors.
    // #4610: one low-cardinality class, so a routine lock timeout (55P03) is told apart from a permanent fault.
    console.warn('grant.signing.refusal_observation_failed', { errorClass: driverErrorClass(error) });
  }
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const PRISMA_CODE = /^P[0-9]{4}$/;

/**
 * #4610: the class of a database-driver failure, from a closed shape only: `sqlstate:<SQLSTATE>` when PostgreSQL's code
 * reached Prisma's `meta.code`, else `prisma:<Pnnnn>`, else `other`. Never the message, the SQL, or any value that could
 * carry a key, a signer, a request or a grant identifier; anything outside the two code shapes collapses to `other`.
 * Written for this file's own Prisma transaction, where `meta.code` is PostgreSQL's SQLSTATE as the driver reported it;
 * the ceremony routes' failure class (grantSigningCeremonyRoutes.ts, #8368) applies it to any error. A code from a
 * caller-influenced source can still echo up to five of the caller's characters, but never a message, a long value or a
 * whole identifier: that is the closed shape, and it is why the class stays this short.
 */
export function driverErrorClass(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'other';
  const { code, meta } = error as { code?: unknown; meta?: unknown };
  const state = typeof meta === 'object' && meta !== null ? (meta as { code?: unknown }).code : undefined;
  if (typeof state === 'string' && SQLSTATE.test(state)) return `sqlstate:${state}`;
  if (typeof code === 'string' && PRISMA_CODE.test(code)) return `prisma:${code}`;
  return 'other';
}
