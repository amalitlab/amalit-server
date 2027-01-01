/**
 * #1329 — one answer to "may this run read this node", used by the run's read
 * tool and by an attestation refusal, so a refusal can never disagree with what
 * the run can load: not narrower (a `memory.read` grant, #3306's PUBLIC knowledge)
 * and not wider (the shared memory gate admits memories a run's own read refuses).
 * It asks about one node and grants nothing.
 */
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import type { AppRun, Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { canReadMemory } from '../../../core/mcp/access-control.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { publicKnowledgeAmong, readsPublicKnowledgeWithoutUser } from '../../../core/lib/auth/publicKnowledgeRead.js';
import { attestedAuthoring, type AuthoredWith, type AuthoringContext } from '../../../core/lib/authoringAttestation.js';
import { grantReadReachFor } from '../grants/readGrant.js';
import { isOwnedBy, requireOwnerRefOf } from '../../../auth/lib/owner.js';

/** The caller the shared memory gate judges for a run: the run principal's four identity fields, nothing else. One copy for every door of a run that asks the gate (#9506). */
export function runGateAuth(principal: Context): AuthContext {
  return { workerCredential: null, clientId: principal.clientId, userId: principal.userId, appId: principal.appId, organizationId: principal.organizationId };
}

type RunRef = Pick<AppRun, 'id' | 'organizationId' | 'ownerUserId'>;

/**
 * Runs are unavailable on encrypted memories. In the run's org: the shared gate, then its App's read grant. Elsewhere: PUBLIC knowledge
 * for a run with no user, or its App's read grant. The grant is a signed `memory.read` grant (#5404, cor:acl:140:02, the one judge
 * `grantReadReachFor`), which reaches a userless run only; the per-automation read grant of #2883 is gone, so a run carrying a user id
 * reads only what the shared gate gives it.
 */
export async function runReadsNode(
  db: PrismaClient | Prisma.TransactionClient,
  principal: Context,
  run: RunRef,
  memoryId: string,
  loc: string,
): Promise<boolean> {
  const memory = await db.memory.findFirst({ where: { id: memoryId, deletedAt: null }, select: { isEncrypted: true, organizationId: true, ownerUserId: true } });
  if (!memory || memory.isEncrypted) return false;
  const auth = runGateAuth(principal);
  // #5077: the run's own tenant by `isOwnedBy`; `===` would take this branch for another person's memory (two nulls).
  if (isOwnedBy(memory, requireOwnerRefOf(run))) {
    if (await canReadMemory(db, auth, memoryId)) return true;
  } else if (readsPublicKnowledgeWithoutUser(auth) && (await publicKnowledgeAmong(db, [memoryId])).has(memoryId)) {
    return true;
  }
  // #5404: the App's `memory.read` grant, after the gates above refused (a whole memory: the grant has no branch until #5412).
  return (await grantReadReachFor(db, auth, [memoryId])).has(memoryId);
}

/** The authoring context of a write a run makes. */
export function runAuthoring(principal: Context, run: RunRef, claim?: AuthoredWith | null): AuthoringContext {
  return attestedAuthoring(principal, claim, 'run', (tx, memoryId, loc) => runReadsNode(tx, principal, run, memoryId, loc));
}
