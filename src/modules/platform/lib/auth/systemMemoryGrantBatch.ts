/**
 * #6153 S6: the per-list memo of {@link systemMemoryReadGrants} (`./systemMemoryRead.ts`, #1813), in a file of its own so
 * that `platform`'s record of access rules (`./memoryAccessRules.ts`) can build one at once, at the record gate's first
 * `system` row of a list, without loading the body. It imports types only. Moved unchanged from `./systemMemoryRead.ts`
 * (only `export` added to `GrantPrincipal`, which that file reads).
 */
import type { resolveUserApps } from '../../../auth/auth/user-app-resolution.js';
import type { participantSystemMemoryFolds } from './appIdFold.js';

export type GrantPrincipal = { userId?: string | null; roles?: readonly string[]; impersonation?: { orgId: string } | null; clientId?: string | null; workerCredential: Readonly<{ id: string; sessionId: string; workerId: string }> | null };

/**
 * #1813: the principal-keyed lookups {@link systemMemoryReadGrants} repeats per record, memoized for ONE list.
 *
 * Bound to the principal at construction, so a batch cannot be handed a different caller: every memo below is
 * a pure function of (db, principal) and nothing else. It lives only as long as the list that built it (never
 * module- or request-global), so a revocation committed before the NEXT request is always seen by it.
 * Per-record rows (the memory, its Agent, its org) are deliberately not memoized here.
 */
export type SystemMemoryGrantBatch = {
  principal: GrantPrincipal;
  /** The user's Apps, resolved once. */
  apps?: ReturnType<typeof resolveUserApps>;
  /** Ids the manager helper admits, over EVERY Agent system memory; callers filter by id. Keeps restrictToOrgId. */
  managedIds?: Promise<Set<string>>;
  /** Per-App licensed fold, computed on first use by an App that survives the impersonation filter. */
  appAccess: Map<string, Promise<Map<string, string>>>;
  /** Per-App attribution rows (urn + the caller's membership role). */
  appAttribution: Map<string, Promise<{ urn: string | undefined; role: string | undefined }>>;
  participantFolds?: ReturnType<typeof participantSystemMemoryFolds>;
};

/** A fresh, empty batch for one list read by `principal`. */
export function createSystemMemoryGrantBatch(principal: GrantPrincipal): SystemMemoryGrantBatch {
  return { principal, appAccess: new Map(), appAttribution: new Map() };
}
