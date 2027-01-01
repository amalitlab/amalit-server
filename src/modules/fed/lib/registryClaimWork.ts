/**
 * amalit-server#8930 (S6) — what a server still has to bring into the registry: one definition, read by the preflight (what would be refused) and by
 * the backfill (what to claim, and how many are left). Read-only.
 *
 * Three kinds of work, all for LIVE owners (an account deleted after the server joined has a released principal and is none of them, QAIV):
 *  - an active principal of a user or an organization with no receipt and no open claim: its name is to be claimed;
 *  - a live user with no principal row: it is given one, and claims it in the same step (S3c);
 *  - a live organization with no principal row: the same, its name is its `urn`.
 * `released` and `reserved` principals are not claimed. App users are claimed as they are (P-26).
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { userUrn } from '../../auth/lib/userHandle.js';

type Db = Pick<PrismaClient, '$queryRaw'>;

export interface PrincipalToClaim { principalId: string; name: string; kind: 'user' | 'org'; ownerId: string }
export interface UserWithoutPrincipal { userId: string; handle: string; /** The lower-cased stored handle when a URN can root on it; null when it is not URN-legal (the account would get a generated handle). */ name: string | null }
export interface OrgWithoutPrincipal { orgId: string; name: string }

export interface ClaimWork {
  principals: PrincipalToClaim[];
  users: UserWithoutPrincipal[];
  orgs: OrgWithoutPrincipal[];
  counts: {
    activePrincipalsUser: number;
    activePrincipalsOrg: number;
    withReceipt: number;
    openClaims: number;
  };
}

export async function readClaimWork(db: Db): Promise<ClaimWork> {
  const principals = (await db.$queryRaw<Array<{ id: string; name: string; kind: string; owner_id: string }>>`
    SELECT p.id, p.name, p.kind, COALESCE(u.id, o.id) AS owner_id
      FROM principals p
      LEFT JOIN users u ON u.principal_id = p.id AND u.deleted_at IS NULL
      LEFT JOIN organizations o ON o.principal_id = p.id AND o.deleted_at IS NULL
     WHERE p.status = 'active' AND p.kind IN ('user', 'org')
       AND (u.id IS NOT NULL OR o.id IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM registry_receipts r WHERE r.principal_id = p.id)
       AND NOT EXISTS (SELECT 1 FROM registry_claims c WHERE c.principal_id = p.id)
     ORDER BY p.id`).map((r) => ({ principalId: r.id, name: r.name, kind: r.kind as 'user' | 'org', ownerId: r.owner_id }));
  const users = (await db.$queryRaw<Array<{ id: string; handle: string }>>`
    SELECT id, handle FROM users WHERE principal_id IS NULL AND deleted_at IS NULL ORDER BY id`)
    .map((r) => ({ userId: r.id, handle: r.handle, name: userUrn(r.handle) ? r.handle.toLowerCase() : null }));
  const orgs = (await db.$queryRaw<Array<{ id: string; urn: string }>>`
    SELECT id, urn FROM organizations WHERE principal_id IS NULL AND deleted_at IS NULL ORDER BY id`)
    .map((r) => ({ orgId: r.id, name: r.urn.toLowerCase() }));
  const [counts] = await db.$queryRaw<Array<{ user_n: bigint; org_n: bigint; receipt_n: bigint; claim_n: bigint }>>`
    SELECT
      (SELECT count(*) FROM principals p WHERE p.status = 'active' AND p.kind = 'user'
          AND EXISTS (SELECT 1 FROM users u WHERE u.principal_id = p.id AND u.deleted_at IS NULL)) AS user_n,
      (SELECT count(*) FROM principals p WHERE p.status = 'active' AND p.kind = 'org'
          AND EXISTS (SELECT 1 FROM organizations o WHERE o.principal_id = p.id AND o.deleted_at IS NULL)) AS org_n,
      (SELECT count(*) FROM registry_receipts r JOIN principals p ON p.id = r.principal_id WHERE p.status = 'active') AS receipt_n,
      (SELECT count(*) FROM registry_claims) AS claim_n`;
  return {
    principals,
    users,
    orgs,
    counts: { activePrincipalsUser: Number(counts!.user_n), activePrincipalsOrg: Number(counts!.org_n), withReceipt: Number(counts!.receipt_n), openClaims: Number(counts!.claim_n) },
  };
}

/** How many names are still to claim. */
export const claimsLeft = (work: ClaimWork): number => work.principals.length + work.users.length + work.orgs.length;
