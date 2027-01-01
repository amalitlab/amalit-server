import type { MemoryShareRole, PrismaClient } from '../../../../generated/prisma/index.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { findLiveMemoryShare } from '../memoryShareEnd.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { mcpRequestSessionContext } from '../../../auth/mcp/requestSession.js';

/**
 * #6352, the refusal half of the share arm's principal rule: a caller that never takes a share for the person it carries,
 * on any surface. An App key, an impersonation (cor:acl:100:03), a run principal (a run for the grantee is not built) and
 * a bound or refused session (a worker's call through its holder's credential; cor:agt:050:08, as the owner's own arm
 * left bound sessions on the App and subscription checks, #5773). GraphQL's share fold (`getAccessibleMemoryIds`, both
 * user branches) asks this half alone (Rook's SECURITY P2 on #6774), so a worker session finds no share through
 * `amalit_find_nodes` or `amalit_search` either.
 */
export function refusedShareArm(auth: AuthContext): boolean {
  const binding = mcpRequestSessionContext(auth);
  return !!auth.appKeyId || !!auth.impersonation || isRunPrincipal(auth) || !!binding.sessionId || binding.sessionBindingRefused === true;
}

/**
 * #6352: who may ask {@link granteeShareAccess} for themselves over MCP: a person acting as themselves, that is a
 * recognized unbound user credential (a sign-in JWT, a user or OAuth `hdr_user` key, the GraphQL portal's own principal)
 * that the refusal half ({@link refusedShareArm}) does not refuse. The credential half is MCP's alone: every MCP principal
 * comes from the auth middleware, while GraphQL also runs on contexts the server builds for a person. The credential half
 * of MCP's `directMemoryOwner` too. A type predicate (#6958): a caller it admits carries a user id, so no caller after it
 * needs a non-null assertion.
 */
export function actsAsThemselves(auth: AuthContext): auth is AuthContext & { userId: string } {
  return !!auth.userId && (auth.signInCredential === true || !!auth.apiKeyId || auth.portalHumanUserId === auth.userId) &&
    !refusedShareArm(auth);
}

/**
 * #6958 (P3-8): what {@link granteeShareAccess} reads, so a transaction or an extended client is accepted as well as the
 * shared client.
 */
export type GranteeShareDb = Pick<PrismaClient, 'orgMember' | '$queryRaw'>;

/**
 * #6958: the grantee's shares and memberships, read once for a batch and passed to {@link granteeShareAccess} in place
 * of its two lookups. `roles` holds the grantee's LIVE shares among the batch's memories (`findLiveMemoryShares`, the end
 * time judged in the statement that read them): a memory absent from it has no live share. `liveOrgIds` holds the
 * organizations, among those of the shared memories, of which the grantee is a live member.
 */
export interface KnownGranteeShares {
  roles: ReadonlyMap<string, MemoryShareRole>;
  liveOrgIds: ReadonlySet<string>;
}

/**
 * Does `userId` reach a PERSONAL memory through a MemoryShare grant (#778)?
 *
 * The one share predicate (cor:acl:010:01 "Where it is enforced": one shared memory-authorization check). The
 * single-memory counterpart of the grantee clause in GraphQL's `getAccessibleMemoryIds`, asked by `Query.memory`
 * (read), `canReadMemoryRecord`, `requireMemoryWriteAccess` (writer shares) and, since #6352, by MCP's
 * `canReadMemoryRow` and `canWriteToMemory` (`core/mcp/access-control.ts`), which decide which callers may ask it.
 * Mirrors the share rule in `createMemoryShare`: an org-owned personal memory is shareable only within its org, so a
 * grantee must ALSO be a current member of that org. This keeps the read/write gate in lockstep with the create rule
 * and means a legacy or revoked-membership cross-org share can't admit a non-member (which would also expose the
 * org's nested app/key/member objects via `Memory.organization`).
 *
 * Only `personal` is shareable (`private` never is). #5389: a personal memory made in an App (`userMemoryOfAgentId`
 * set, which `chk_memory_personal_agent_id` requires whenever `app_id` is) is shared exactly like a free-standing one:
 * the share alone admits, at its role, with no AgentSubscription licence (cor:dmo:060:20 and its S6, "unless the
 * therapist shares it"; cor:acl:010:01; the specs engineer's read on #5389). Before #5389 such a share was accepted and
 * listed to its grantor but granted nothing here.
 *
 * Moved here from `resolvers.helpers.ts` by #6352 (which re-exports it), so the MCP gate asks this copy, not a second.
 *
 * @param opts.requireWrite when true, only a `writer` share qualifies.
 * @param opts.known the grantee's live shares and memberships, read once for a batch (#6958); unset, they are looked up.
 */
export async function granteeShareAccess(
  db: GranteeShareDb,
  userId: string,
  memory: {
    id: string;
    class: string;
    organizationId: string | null;
    userMemoryOfAgentId: string | null;
  },
  opts?: { requireWrite?: boolean; known?: KnownGranteeShares },
): Promise<boolean> {
  if (memory.class !== 'personal') return false;
  // #6561: a share past its end time admits nobody (one statement, the database clock). #6958: a batch has read the
  // grantee's live shares already, with the same clock condition, and passes them in.
  const share = opts?.known
    ? (opts.known.roles.has(memory.id) ? { role: opts.known.roles.get(memory.id)! } : null)
    : await findLiveMemoryShare(db, memory.id, userId);
  if (!share) return false;
  if (opts?.requireWrite && share.role !== 'writer') return false;
  // Free-standing (org-less) personal memory — the share alone admits.
  if (memory.organizationId === null) return true;
  // Org-owned — the grantee must still be a current member of the org.
  if (opts?.known) return opts.known.liveOrgIds.has(memory.organizationId);
  const member = await db.orgMember.findFirst({
    where: { organizationId: memory.organizationId, userId, ...LIVE_ORG_MEMBERSHIP },
    select: { userId: true },
  });
  return !!member;
}

/**
 * cor:dmo:060:08 (hadron-internal#143): a share works inside the shared memory only; moving, merging or copying content
 * out of it is the owner's. The one answer every door that takes content out asks, AFTER its own read or write check on
 * the source. Only a share admits a person other than the owner to read or write a personal memory, so a named user who
 * is not the owner of a personal source is a share grantee here. A userless principal (a run, a pure App key) has no
 * share.
 */
export const SHARE_TAKE_OUT_REFUSAL = 'Forbidden: only the owner may take content out of a shared memory';
export async function isShareTakeOut(
  db: Pick<PrismaClient, 'memory'>, userId: string | null | undefined, sourceMemoryId: string,
): Promise<boolean> {
  if (!userId) return false;
  const memory = await db.memory.findUnique({ where: { id: sourceMemoryId }, select: { class: true, userId: true } });
  return memory?.class === 'personal' && memory.userId !== userId;
}
