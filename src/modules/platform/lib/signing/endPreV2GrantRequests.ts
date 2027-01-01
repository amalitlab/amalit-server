/**
 * amalit-server#8365 follow-up, the one-time data step of QALP = A (Holger, 2026-12-28; hrn:node:hadronmemory.com:specs:cor:acl:140:09
 * "Version 2: a nonce for each attempt", open version-1 requests): end every OPEN one-grant signing request still pinned to a v1
 * payload tag, so no refused v1 assertion stays replayable for the rest of its request's lifetime. A request pins its tag and is
 * never re-pinned (re-pinning would change the bytes under a link already sent), so it ends stale, kept as an ended record, and the
 * requester asks again: the precedent is node signing's v3 migration (20261101130000, cor:dmo:130:03 S19).
 *
 * Not a migration: it runs only after the deploy that flips new requests to v2 has finished, since an older image still running
 * would go on creating v1 requests after a boot-time step (Xabat's order on #8365). Hand-run under its own register grant through
 * `scripts/db/end-pre-v2-grant-signing-requests-8365.ts`.
 *
 * The run refuses, writing nothing, when `flipDeployedAt` is after the database's now (#9282 BLIND P2-1: such a time would turn
 * the next check off), and when any one-grant v1 request was created at or after `flipDeployedAt` (the time the flip's
 * deploy finished): an old image was still creating them, so ending today's would leave tomorrow's. Selection items carry the
 * selection tags and are untouched (v2 is one-grant only); v2 and ended requests are untouched. One transaction: the grants of the
 * candidates are locked first, in id order, then their requests are ended, the house lock order (grant, then request) that
 * completion and the grant stale trigger also take. The request guard stamps `ended_at` from the database clock, and turns a stale
 * end that comes after the request's deadline into an expiry at that deadline (the truth), which the result counts apart. A second
 * run ends nothing.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT } from './grantPayload.js';

/** The one-grant tags that carry no attempt line: the requests this step ends. */
export const PRE_V2_GRANT_SIGNATURE_PAYLOAD_VERSIONS: readonly string[] = [GRANT_SIGNATURE_PAYLOAD_V1, GRANT_SIGNATURE_PAYLOAD_V1_AMALIT];

/** A one-grant v1 request was created at or after the flip's deploy time: an old image still creates them. Nothing was written. */
export class OldImageStillCreatesV1Error extends Error {
  constructor(readonly createdSinceFlip: number) {
    super(`${createdSinceFlip} one-grant v1 signing request(s) were created at or after the flip's deploy time`);
    this.name = 'OldImageStillCreatesV1Error';
  }
}

/**
 * #9282 BLIND P2-1: the flip time given is after the database's now. Such a time makes the created-since-flip check match nothing,
 * so the run's one safeguard would be off; a typo in the year or a wrong zone is refused instead. Nothing was written.
 */
export class FlipTimeInFutureError extends Error {
  constructor() {
    super('the flip deploy time is after the database\'s now');
    this.name = 'FlipTimeInFutureError';
  }
}

export interface EndPreV2GrantRequestsResult {
  applied: boolean;
  /** Open one-grant v1 requests found. */
  candidates: number;
  /** Ended stale (0 on a dry run). */
  stale: number;
  /** Ended expired at their deadline, which had passed before the step ran (0 on a dry run). */
  expired: number;
}

const LOCK_TIMEOUT = '5s';
/** #9282 BLIND P3-1: the interactive transaction's own limit, well above the lock wait, so a slow run fails on a lock, never on Prisma's 5s default. */
const TRANSACTION_TIMEOUT_MS = 60_000;

export async function endOpenPreV2GrantSigningRequests(
  db: PrismaClient,
  opts: { apply: boolean; flipDeployedAt: Date },
): Promise<EndPreV2GrantRequestsResult> {
  const flipAt = opts.flipDeployedAt.toISOString();
  const tags = [...PRE_V2_GRANT_SIGNATURE_PAYLOAD_VERSIONS];
  return db.$transaction(async (tx) => {
    // A bounded wait: a request or grant held by a live ceremony fails this run (rerun it), never the person's act.
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    const [clock] = await tx.$queryRaw<Array<{ future: boolean }>>`
      SELECT (${flipAt}::timestamptz AT TIME ZONE 'UTC') > hadron_signing_now() AS future`;
    if (clock!.future) throw new FlipTimeInFutureError();
    const [since] = await tx.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM grant_signing_requests
       WHERE selection_id IS NULL AND payload_version = ANY(${tags}::text[])
         AND created_at >= (${flipAt}::timestamptz AT TIME ZONE 'UTC')`;
    if (since!.n > 0) throw new OldImageStillCreatesV1Error(since!.n);
    if (!opts.apply) {
      const [open] = await tx.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM grant_signing_requests
         WHERE state = 'open' AND selection_id IS NULL AND payload_version = ANY(${tags}::text[])`;
      return { applied: false, candidates: open!.n, stale: 0, expired: 0 };
    }
    await tx.$queryRaw`
      SELECT id FROM grants WHERE id IN (
        SELECT grant_id FROM grant_signing_requests
         WHERE state = 'open' AND selection_id IS NULL AND payload_version = ANY(${tags}::text[]))
       ORDER BY id FOR UPDATE`;
    const ended = await tx.$queryRaw<Array<{ state: string }>>`
      UPDATE grant_signing_requests SET state = 'stale'
       WHERE state = 'open' AND selection_id IS NULL AND payload_version = ANY(${tags}::text[])
       RETURNING state`;
    const stale = ended.filter((r) => r.state === 'stale').length;
    const expired = ended.filter((r) => r.state === 'expired').length;
    if (stale + expired !== ended.length) throw new Error('a v1 request ended in a state other than stale or expired');
    return { applied: true, candidates: ended.length, stale, expired };
  }, { timeout: TRANSACTION_TIMEOUT_MS });
}
