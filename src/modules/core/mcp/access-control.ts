import { isPureAppKeyShape, isRefusedPureAppKeyBinding } from '../../auth/lib/auth/pureAppKeyShape.js';
/**
 * MCP access-control: which memories can the caller read/write?
 *
 * Callers authenticate via an App Key and resolve to an `appId`; access is
 * gated by the App's installed Agents (via the `AppAgent` N:M join from
 * 023-app-shape; the pre-023 direct `App.agentId` FK was dropped in Phase 2b).
 * Per Constitution Principle V (Zero-Trust Apps), every read and write is
 * checked server-side here — Apps cannot self-attest.
 *
 * After 023-app-shape Phase 2b:
 *   - App ↔ Agent is N:M via `app_agents`. This module reads the "primary"
 *     (first installed) Agent for legacy single-Agent paths; multi-Agent
 *     dispatch ships with the US1 resolvers in their own PR.
 *   - The new authorization predicate (`src/lib/auth/resolveMemoryAuthorization`)
 *     is the long-term home for these decisions. The retrofit that delegates
 *     `canReadMemory` / `canWriteToMemory` to the predicate is a separate
 *     follow-up; this module keeps its own logic for now but uses the
 *     AppAgent helpers from `src/modules/platform/lib/appAgent.ts`.
 *
 * Carried forward from 008-agent-installation:
 *   - System memory is universally read-only from any App context
 *     (DEVELOP-from-App is gone). Per-attached-memory write caps remain
 *     governed by AgentMemoryItem.role.
 *   - Cross-org App↔Agent uses requires an active AgentOrgGrant; same-org
 *     installs auto-pass.
 */

import type { Memory, Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { isAppSelectableBy } from '../../auth/auth/user-app-resolution.js';
import { getOrgReadableMemoryIds } from '../lib/auth/orgReadableMemory.js';
import { getOrgWritableMemoryIds } from '../lib/auth/orgWritableMemory.js';
import { LIVE_ORG_MEMBERSHIP } from '../../auth/lib/auth/liveOrgMembership.js';
import { isRunPrincipal } from '../../auth/lib/auth/runPrincipal.js';
import { isPlatformAdmin } from '../../auth/lib/auth/platformRole.js';
import { isForeignUserHolding, isUserHolding } from '../lib/auth/userHolding.js';
import { mcpGateSessionBinding, mcpRequestSessionContext } from '../../auth/mcp/requestSession.js';
import { publicKnowledgeAmong, readsPublicKnowledgeWithoutUser } from '../lib/auth/publicKnowledgeRead.js';
import type { WriteDestination } from '../lib/auth/writeDestination.js';
import { isInstallMemoryRow } from '../lib/auth/installMemoryRow.js';
import { memoryAccessRules } from '../lib/auth/memoryAccessRules.js';
import { credentialReaches, credentialIsNarrowed, narrowToCredentialReach } from '../lib/auth/credentialReach.js';
import type { StrictOwnerHoldBatch } from '../needs.js';
import { isAppTenantRow } from '../lib/auth/appIdTenant.js';
import { callerSessionAppId } from '../../../shared/lib/callSessionApp.js';
import { refusedBySessionApp } from '../lib/auth/sessionAppRefusal.js';
import { actsAsThemselves, granteeShareAccess, type KnownGranteeShares } from '../lib/auth/granteeShareAccess.js';
import { findLiveMemoryShares, type WholeLiveShares } from '../lib/memoryShareEnd.js';
import { foreignIdentityScopedMemoryFilter } from '../lib/auth/memoryOwnership.js';
import { memberAppSpaceWhere } from '../lib/auth/memberAppSpaceCandidates.js';
import { agentDefinitionIds, isAgentDefinitionRow } from '../lib/auth/agentDefinitionRow.js';
import { memoizedMemoryAccess, memoizedMemoryRead } from '../lib/auth/memoryAccessMemo.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

/** The normalized callers, one per credential context and binding, so the per-call access memo (keyed by caller) still hits. */
const gateCallers = new WeakMap<AuthContext, { sessionId: string | undefined; refused: boolean; caller: AuthContext }>();

/**
 * hadron-internal#122 (cor:acl:010:04, cor:aut:020:02): the caller every gate in this file judges. For a principal with no
 * user (a pure App key), the session it is bound to, or the refusal of the binding it named, is read through
 * {@link mcpGateSessionBinding}: the session a request names counts as one named on `initialize`, and a request that names
 * none keeps the connection's binding. The result is written onto `sessionId` and `sessionBindingRefused` (and the
 * request projection), so every arm below and every rule it asks reads one binding. A caller with a user is returned as
 * it is: its own floor is `mcpRequestSessionContext`'s, read where each arm needs it (#2123).
 */
export function gateCaller(auth: AuthContext): AuthContext {
  if (auth.userId || !auth.appId) return auth;
  const binding = mcpGateSessionBinding(auth);
  const sessionId = binding.sessionId ?? undefined;
  const refused = binding.sessionBindingRefused === true;
  if (auth.sessionId === sessionId && (auth.sessionBindingRefused === true) === refused &&
    (!auth.requestSession || (auth.requestSession.sessionId === sessionId && auth.requestSession.refused === refused))) return auth;
  // The connection's context is refreshed in place on each request (roles, the request projection), so a copy is reused
  // only while every other field is still the very value it was copied from.
  const known = gateCallers.get(auth);
  if (known && known.sessionId === sessionId && known.refused === refused && sameOtherFields(auth, known.caller)) return known.caller;
  const caller: AuthContext = { ...auth, sessionId, sessionBindingRefused: refused, requestSession: { sessionId, refused } };
  gateCallers.set(auth, { sessionId, refused, caller });
  return caller;
}

const NORMALIZED_FIELDS = new Set(['sessionId', 'sessionBindingRefused', 'requestSession']);
function sameOtherFields(auth: AuthContext, copy: AuthContext): boolean {
  const a = auth as unknown as Record<string, unknown>, c = copy as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(c)]);
  for (const key of keys) if (!NORMALIZED_FIELDS.has(key) && a[key] !== c[key]) return false;
  return true;
}

/** hadron-internal#122: a pure App key whose binding was refused: it is bound to no session, and reaches nothing. */
export function refusedKeyBinding(auth: AuthContext): boolean {
  return isRefusedPureAppKeyBinding(auth);
}

export async function getMemoryAccess(
  db: DbClient,
  auth: AuthContext,
): Promise<Map<string, string>> {
  auth = gateCaller(auth);
  // hadron-internal#122 (cor:aut:020:02): a narrowing that cannot be honoured is refused, never dropped: a key whose binding
  // was refused reaches nothing, not what the key reaches bound to no session.
  if (refusedKeyBinding(auth)) return new Map();
  // This map is only the session's verified reach. Point reads separately
  // admit named PUBLIC knowledge (0114 B), without putting it in discovery. The ordinary App
  // fold may include sibling AgentMemoryItems, so it cannot answer this shape.
  // #6153 S5: the reach is the register's `boundSessionReach` (it replaces: the gate answers what it answers).
  if (auth.appId && auth.sessionId && !auth.userId) {
    return new Map(await memoryAccessRules().boundSessionReach.reach({ db, appId: auth.appId, sessionId: auth.sessionId, caller: auth }));
  }

  const access = new Map<string, string>();

  // ── Base: App-derived access ────────────────────────────────────────────
  // Delegated to the shared predicate above (#1092) — see its header for the
  // focus/union split and the session-isolation rule. Merged rather than
  // assigned so the max-merge below governs uniformly; `access` is empty here,
  // so this is the same result the two inlined arms produced.
  for (const [memoryId, level] of await memoryAccessRules().appIdReach.reach({ db, caller: auth })) {
    const existing = access.get(memoryId);
    if (!existing || (existing === 'READ_ONLY' && level === 'READ_WRITE')) {
      access.set(memoryId, level);
    }
  }

  // The team-space read fold remains READ_ONLY for a pure App key. A USER who
  // participates in an App may also write generic nodes into its team space
  // and free-standing app memories; the Worker and session shapes stay out.
  if (auth.userId) {
    const participantIds = await memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth });
    if (participantIds.length > 0) {
      const writableRows = await db.memory.findMany({
        where: {
          appId: { in: participantIds }, class: 'app', deletedAt: null,
          workerOf: { none: {} }, userMemoryOfAgentId: null,
          // Any owner here: the App owner's row is a user-owned App's team space, which a participant of that App (its
          // owner or, #1764, a member) writes; any other owner's row is not in this App's audience and is dropped below.
        },
        // hadron-internal#92: the App's organization rides on the same read (no extra query: the fold's cost is pinned).
        select: { id: true, appId: true, ownerUserId: true, organizationId: true, app: { select: { organizationId: true } } },
      });
      const writable = writableRows.filter((r) => r.app !== null && isAppTenantRow(r, r.app));
      // The App owner's row is a user-owned App's team space; a member reaches it by the one shared rule. Rows of an
      // org-owned App (ownerless) and the caller's own rows are as before; any other owner's row is dropped.
      const memberRows = await memoryAccessRules().personOwnedAppIdMembers.members({ db, caller: auth, rows: writable.map((r) => ({
        id: r.id, class: 'app', appId: r.appId, ownerUserId: r.ownerUserId, userMemoryOfAgentId: null,
      })) });
      for (const row of writable) {
        if (row.ownerUserId !== null && row.ownerUserId !== auth.userId && !memberRows.has(row.id)) continue;
        access.set(row.id, 'READ_WRITE');
      }
    }
    for (const id of await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })) access.set(id, 'READ_WRITE');
  }

  // ── Direct org-read — parity with the portal getAccessibleMemoryIds ─────
  // A User principal can read org / public / subscription memories by virtue
  // of org membership, INDEPENDENT of App membership. This closes the
  // portal/MCP divergence that left a freshly-onboarded org member seeing
  // memories in the portal but none over MCP until they installed an Agent
  // (the 2026-06-13 Micromentor onboarding incident). The shared
  // getOrgReadableMemoryIds helper guarantees the two surfaces compute the
  // same set.
  //
  // Granted READ_ONLY: org membership confers read; writes on ordinary org
  // memories stay gated by the App/agent path above. The separate participant
  // upgrade above handles app-class team rows. Gated
  // on auth.userId, so App Key callers (no userId) are unaffected — their
  // App/session isolation is unchanged. personal/private memories are never
  // in this set; their strict-owner path in canReadMemory / canWriteToMemory
  // is the sole gate and runs before this map is consulted.
  if (auth.userId) {
    // hadron-internal#249 (cor:acl:100:03): a scoped session reads inside its one shared organization, as GraphQL's
    // access list does: the organization, group and managed-definition arms are held to it; PUBLIC stays public.
    for (const memoryId of await getOrgReadableMemoryIds(db, auth.userId, { restrictToOrgId: auth.impersonation?.orgId })) {
      // Don't downgrade a READ_WRITE already granted via the App path.
      if (!access.has(memoryId)) access.set(memoryId, 'READ_ONLY');
    }
    // #1640 (DR = A): the org-member write arm GraphQL already honors. An App
    // selection never removes it. Not for an AppRun or an impersonation, which
    // act for their own App / are a read-only support view.
    if (!isRunPrincipal(auth) && !auth.impersonation) {
      for (const memoryId of await getOrgWritableMemoryIds(db, auth.userId)) {
        access.set(memoryId, 'READ_WRITE');
      }
    }
  }

  // ── spec 047: user-owned (non-personal) memories ────────────────────────
  // A user-owned memory (ownerUserId === caller) grants READ_WRITE to its owner.
  // The narrow Worker-holder exception was folded above. Only NON-personal
  // classes go in this map
  // — the map is personal-free by design; listing and #6055's personal-key
  // read reach are folded separately. App-key callers never match this write
  // arm. canReadMemory / canWriteToMemory
  // remain the canonical per-memory gates (no role-only admin bypass).
  if (auth.userId) {
    const owned = await db.memory.findMany({
      where: {
        ownerUserId: auth.userId,
        class: { notIn: ['personal', 'private'] },
        // #2044: an install memory is decided by its own arm below, so a
        // user-owned App's owner is no blanket READ_WRITE on one (it must not
        // survive the App's soft deletion, R45: no content reads).
        isInstallMemory: false,
        deletedAt: null,
      },
      select: { id: true },
    });
    for (const { id } of owned) access.set(id, 'READ_WRITE');

    // ── #2044: install memories — read for participants, write for managers ──
    for (const id of await memoryAccessRules().installedRow.readable({ db, caller: auth })) access.set(id, 'READ_ONLY');
  }

  // hadron-internal#23 (cor:acl:100:03): ownership is the person's own, as `isOwnerOrOrgMember` judges it. Several arms
  // above can carry a row the person owns, so the one test is here, after all of them. One more read, for that view alone.
  if (auth.impersonation && auth.userId && access.size > 0) {
    const theirs = await db.memory.findMany({ where: { id: { in: [...access.keys()] }, ownerUserId: auth.userId }, select: { id: true } });
    for (const { id } of theirs) access.delete(id);
  }

  // #1880 (S4): a worker session's credential keeps only what the register's `sessionCredentialReach` leaves it: a
  // memory it may not read leaves the map, and one it may read but not write is read-only.
  if (access.size > 0 && credentialIsNarrowed(auth)) {
    const ids = [...access.keys()];
    const readable = new Set(await narrowToCredentialReach(db, auth, ids, 'read'));
    const writable = new Set(await narrowToCredentialReach(db, auth, ids.filter((id) => access.get(id) === 'READ_WRITE'), 'write'));
    for (const id of ids) {
      if (!readable.has(id)) access.delete(id);
      else if (access.get(id) === 'READ_WRITE' && !writable.has(id)) access.set(id, 'READ_ONLY');
    }
  }
  return access;
}

/**
 * Options of the single-memory gates ({@link canReadMemory},
 * {@link canWriteToMemory}).
 */
export interface MemoryGateOptions {
  /**
   * The caller named this memory, or one of its nodes, explicitly in the
   * request (#1503), including a named parentRel for a subtree query. Only then may a strict owner's memory in another App be
   * evaluated as that App. Opt-in: traversals (stored edges, linked task
   * refs), listings and discovery leave it unset and stay with the selected
   * App, so a forgotten option fails closed.
   */
  explicitRef?: boolean;
  /**
   * #2484: the node the caller is about to create or update, and where. Named ONLY by the node write door and the run
   * write pre-check; every other verb (delete, move, edges, settings, stored files) leaves it unset. It is what lets
   * an App's `memory.write` grant (the register's `runWriteGrant`) answer at all, so a forgotten option
   * fails closed.
   */
  destination?: WriteDestination;
  /**
   * #6352: leave the MemoryShare arm out. A share admits reading the owner's memory in place and, for a `writer`,
   * writing its nodes there; a door that copies content into another memory asks without it (`cloneNode`, `mergeNodes`).
   */
  withoutShare?: boolean;
}

/** {@link MemoryGateOptions} for a gate on a caller-supplied memory or node reference. */
export const EXPLICIT_REF: MemoryGateOptions = Object.freeze({ explicitRef: true });

/**
 * The App a strict owner's personal/private memory is evaluated against
 * (#1503, Holger's ruling (c) of 2026-10-01).
 *
 * Normally this is the selected App (`auth.appId`). When a DIRECT user
 * credential (a user id, no bound session, no impersonation) explicitly names
 * its own memory that belongs to a different App, the memory's own App is the
 * call's App: an explicit reference outranks the selection
 * (`cor:acl:020:01`). The substitution is admitted only when the user could
 * have selected that App themselves ({@link isAppSelectableBy}). Other
 * principals retain their App and subscription checks; #5669 admits a direct
 * owner explicitly before this substitution is needed.
 *
 * Not substituted:
 * - unless the gate was called for an explicit reference
 *   (`opts.explicitRef`): traversals, listings and discovery stay with the
 *   selected App;
 * - for a bound session (stored on the connection or carried by the request),
 *   a refused session binding, or an impersonation, which must not leave their
 *   App scope;
 * - for an AppRun ({@link isRunPrincipal}), which carries the on-behalf-of
 *   user's id but acts for its own App;
 * - for a pure App key, which has no user id and never owns a personal memory;
 * - for any App key, even one that carries a user: the owner calling as themselves is a sign-in or user
 *   key (#6413, as directMemoryOwner reads it), never an App's key.
 */
async function strictOwnerCallAppId(
  db: DbClient,
  auth: AuthContext,
  memory: { appId: string | null },
  opts: MemoryGateOptions,
): Promise<string | undefined> {
  if (
    opts.explicitRef && auth.appId && auth.userId && !auth.appKeyId && unboundCall(auth) &&
    !auth.impersonation && !isRunPrincipal(auth) &&
    memory.appId !== null && memory.appId !== auth.appId &&
    (await isAppSelectableBy(auth.userId, memory.appId, db))
  ) {
    return memory.appId;
  }
  return gateAppId(auth);
}

/**
 * amalit-server#9074 (QGV = A; cor:aut:020:02): the App an own personal or private memory's per-App isolation judges this call by.
 * The selected App, except that a user's call in a session of ANOTHER App is judged as that session's App (the session decides).
 * Narrowing only: with no App selected it returns nothing (see {@link refusedBySessionApp}, the one refusal), and the field is
 * set over MCP only, so a GraphQL call reads `auth.appId` as it always has.
 */
export function gateAppId(auth: AuthContext): string | undefined {
  const sessionAppId = callerSessionAppId(auth);
  return sessionAppId && auth.appId && sessionAppId !== auth.appId ? sessionAppId : auth.appId;
}

/** No session is bound to the call and no binding was refused: the same reading directMemoryOwner takes. */
function unboundCall(auth: AuthContext): boolean {
  const binding = mcpRequestSessionContext(auth);
  return !binding.sessionId && binding.sessionBindingRefused !== true;
}

/** #5669: only a recognized unbound user credential acts as the owner themselves.
 * Auth middleware sets signInCredential for user JWTs and apiKeyId for user keys; the GraphQL context adds
 * portalHumanUserId for a sign-in. These markers are server-owned, never supplied by caller input.
 *
 * A recognized unbound owner credential includes a scoped `hdr_user` key held by an agent client: the key
 * resolves to the owner, and its holder is not a separate authorization input (Victor's R1 reading,
 * https://github.com/amalitlab/hadron-server/pull/5773#issuecomment-7314169394). App keys, bound or
 * refused sessions, impersonations and run principals never become direct owners.
 */
function directMemoryOwner(auth: AuthContext, userId: string | null): boolean {
  return !!userId && auth.userId === userId && actsAsThemselves(auth);
}

/** Options the share arm reads: the gate's own, plus a batch's shares. */
interface ShareArmOptions extends MemoryGateOptions {
  /**
   * The caller's live shares and memberships, read once for a batch ({@link loadKnownShares}) and handed to
   * `granteeShareAccess` in place of its own two lookups. Two states only (#6958, P3-7): unset means a point read, where the
   * share arm looks the share up itself; set means the batch has read them, and a memory with no entry in `roles` has no
   * live share (an empty map is "no candidates", never "not read").
   */
  knownShares?: KnownGranteeShares;
}

/**
 * #6352 (cor:acl:010:01 personal row: "Owner only, or a MemoryShare `writer` grant", no transport named; cor:acl:010:02;
 * cor:dmo:060:08): does a MemoryShare admit this caller to another person's personal memory? The answer is the one
 * share predicate, `granteeShareAccess` (personal only, its reader/writer split, the live membership of an org-owned
 * memory's organization), asked exactly as GraphQL asks it; this arm only decides WHO may ask:
 *
 * - a person acting as themselves ({@link actsAsThemselves}): yes;
 * - an impersonation (cor:acl:100:03), any App key (an organization App's key acts for no person; a user-owned App's
 *   key keeps its own read-only reach, `personalKeyReach`, #6055), a run (userless, cor:agt:010:01; a run for the
 *   grantee is not built, so it stays refused) and a worker-bound session of the grantee (as the owner's own arm left
 *   bound sessions on the App and subscription checks, #5773; cor:agt:050:08): no.
 *
 * App scope follows the owner's discovery: with an App selected, a share is in view when it was made in that App or
 * is free-standing (app_id NULL); another App's share is reached only by naming it (`opts.explicitRef`). No
 * AgentSubscription is asked: the share alone admits. Lists and searches stay with the selected App, as for the owner's
 * own memories: Holger's answer A to question QAO (hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QAO), so this
 * arm does not widen a selected App's view.
 */
async function shareAdmits(
  db: DbClient,
  auth: AuthContext,
  memory: { id: string; class: string; userId: string | null; appId: string | null; organizationId: string | null; userMemoryOfAgentId: string | null },
  opts: ShareArmOptions,
  requireWrite: boolean,
): Promise<boolean> {
  if (opts.withoutShare) return false;
  if (memory.class !== 'personal' || !auth.userId || memory.userId === auth.userId) return false;
  if (!actsAsThemselves(auth)) return false;
  if (!opts.explicitRef && auth.appId && memory.appId !== null && memory.appId !== auth.appId) return false;
  return granteeShareAccess(db, auth.userId, memory, { requireWrite, known: opts.knownShares });
}

/**
 * #6958: the caller's live shares among a batch's rows (other people's personal memories), and the caller's live
 * memberships among those memories' organizations: two statements for the whole batch, whatever its size, and none when
 * no row is a candidate. Undefined for a caller the share arm refuses, which asks for neither. `roles`, when given, are
 * live shares the caller already read: they must hold every live share of the caller among the rows (the caller's whole
 * set, `findLiveMemoryShares(db, userId)`, does), since a row with no entry is judged to have none. Entries for other
 * memories are ignored.
 */
async function loadKnownShares(
  db: DbClient,
  auth: AuthContext,
  rows: ReadonlyArray<{ id: string; class: string; userId: string | null; organizationId: string | null }>,
  roles?: WholeLiveShares,
): Promise<KnownGranteeShares | undefined> {
  if (!actsAsThemselves(auth)) return undefined;
  const candidates = rows.filter((m) => m.class === 'personal' && m.userId !== auth.userId);
  const live = roles ?? await findLiveMemoryShares(db, auth.userId, candidates.map((m) => m.id));
  const orgIds = [...new Set(candidates
    .filter((m) => m.organizationId !== null && live.has(m.id)).map((m) => m.organizationId as string))];
  const liveOrgIds = orgIds.length === 0 ? new Set<string>() : new Set((await db.orgMember.findMany({
    where: { userId: auth.userId, organizationId: { in: orgIds }, ...LIVE_ORG_MEMBERSHIP },
    select: { organizationId: true },
  })).map((m) => m.organizationId));
  return { roles: live, liveOrgIds };
}

/**
 * #6352: the personal memories shared with the caller that the canonical row gate admits, for enumeration
 * (`getAccessibleMemoryIds`, `amalit_list_memories`). Empty for every caller the share arm refuses, without a query.
 * Candidates are the caller's live shares on live personal memories, read once; the decision is
 * {@link filterReadableMemoryIds}', handed those shares (#6958), so a listing never shows a share the point gate would
 * refuse (App scope included). `opts.access` and `opts.personalAppKeyIds` are the caller's own, when it has read them.
 */
export async function readableSharedMemoryIds(
  db: PrismaClient,
  auth: AuthContext,
  opts: { access?: Map<string, string>; personalAppKeyIds?: ReadonlySet<string> } = {},
): Promise<string[]> {
  auth = gateCaller(auth);
  if (!actsAsThemselves(auth)) return [];
  const roles = await findLiveMemoryShares(db, auth.userId);
  if (roles.size === 0) return [];
  return [...await filterReadableMemoryIds(db, auth, roles.keys(), { ...opts, shareRoles: roles })];
}

/**
 * Check if a caller has write access to a specific memory.
 *
 * Personal-class memories (FR-016 + 008 FR-011): strict ownership — only
 * Memory.userId can write, no ADMIN/OWNER bypass, and no platform-admin bypass. A direct owner
 * (see directMemoryOwner) needs no subscription for an explicit reference; discovery remains scoped to
 * the selected App. Delegated paths keep their App and subscription gates.
 *
 * Private-class memories (added 2026-05-24): same gates as personal in
 * this legacy access-control layer — strict ownership; the recognized direct owner bypasses
 * App isolation and AgentSubscription for explicit references (#5669). The "not shareable" semantic
 * is enforced one layer up (the MemoryShare create path rejects non-personal classes), so the
 * gates here are identical to personal's.
 *
 * Other memory classes: ADMIN/OWNER bypass + App.agent_id-derived membership +
 * AgentMemoryItem.role caps.
 */
export async function canWriteToMemory(
  db: DbClient,
  auth: AuthContext,
  memoryId: string,
  opts: MemoryGateOptions = {},
): Promise<boolean> {
  auth = gateCaller(auth);
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: MEMORY_WRITE_ROW_SELECT });
  if (!memory) return false;
  return canWriteToMemoryRow(db, auth, memory, opts);
}

/** The columns the write gate judges a row by: {@link canWriteToMemory} loads one row, {@link filterWritableMemoryIds} a batch. */
const MEMORY_WRITE_ROW_SELECT = {
  id: true, appMemberHolding: true, class: true, userId: true, userMemoryOfAgentId: true, appId: true,
  ownerUserId: true, organizationId: true, installOfAgentId: true, isInstallMemory: true,
  createdBy: true,
  // #6778: the tombstone, judged before any arm of the gate.
  deletedAt: true,
  workerOf: { select: { id: true } },
  // hadron-internal#94: the App's organization rides on the same read, for the tenant bound on the app-class arms.
  app: { select: { organizationId: true } },
} as const satisfies Prisma.MemorySelect;
type MemoryWriteRow = Prisma.MemoryGetPayload<{ select: typeof MEMORY_WRITE_ROW_SELECT }>;

interface MemoryWriteRowOptions extends ShareArmOptions {
  /** A REQUEST-SCOPED memo of `getMemoryAccess(db, auth)` for this same auth, loaded once for a batch. */
  access?: Map<string, string>;
  /** #6715: the batch's rows that are an Agent's instructions (`agentDefinitionIds`), loaded once for a platform admin. */
  definitionIds?: ReadonlySet<string>;
  /**
   * #7952: what the App-class arms ask of the caller, which is the same answer for every row of one batch, asked at most once
   * for it and only if a row reaches an arm that needs it. Each function is the rule's own call; unset (a point read), the row
   * gate asks for itself.
   */
  batchReach?: BatchWriteReach;
  /**
   * #7952: the rows of the batch a person-owned App's member writes (`personOwnedAppIdMembers.members`, the batch form of `isMember`),
   * read once. It is read without `hold`: the batch is a read of labels on the pooled client, never a write decided in a transaction
   * (that is {@link canWriteToMemory}, which still asks `isMember` with its hold).
   */
  teamSpaceMemberIds?: ReadonlySet<string>;
  /** #7952: the rows of the batch the caller's worker-session credential keeps for a write (`narrowToCredentialReach`), read once; unset, `credentialReaches` asks per row. */
  credentialKeptIds?: ReadonlySet<string>;
}

/** #7952: a lazy, once-per-batch answer. A load that rejects stays rejected for the batch (the batch fails whole, as one read does). */
interface BatchWriteReach {
  /** `workingMemoryReach.reach` for the caller: the working memories a worker's holder reaches. */
  workingMemory(): Promise<readonly string[]>;
  /** `appIdReach.participatingAppIds` for the caller. */
  participatingAppIds(): Promise<readonly string[]>;
}

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let memo: Promise<T> | undefined;
  return () => (memo ??= load());
}

/** #7952: the caller's working-memory reach, from the batch's memo when there is one. */
async function workingReach(db: DbClient, auth: AuthContext, opts: MemoryWriteRowOptions): Promise<readonly string[]> {
  return opts.batchReach ? opts.batchReach.workingMemory() : memoryAccessRules().workingMemoryReach.reach({ db, caller: auth });
}

/**
 * The write gate on a loaded row: the one rule {@link canWriteToMemory} and {@link filterWritableMemoryIds} both decide by.
 * A batch's preloads (`access`, `definitionIds`) only replace lookups this function would otherwise make for itself.
 */
async function canWriteToMemoryRow(
  db: DbClient,
  auth: AuthContext,
  memory: MemoryWriteRow,
  opts: MemoryWriteRowOptions = {},
): Promise<boolean> {
  // #1880 (S4): the holder's gates first, then a worker session's credential narrows.
  if (!await canWriteToMemoryRowAsHolder(db, auth, memory, opts)) return false;
  return opts.credentialKeptIds ? opts.credentialKeptIds.has(memory.id) : await credentialReaches(db, auth, memory.id, 'write');
}

async function canWriteToMemoryRowAsHolder(
  db: DbClient,
  auth: AuthContext,
  memory: MemoryWriteRow,
  opts: MemoryWriteRowOptions = {},
): Promise<boolean> {
  const memoryId = memory.id;
  // #6778 (cor:dmo:010:04, ruling 0195): a soft-deleted memory takes no writes, whoever the caller is and whatever access they
  // still hold, so this is judged before every arm below (a platform role, the owner, an org role, an App key, a run's signed
  // grant). The GraphQL half is `requireMemoryWriteAccess` (#6383).
  if (memory.deletedAt) return false;
  // hadron-internal#122: a key whose binding was refused writes nothing (see getMemoryAccess).
  if (refusedKeyBinding(auth)) return false;
  // #2044: an install memory has its own audience (installMemory.ts) and no
  // role shortcut below reaches it: not a platform role, not the owner arm.
  // Writes to it go through the GraphQL door (`install: { app, agent }`), which holds the
  // authority fence (Diego P2 on #2064); an inline MCP writer cannot, so it gets no write.
  if (isInstallMemoryRow(memory)) return false;

  // #5404 (cor:acl:140:02, cor:agt:010:01): the one way a USERLESS run principal writes outside what it already could, a signed
  // `memory.write` grant held by its App that covers THIS destination, judged live (it replaces ruling 0083's unsigned write grant,
  // #2484, whose rows are deleted at deploy). Additive and fail-closed: a miss falls through to every rule below unchanged. It sits
  // before the personal/private branch because that branch answers a run principal with no user false, and a private memory is
  // otherwise "categorically unavailable to every AppRun" (#1719 R5a): the memory's OWNER lifts that by signing the grant, never for
  // an encrypted one.
  if (opts.destination && await memoryAccessRules().runWriteGrant.admits({ db, caller: auth, memoryId, destination: opts.destination })) return true;

  if (memory.class === 'personal' || memory.class === 'private') {
    // #6352: a `writer` MemoryShare grantee acting as themselves (shareAdmits decides who may ask; granteeShareAccess answers).
    if (await shareAdmits(db, auth, { ...memory, id: memoryId }, opts, true)) return true;
    if (auth.userId !== memory.userId || auth.impersonation) return false;
    // #9074: another App's own personal or private memory is not written from a session of this one.
    if (refusedBySessionApp(auth, memory)) return false;
    // #1719 R5a: private is categorically unavailable to every AppRun,
    // including detached/free-standing holdings. No input or grant overrides it.
    if (memory.class === 'private' && isRunPrincipal(auth)) return false;

    // Explicit references reach the owner's own row even after the App is uninstalled (#5669).
    if (opts.explicitRef && directMemoryOwner(auth, memory.userId)) return true;

    // 034-memory-class-access: a FREE-STANDING personal/private memory
    // (app_id AND agent both NULL — user-owned, created outside any App) is
    // owner-only with no App/agent scope, so the strict-owner check above is
    // the whole gate. Mirror of canReadMemory — see the rationale there.
    if (memory.appId === null && memory.userMemoryOfAgentId === null) {
      return true;
    }

    // #1503: an explicit reference to the owner's own memory in another App
    // is evaluated as that App (see strictOwnerCallAppId).
    const callAppId = await strictOwnerCallAppId(db, auth, memory, opts);
    if (callAppId) {
      if (memory.appMemberHolding) {
        if (memory.appId !== callAppId) return false;
        return !!memory.appId && !!memory.userId && memoryAccessRules().memberHolding.licensed({ db, appId: memory.appId, userId: memory.userId });
      }
      // Per-App isolation: a session through App A cannot write the personal
      // memory at (B.id, user.id) for some other App B of the same Agent.
      // Existing rows that pre-date the migration may have appId = NULL —
      // accept them ONLY when the calling App has the memory's Agent
      // installed via AppAgent. Without that guard, an App for Agent Y could
      // satisfy the AgentSubscription check (using one of its installed
      // Agents) and then touch a legacy memory that was actually created
      // for Agent X.
      if (memory.appId !== null) {
        if (memory.appId !== callAppId) return false;
      } else {
        // Legacy row: require the calling App to have the memory's Agent
        // installed. If userMemoryOfAgentId is null (pre-005 ghost row) we
        // can't prove the match, so deny — backfilling app_id is the path
        // forward.
        //
        // Perf note: this branch performs an extra PK lookup per check
        // (N+1 for bulk operations). The cost is bounded — it only fires
        // for legacy rows with `memory.appId IS NULL`, a strictly
        // shrinking set as new writes always populate app_id. Adding a
        // request-scoped (appId, agentId) cache on AuthContext is the
        // long-term answer; deferred until the predicate retrofit
        // (Phase 2c) lands its own cache.
        if (
          !memory.userMemoryOfAgentId ||
          !(await memoryAccessRules().strictOwnerHold.legacyRowHeld({ db, callAppId, userMemoryOfAgentId: memory.userMemoryOfAgentId }))
        ) {
          return false;
        }
      }

      // AgentSubscription check uses the memory's own Agent (chk_memory_personal_agent_id
      // guarantees `userMemoryOfAgentId` is non-null for personal-class rows
      // created post-023; legacy null rows already denied above).
      if (directMemoryOwner(auth, memory.userId)) return true;
      if (!memory.userMemoryOfAgentId || !memory.userId) return false;
      if (!(await memoryAccessRules().strictOwnerHold.ownerHolds({ db, userId: memory.userId, userMemoryOfAgentId: memory.userMemoryOfAgentId }))) return false;
    }
    return true;
  }

  // spec 047: user-owned non-personal memories are owner-only, except a
  // Worker's working memory also admits its current holder. The shared Worker
  // gate checks the live casting, row shape, and matching App tenant owner.
  if (memory.ownerUserId !== null) {
    if (!auth.impersonation && auth.userId === memory.ownerUserId) return true;
    // #1764: and the team space of a user-owned App admits that App's members.
    const teamSpaceMember = opts.teamSpaceMemberIds
      ? opts.teamSpaceMemberIds.has(memoryId)
      : await memoryAccessRules().personOwnedAppIdMembers.isMember({ db, caller: auth, row: memory, hold: true });
    if (teamSpaceMember) return true;
    // #2206 case 2 (cor:dmo:050:13): a user-owned Agent's system memory is also written by whoever manages the Agent
    // (never a platform admin by that role, #6715). Only that row; every other user-owned memory stays the owner's.
    if (memory.class === 'system' && await memoryAccessRules().definitionManagers.manages({ db, caller: auth, memoryId })) return true;
    return memory.class === 'app' && (await workingReach(db, auth, opts)).includes(memoryId);
  }

  if (memory.class === 'app') {
    // hadron-internal#94: a row carrying an organization App's id under another organization is not that App's row (the
    // read fold's comparison, #92), so no arm below admits a write into it: not the session key, the Worker or per-user
    // shapes, the platform ADMIN/OWNER role, nor App participation. The write gate is never wider than the read gate.
    if (memory.app && !isAppTenantRow(memory, memory.app)) return false;
    // A session-bound App key may write only its own bound memory (the register's `boundSessionReach`, which replaces:
    // it rechecks the live App, install and memory provenance; its other admissible row, the agent's system memory, is
    // deliberately not writable).
    if (auth.appId && auth.sessionId && !auth.userId) {
      if (memory.workerOf.length > 0 || memory.userMemoryOfAgentId === null) return false;
      return memoryAccessRules().boundSessionReach.writes({ db, appId: auth.appId, sessionId: auth.sessionId, caller: auth, memoryId });
    }
    // Worker and session rows are not App-wide generic-write targets. In
    // particular, an org CONTRIBUTOR or AppMember may not turn participation
    // into a write on another principal's working/scratch memory.
    if (memory.workerOf.length > 0) {
      if (isPlatformAdmin(auth)) return true;
      return (await workingReach(db, auth, opts)).includes(memoryId);
    }
    if (memory.userMemoryOfAgentId !== null) {
      return isPlatformAdmin(auth);
    }
    if (isPlatformAdmin(auth)) return true;
    if (!auth.userId || !memory.appId) return false;
    const participating = opts.batchReach
      ? await opts.batchReach.participatingAppIds()
      : await memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth });
    return participating.includes(memory.appId);
  }

  // A bound pure App key cannot use a role shortcut to leave its session.
  // The scoped map gives non-app memories read reach at most.
  if (auth.appId && auth.sessionId && !auth.userId) return false;

  // #2206 case 1 (cor:dmo:050:13): an org-owned Agent's system memory is written by whoever manages the Agent, the
  // org's ADMINs and OWNERs, on every transport and with or without a selected App. App participation is not
  // management, and the access map below never grants this write.
  if (memory.class === 'system' && await memoryAccessRules().definitionManagers.manages({ db, caller: auth, memoryId })) return true;

  // Non-personal memory: standard checks. Per D-2026-05-21-003, when
  // auth.appId is unset (multi-App OAuth caller without selection),
  // getMemoryAccess unions across all the user's accessible Apps —
  // the access map answers the question "does the caller have RW on
  // this memory via *any* of their App memberships?"
  // hadron-internal#88: no role shortcut reaches another user's chat holding; it falls to the access map, which never holds it.
  // #6715 (QMX A, cor:dmo:050:13): never for an Agent's instructions (a `system` row a live Agent points at), whose
  // writers are decided by the shared predicate above. A `system` row no live Agent points at keeps the shortcut.
  if (!isForeignUserHolding(memory, auth.userId) && isPlatformAdmin(auth) &&
    !await isAgentDefinitionRow(db, { id: memoryId, class: memory.class }, opts.definitionIds)) return true;

  const access = opts.access ?? await getMemoryAccess(db, auth);
  return access.get(memoryId) === 'READ_WRITE';
}

/**
 * #6715 (Jamir BLIND delta P2-C on #6826): the bulk companion to {@link canWriteToMemory}, as
 * {@link filterReadableMemoryIds} is to {@link canReadMemory}. It loads the rows once, which of them are an Agent's
 * instructions once, and the access map at most once, and then asks the row gate itself for each row, so its answer is
 * the gate's for every row (install memories, user-owned rows and an Agent's instructions included). An ordinary
 * org-owned row a platform ADMIN/OWNER writes by the role costs no further query, nor does a row shared with the caller
 * (its share and the caller's membership are read once for the batch, #6958). #7952: nor does an App-class row: the
 * caller's participating Apps, working-memory reach, person-owned team-space membership and worker credential are each
 * asked once for the batch. What is left per row is an Agent's `system` row (`definitionManagers.manages`) and a grant
 * destination, neither of which a knowledge or App row reaches (the mixed-class test in `listMemoriesWriteLabel6936.test.ts` shows it).
 * The batch is for LABELS, not for authorizing a write: it reads person-owned team-space membership without `hold`, so a
 * door that decides a write inside its transaction asks {@link canWriteToMemory}. Its one caller is the list tool.
 */
export async function filterWritableMemoryIds(
  db: PrismaClient,
  auth: AuthContext,
  memoryIds: Iterable<string>,
  opts: { access?: Map<string, string> } = {},
): Promise<Set<string>> {
  auth = gateCaller(auth);
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return new Set();
  const memories = await db.memory.findMany({ where: { id: { in: ids } }, select: MEMORY_WRITE_ROW_SELECT });
  const definitionIds = isPlatformAdmin(auth) ? await agentDefinitionIds(db, memories) : undefined;
  const access = opts.access ?? await getMemoryAccess(db, auth);
  // #6958: the caller's shares and memberships among the rows, read once, so a shared row costs no lookup of its own.
  const knownShares = await loadKnownShares(db, auth, memories);
  // #7952: what the App-class arms and the worker credential ask per row is asked once for the batch, so the statement count
  // does not grow with the rows. Each is the rule's own call, the point form being the batch form of one row.
  const batchReach: BatchWriteReach = {
    workingMemory: once(() => memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })),
    participatingAppIds: once(() => memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth })),
  };
  const teamSpaceMemberIds = memories.some((m) => m.ownerUserId !== null)
    ? await memoryAccessRules().personOwnedAppIdMembers.members({ db, caller: auth, rows: memories })
    : new Set<string>();
  const credentialKeptIds = credentialIsNarrowed(auth) ? new Set(await narrowToCredentialReach(db, auth, memories.map((m) => m.id), 'write')) : undefined;
  const writable = new Set<string>();
  for (const memory of memories) {
    if (await canWriteToMemoryRow(db, auth, memory, { definitionIds, access, knownShares, batchReach, teamSpaceMemberIds, credentialKeptIds })) writable.add(memory.id);
  }
  return writable;
}

/**
 * #2206: a memory this caller may write but may not read the content of, so a write's response is concealed
 * (`concealWriteBeyondRead`) and every operation that would move or reveal existing content (move, merge,
 * search-replace, dry run included) answers as for a memory the caller cannot see. It was built (#2206) for a platform
 * admin writing a user-owned Agent's system memory without reading it; #6715 (QMT A, cor:dmo:050:13) removed that write,
 * so no caller reaches it today. It stays as the guard for any future write-without-read on that row, judged by the
 * canonical content gate. An App's install memory keeps its own audience rules (installMemory.ts) and is not answered here.
 */
export async function isWriteBeyondRead(
  db: DbClient,
  auth: AuthContext,
  memoryId: string,
): Promise<boolean> {
  auth = gateCaller(auth);
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: { class: true, ownerUserId: true, isInstallMemory: true } });
  if (!memory || memory.class !== 'system' || memory.isInstallMemory || memory.ownerUserId === null) return false;
  if (auth.userId === memory.ownerUserId) return false;
  return !(await canReadMemory(db, auth, memoryId));
}

/**
 * The columns the read gate judges a row by: {@link canReadMemory} loads one row, {@link filterReadableMemoryIds} a batch,
 * both with this one select. #7243: `deletedAt` is part of the row type, so a loader that leaves it out does not compile
 * and no row can reach {@link canReadMemoryRow} without its tombstone.
 */
const MEMORY_READ_ROW_SELECT = {
  id: true, appMemberHolding: true, class: true, userId: true, userMemoryOfAgentId: true, appId: true,
  ownerUserId: true, organizationId: true, installOfAgentId: true, isInstallMemory: true,
  createdBy: true,
  // #7243: the tombstone, judged before any arm of the gate.
  deletedAt: true,
} as const satisfies Prisma.MemorySelect;
type MemoryReadRow = Pick<
  Memory,
  'id' | 'appMemberHolding' | 'class' | 'userId' | 'userMemoryOfAgentId' | 'appId' | 'ownerUserId' | 'organizationId' | 'installOfAgentId' | 'isInstallMemory' | 'createdBy'
  | 'deletedAt'
>;

interface MemoryReadRowOptions extends ShareArmOptions {
  access?: Map<string, string>;
  /**
   * #6715 fix forward: the install memories the caller reads (`installedRow.readable`), loaded once for a batch. The set
   * form of `installedRow.audience(...).read` (pinned equal in accessRulesPointSet6153.test.ts, "installedRow"); without
   * it a batch asked one audience per install memory, so a platform admin's whole-set listing grew with the install count.
   */
  installedReadIds?: ReadonlySet<string>;
  /**
   * #6715 fix forward: among a platform admin's batch, the Agents' instructions the caller manages
   * (`definitionManagers.managed`, pinned equal to the point `manages` in accessRulesPointSet6153.test.ts), loaded once.
   */
  managedDefinitionIds?: ReadonlySet<string>;
  workerMemoryIds?: ReadonlySet<string>;
  /** #6153: a batch's answers to the strict owner's hold (`strictOwnerHold.batch`), loaded once for the batch. */
  strictOwnerHold?: StrictOwnerHoldBatch;
  /** #3306: the PUBLIC knowledge among a batch's candidates, looked up once for a principal with no user. */
  publicKnowledgeIds?: ReadonlySet<string>;
  /**
   * #5423: the ids among a batch's candidates that `readGrantReach.reach` returns for this auth, read once for the batch. When set,
   * the row gate looks the row up here instead of asking `readGrantReach.reach` for `[id]` per row; the same function judged the
   * same ids, so the admitted rows are the same. Unset (a point read), the row gate asks for itself.
   */
  grantReachIds?: ReadonlySet<string>;
  /** #5423: as `grantReachIds`, for `ownAppIdMemory.reach` over the batch's own-shaped candidates. */
  ownAppMemoryIds?: ReadonlySet<string>;
  /** #6055: the same personal-key judge, loaded once for a batch. */
  personalAppKeyIds?: ReadonlySet<string>;
  /** #6715: the batch's rows that are an Agent's instructions (`agentDefinitionIds`), loaded once for a platform admin. */
  definitionIds?: ReadonlySet<string>;
}

/**
 * #3519 (rulings 0226 + 0232, cor:cht:010:02, cor:api:000): the no-App knowledge holding `startChat` creates is read by
 * the user it serves, on MCP as on GraphQL. A pure function of the request's auth and the loaded row: never an access-map
 * entry, so enumeration, writes and `getMemoryAccess` are untouched. `createdBy` is compared with the user id only, never
 * with an App or client id (an anonymous session's memory stores an App id there). An AppRun, an App key, an
 * impersonation, and any worker session bound to the request (at init or per request) get no arm; a named binding that
 * was refused fails closed, so a worker never silently becomes its human creator (cor:agt:050:08).
 */
function readsOwnNoAppHolding(auth: AuthContext, memory: MemoryReadRow): boolean {
  if (memory.class !== 'knowledge' || memory.appId !== null || memory.userMemoryOfAgentId === null) return false;
  if (!auth.userId || memory.createdBy === null || memory.createdBy !== auth.userId) return false;
  if (auth.impersonation || isRunPrincipal(auth) || auth.appKeyId) return false;
  const binding = mcpRequestSessionContext(auth);
  return !binding.sessionId && binding.sessionBindingRefused !== true;
}

/**
 * Apply the canonical MCP memory-read gate to a row that is already loaded: the holder's gates
 * ({@link canReadMemoryRowAsHolder}), then a worker session's credential narrows (#1880 S4).
 */
async function canReadMemoryRow(
  db: DbClient,
  auth: AuthContext,
  memory: MemoryReadRow,
  opts: MemoryReadRowOptions = {},
): Promise<boolean> {
  return await canReadMemoryRowAsHolder(db, auth, memory, opts) && await credentialReaches(db, auth, memory.id, 'read');
}

async function canReadMemoryRowAsHolder(
  db: DbClient,
  auth: AuthContext,
  memory: MemoryReadRow,
  opts: MemoryReadRowOptions = {},
): Promise<boolean> {
  // #7243 (cor:dmo:010:04, cor:api:140:00): every read path treats a soft-deleted memory as not-found, whoever the caller
  // is, so this is judged before every arm below (a platform role, the owner, the strict owner, a share, an App key, a
  // run's grant). Each door answers it as it answers a memory that does not exist. A path that must see a deleted row
  // (a purge, an account merge's re-rooting, an address takeover) reads it with its own query, never through this gate.
  // The write half is #6778 (`canWriteToMemoryRow`).
  if (memory.deletedAt) return false;
  // hadron-internal#122: a key whose binding was refused reads nothing (see getMemoryAccess), named PUBLIC knowledge included.
  if (refusedKeyBinding(auth)) return false;
  // #2044: an install memory's content is its live App's participants alone.
  if (isInstallMemoryRow(memory)) {
    return opts.installedReadIds
      ? opts.installedReadIds.has(memory.id)
      : (await memoryAccessRules().installedRow.audience({ db, caller: auth, row: memory })).read;
  }
  // #5398: a pure App key reads its own App's shared app-class memory (the one predicate, READ only). Also above the
  // user-owned branch below, which would refuse a user-owned App's own memory first.
  if (memoryAccessRules().ownAppIdMemory.mayBe(auth, memory) &&
    (opts.ownAppMemoryIds ?? await memoryAccessRules().ownAppIdMemory.reach({ db, caller: auth, onlyIds: [memory.id] })).has(memory.id)) return true;
  if (memory.class === 'personal' || memory.class === 'private') {
    // #1719 R5a: private is categorically unavailable to every AppRun,
    // including detached/free-standing holdings. No input or grant overrides it.
    // #3401 D3: it runs first, before the session arm below, because a run
    // principal can carry an App and a session with no user.
    if (memory.class === 'private' && isRunPrincipal(auth)) return false;
    // #3401 (ruling 0203, cor:acl:010:02 "acting on the owner's behalf"): a
    // pure App key bound to a session reads that session's personal or private
    // memory exactly when the forced session map holds it. The map is the one
    // shared predicate (`boundSessionReach`), which re-validates the
    // binding and checks the owner, the subscription and the App + Agent
    // match; nothing here re-derives it. Impersonation never takes this arm.
    if (auth.appId && auth.sessionId && !auth.userId && !auth.impersonation) {
      return (opts.access ?? await getMemoryAccess(db, auth)).has(memory.id);
    }
    // #9906: the rule names a private row only for the App key that reads private memory; a run never gets here for a private row (above).
    if ((opts.personalAppKeyIds ?? new Set(await memoryAccessRules().personalKeyReach.reach({ db, caller: auth, onlyId: memory.id }))).has(memory.id)) return true;
    // #6352: a MemoryShare grantee acting as themselves, at either role (see shareAdmits).
    if (await shareAdmits(db, auth, memory, opts, false)) return true;
    if (auth.userId !== memory.userId || auth.impersonation) return false;
    // #9074: another App's own personal or private memory is not read from a session of this one.
    if (refusedBySessionApp(auth, memory)) return false;

    if (opts.explicitRef && directMemoryOwner(auth, memory.userId)) return true;

    // 034-memory-class-access: a FREE-STANDING personal/private memory
    // (app_id AND agent both NULL — user-owned, created outside any App) is
    // owner-only with no App/agent scope, so the strict-owner check above is
    // the whole gate. Without this short-circuit an owner operating through an
    // active App (auth.appId set) is wrongly denied their OWN memory: the
    // app_id-NULL branch below assumes a *legacy* agent-scoped row and demands
    // an installed agent, which a free-standing row (agent NULL) can't satisfy.
    if (memory.appId === null && memory.userMemoryOfAgentId === null) {
      return true;
    }

    // #1503: the same call-App rule as canWriteToMemory, so read and write agree.
    const callAppId = await strictOwnerCallAppId(db, auth, memory, opts);
    if (callAppId) {
      if (memory.appMemberHolding) {
        if (memory.appId !== callAppId) return false;
        return !!memory.appId && !!memory.userId && memoryAccessRules().memberHolding.licensed({ db, appId: memory.appId, userId: memory.userId });
      }
      // Same legacy guard as canWriteToMemory: when memory.appId is NULL,
      // require the calling App to have the memory's Agent installed via
      // AppAgent.
      if (memory.appId !== null) {
        if (memory.appId !== callAppId) return false;
      } else {
        if (!memory.userMemoryOfAgentId) return false;
        const installed = opts.strictOwnerHold
          ? opts.strictOwnerHold.legacyRowHeld(memory.userMemoryOfAgentId)
          : await memoryAccessRules().strictOwnerHold.legacyRowHeld({ db, callAppId, userMemoryOfAgentId: memory.userMemoryOfAgentId });
        if (!installed) return false;
      }

      if (directMemoryOwner(auth, memory.userId)) return true;
      if (!memory.userMemoryOfAgentId || !memory.userId) return false;
      const holds = opts.strictOwnerHold
        ? opts.strictOwnerHold.ownerHolds(memory.userMemoryOfAgentId)
        : await memoryAccessRules().strictOwnerHold.ownerHolds({ db, userId: memory.userId, userMemoryOfAgentId: memory.userMemoryOfAgentId });
      if (!holds) return false;
    }
    return true;
  }

  // #5321: a pure App key holding grant:read, or a userless run, reads a memory its App holds a live read grant for (judged at
  // use, READ only, the one judge). #5418 (Bridget's carry from #5411, option 3): BELOW the personal/private branch above, so
  // #1719 R5a and the strict-owner rules answer first whatever a grant names, and ABOVE the user-owned branch below, which
  // would refuse a user-owned knowledge or group memory such a grant names (cor:acl:140:02 form (b)). Here it is load-bearing:
  // the access map does not reach a point read of a user-owned memory, because that branch answers first. A miss falls through.
  if (isPureAppKeyShape(auth) &&
    (opts.grantReachIds ?? await memoryAccessRules().readGrantReach.reach({ db, caller: auth, onlyIds: [memory.id] })).has(memory.id)) return true;

  // The only non-owner reach into a user-owned non-strict memory is the
  // current holder of a live Worker's working memory, and the grant arm above.
  if (memory.ownerUserId !== null) {
    if (!auth.impersonation && auth.userId === memory.ownerUserId) return true;
    // #1764: and the team space of a user-owned App admits that App's members.
    if (await memoryAccessRules().personOwnedAppIdMembers.isMember({ db, caller: auth, row: memory })) return true;
    return memory.class === 'app' &&
      (opts.workerMemoryIds ?? new Set(await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth }))).has(memory.id);
  }

  if (auth.appId && auth.sessionId && !auth.userId) {
    const access = opts.access ?? await getMemoryAccess(db, auth);
    if (access.has(memory.id)) return true;
    // 0114 B: the sole outside-session exception is named PUBLIC knowledge, read-only.
    return readsPublicKnowledgeWithoutUser(auth) &&
      (opts.publicKnowledgeIds ?? await publicKnowledgeAmong(db, [memory.id])).has(memory.id);
  }

  if (readsOwnNoAppHolding(auth, memory)) return true;
  // hadron-internal#88 (cor:cht:010:02): a per-user chat holding is its creator's alone, so no role bypass, App fold or
  // organisation access map below admits anybody else. Judged by the same predicate as the record gate.
  if (isUserHolding(memory)) return false;

  // Non-personal memory: ADMIN/OWNER bypass + access map check.
  // Per D-2026-05-21-003, when auth.appId is unset (multi-App OAuth caller
  // without selection), getMemoryAccess unions across all the user's
  // accessible Apps — the access map answers "does the caller have read
  // on this memory via *any* of their App memberships?"
  // #6715 (QMT A, QMX A; cor:dmo:050:13): never for an Agent's instructions, a `system` row a live Agent points at (an
  // install memory answered above). A platform ADMIN/OWNER, by that role, does not read them; a manager reads them
  // through the access map below, which carries `definitionManagers.managed` (orgReadableMemory.ts).
  // hadron-internal#32 (cor:acl:120:01): a `system` row opens through a live Agent, as the record gate
  // (`systemMemoryReadGrants`) has it, so the role shortcut is for every other class and the rows below reach the map.
  let platformAdminOnSystemRow = false;
  if (isPlatformAdmin(auth)) {
    if (memory.class !== 'system') return true;
    // A `system` row, which the role does not open. The commonest way a platform admin still reads one is managing
    // its Agent (#6715 fix forward): ask that one question before the whole access map below, which carries the same
    // answer (`definitionManagers.managed`, orgReadableMemory.ts) among everything else the caller reaches (an App the
    // admin takes part in, for one).
    if (opts.managedDefinitionIds?.has(memory.id)) return true;
    if (!opts.access && !opts.managedDefinitionIds &&
      await memoryAccessRules().definitionManagers.manages({ db, caller: auth, memoryId: memory.id })) return true;
    platformAdminOnSystemRow = true;
  }
  // `opts.access` is a REQUEST-SCOPED memo of this same call for this same
  // auth, nothing more — a caller checking many memories at once would
  // otherwise rebuild the whole App fold per memory.
  // #6715 fix forward: for the case #6826 added (a platform admin on an Agent's instructions), one map per MCP tool call
  // (memoryAccessMemo.ts), so a tool that reads several Agents' instructions builds it once.
  const access = opts.access ?? (platformAdminOnSystemRow
    ? await memoizedMemoryAccess(db, auth, () => getMemoryAccess(db, auth))
    : await getMemoryAccess(db, auth));
  if (access.has(memory.id)) return true;
  // #3306 / ruling 0104: PUBLIC knowledge is read-only for a principal with no user, whatever its items. A point
  // answer only: the access map above never carries it, so no listing enumerates it.
  if (!readsPublicKnowledgeWithoutUser(auth)) return false;
  return (opts.publicKnowledgeIds ?? await publicKnowledgeAmong(db, [memory.id])).has(memory.id);
}

/**
 * Check if a caller has read access to a specific memory.
 *
 * Personal-class memories enforce strict ownership (FR-016) — even ADMIN/OWNER
 * cannot read another user's personal memory. The 008 per-App isolation
 * (Memory.app_id === auth.appId) also applies. Private-class memories
 * (added 2026-05-24) follow the same rules in this layer.
 */
export async function canReadMemory(
  db: DbClient,
  auth: AuthContext,
  memoryId: string,
  opts: { access?: Map<string, string> } & MemoryGateOptions = {},
): Promise<boolean> {
  // hadron-internal#82: within one tool call the same question about the same memory is asked once. Only a call whose options are the
  // two the key carries is memoized (a caller-supplied access map or a write destination changes the answer); anything else asks as before.
  const { explicitRef, withoutShare, access, destination, ...rest } = opts;
  if (access === undefined && destination === undefined && Object.keys(rest).length === 0) {
    // Keyed on the caller the gate judges (`gateCaller`: a pure App key's binding, read for this request), not on the raw connection object.
    const caller = gateCaller(auth);
    return memoizedMemoryRead(db, caller, `${memoryId}|${explicitRef ? 1 : 0}|${withoutShare ? 1 : 0}`, () => canReadMemoryAsked(db, caller, memoryId, opts));
  }
  return canReadMemoryAsked(db, auth, memoryId, opts);
}

async function canReadMemoryAsked(
  db: DbClient,
  auth: AuthContext,
  memoryId: string,
  opts: { access?: Map<string, string> } & MemoryGateOptions,
): Promise<boolean> {
  auth = gateCaller(auth);
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    select: MEMORY_READ_ROW_SELECT,
  });
  if (!memory) return false;
  // A caller-supplied App fold cannot override a bound session's hard scope.
  const sessionBoundKey = Boolean(auth.appId && auth.sessionId && !auth.userId);
  return canReadMemoryRow(db, auth, memory,
    sessionBoundKey ? { ...opts, access: await getMemoryAccess(db, auth) } : opts);
}

/**
 * Batch the canonical MCP memory-read gate across a candidate set.
 *
 * This is the bulk companion to {@link canReadMemory}: it loads Memory rows
 * once, builds the non-admin access map once, and batches the two
 * personal/private side lookups (legacy AppAgent installs and subscriptions).
 * The final decision stays in `canReadMemoryRow`, so discovery surfaces cannot
 * replace the real gate with an ownership-only predicate.
 * Callers with a narrower or multi-Agent App fold may pass it as `opts.access`.
 */
export async function filterReadableMemoryIds(
  db: DbClient,
  auth: AuthContext,
  memoryIds: Iterable<string>,
  opts: {
    access?: Map<string, string>;
    /** #6958: the caller's `personalKeyReach`, when the caller has read it already. */
    personalAppKeyIds?: ReadonlySet<string>;
    /** #6958: the caller's live shares, when the caller has read them already (`findLiveMemoryShares`). */
    shareRoles?: WholeLiveShares;
  } = {},
): Promise<Set<string>> {
  auth = gateCaller(auth);
  const ids = [...new Set(memoryIds)];
  if (ids.length === 0) return new Set();

  const memories = await db.memory.findMany({
    where: { id: { in: ids } },
    select: MEMORY_READ_ROW_SELECT,
  });

  const sessionBoundKey = Boolean(auth.appId && auth.sessionId && !auth.userId);
  // #6715: a platform admin's role shortcut skips an Agent's instructions, so the access map is needed for such a row.
  const definitionIds = isPlatformAdmin(auth) ? await agentDefinitionIds(db, memories) : undefined;
  // #6715 fix forward: the install memories' read audience once for the batch, not once per row.
  const installedReadIds = memories.some((memory) => isInstallMemoryRow(memory))
    ? new Set(await memoryAccessRules().installedRow.readable({ db, caller: auth })) : undefined;
  // #6715 fix forward: a platform admin's batch needs the access map only for an Agent's instructions the caller does not
  // manage. `managed(userId)` is inside every map built for a caller with a user (getOrgReadableMemoryIds carries it), so a
  // managed row is admitted here exactly as the map would admit it; the map, when needed, is the call's one map.
  // `definitionIds` is set exactly when `isPlatformAdmin(auth)` (above), so the `!== undefined` test below is true whenever
  // that one is: it only keeps the type honest, it does not guard a state that can occur.
  const managedDefinitionIds = !sessionBoundKey && !opts.access && isPlatformAdmin(auth) && definitionIds !== undefined && definitionIds.size > 0
    ? new Set(auth.userId
      ? await memoryAccessRules().definitionManagers.managed({ db, userId: auth.userId, onlyMemoryId: [...definitionIds] })
      : [])
    : undefined;
  const access = sessionBoundKey
    ? await getMemoryAccess(db, auth)
    : opts.access ?? (!isPlatformAdmin(auth)
      ? await getMemoryAccess(db, auth)
      : [...definitionIds!].some((id) => !managedDefinitionIds!.has(id))
        ? await memoizedMemoryAccess(db, auth, () => getMemoryAccess(db, auth))
        : undefined);
  const publicKnowledgeIds = readsPublicKnowledgeWithoutUser(auth)
    ? await publicKnowledgeAmong(db, memories.map((memory) => memory.id)) : undefined;
  const workerMemoryIds = memories.some((memory) =>
    memory.class === 'app' && memory.ownerUserId !== null && memory.ownerUserId !== auth.userId)
    ? new Set(await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth })) : undefined;
  // #5423: the two pure-key arms of the row gate, judged once for the whole batch instead of once per row. Each is the same
  // function over the same candidate ids, so a row is admitted exactly when the per-row call would have admitted it.
  const grantReachIds = memories.length > 0 && isPureAppKeyShape(auth)
    ? await memoryAccessRules().readGrantReach.reach({ db, caller: auth, onlyIds: memories.map((memory) => memory.id) }) : undefined;
  // #7552: handed in by a caller, it is used whether or not a row is personal or private; the row gate reads it only in its
  // personal-or-private arm (`memory.class === 'personal' || memory.class === 'private'`), after that arm refuses a run a private row
  // (#9906 added private: the private-reading App key's rows are in the same set), so it changes no answer.
  const personalAppKeyIds = opts.personalAppKeyIds ?? (memories.some(memory => memory.class === 'personal' || memory.class === 'private')
    ? new Set(await memoryAccessRules().personalKeyReach.reach({ db, caller: auth })) : undefined);
  const ownCandidates = memories.filter((memory) => memoryAccessRules().ownAppIdMemory.mayBe(auth, memory));
  const ownAppIds = ownCandidates.length
    ? await memoryAccessRules().ownAppIdMemory.reach({ db, caller: auth, onlyIds: ownCandidates.map((memory) => memory.id) }) : undefined;
  // #6153: the strict owner's hold, loaded once for the batch by the rule `strictOwnerHold` (core/needs.ts).
  const strictOwnerHold = auth.appId && auth.userId
    ? await memoryAccessRules().strictOwnerHold.batch({ db, appId: gateAppId(auth) ?? auth.appId, userId: auth.userId, rows: memories })
    : undefined;
  // #6352, #6958: the caller's live shares among the batch's other people's personal memories and the caller's live
  // memberships, read once for the batch (or handed in), so the share arm makes no lookup per row.
  const knownShares = await loadKnownShares(db, auth, memories, opts.shareRoles);

  const readable = new Set<string>();
  for (const memory of memories) {
    if (
      await canReadMemoryRow(db, auth, memory, {
        access,
        workerMemoryIds,
        strictOwnerHold,
        publicKnowledgeIds,
        grantReachIds,
        ownAppMemoryIds: ownAppIds,
        personalAppKeyIds,
        knownShares,
        definitionIds,
        installedReadIds,
        managedDefinitionIds,
      })
    ) {
      readable.add(memory.id);
    }
  }
  return readable;
}

/**
 * Get the set of memory IDs the caller can see: always a materialised list.
 *
 * #6715 (QMT A, QMX A; cor:dmo:050:13): this returned null ("all") for a platform ADMIN/OWNER, which every list and
 * search surface read as "no memory filter" and so handed a platform admin every Agent's instructions. It now builds
 * that caller's list the way the GraphQL `getAccessibleMemoryIds` does: every live memory except another user's
 * identity-scoped one, plus the Worker memories the caller holds, each judged by the canonical row gate
 * ({@link filterReadableMemoryIds}), which reads an Agent's system memory only for whoever manages the Agent.
 */
export async function getAccessibleMemoryIds(
  db: PrismaClient,
  auth: AuthContext,
): Promise<string[]> {
  auth = gateCaller(auth);
  if (refusedKeyBinding(auth)) return [];
  // #7552: `isPlatformAdmin` is the one test of the platform role; `amalit_run_task`'s discovery (`listRunnableMemories`) skips
  // its second row gate on the same test, because this branch has already judged every candidate with that gate.
  if (isPlatformAdmin(auth)) {
    // #8991: plus the team space and install memory of a person's App the caller is a member of, as candidates in the same
    // query; the row gate below judges them.
    const memberArm = memberAppSpaceWhere(auth);
    const all = await db.memory.findMany({
      where: { deletedAt: null, ...(memberArm ? { OR: [{ NOT: foreignIdentityScopedMemoryFilter(auth.userId) }, memberArm] } : { NOT: foreignIdentityScopedMemoryFilter(auth.userId) }) },
      select: { id: true },
    });
    const workerIds = await memoryAccessRules().workingMemoryReach.reach({ db, caller: auth });
    // #6352: the filter above leaves out other people's personal memories, so a share with this caller comes in here, as
    // it does for every other caller below. #6958: the shares are read once and join the one batch the row gate judges.
    const shareRoles = actsAsThemselves(auth) ? await findLiveMemoryShares(db, auth.userId) : undefined;
    const candidates = [...new Set([...all.map((memory) => memory.id), ...workerIds, ...(shareRoles?.keys() ?? [])])];
    const readable = await filterReadableMemoryIds(db, auth, candidates, { shareRoles });
    return candidates.filter((id) => readable.has(id));
  }

  // Per D-2026-05-21-003 advisory branch: when no active App is selected
  // but the caller is an authenticated user, getMemoryAccess unions across
  // all the user's accessible Apps. Returns [] for unauthenticated callers
  // and for users with no App memberships.
  const access = await getMemoryAccess(db, auth);
  // #6352: and the personal memories shared with a person acting as themselves that the row gate admits (App scope
  // included), so a share is findable wherever it is readable, as GraphQL's node gate already lists it. #6958: the
  // personal key's reach is read once here and passed on.
  const personalKeyIds = await memoryAccessRules().personalKeyReach.reach({ db, caller: auth });
  return [...new Set([
    ...access.keys(),
    ...personalKeyIds,
    ...await readableSharedMemoryIds(db, auth, { access, personalAppKeyIds: new Set(personalKeyIds) }),
  ])];
}

/**
 * Why a write the caller may not make was refused (#1774, #1640 DR = A item 2).
 *
 * Returns a sentence to append to the established "Write access denied"
 * message, or '' when there is nothing safe to add. A cause is named ONLY for a
 * caller who can read the memory: for anyone else the refusal stays the bare
 * text, so it never says anything about a memory the caller cannot see. The
 * text names the missing grant, never another principal or another tenant's App.
 */
const ROLE_ORDER_FOR_WRITE: Record<string, number> = { READER: 0, CONTRIBUTOR: 1, ADMIN: 2, OWNER: 3 };

export async function explainWriteRefusal(
  db: PrismaClient,
  auth: AuthContext,
  memoryId: string,
): Promise<string> {
  auth = gateCaller(auth);
  if (!(await canReadMemory(db, auth, memoryId, EXPLICIT_REF))) return '';
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    select: { class: true, appId: true, organizationId: true, ownerUserId: true, app: { select: { organizationId: true } } },
  });
  if (!memory) return '';
  // The refusal that brought us here may have been STATE, not capability (a
  // lock or a transfer in flight). A caller who can write now is owed no cause.
  if (await canWriteToMemory(db, auth, memoryId, EXPLICIT_REF)) return '';

  // hadron-internal#122: a refused binding names no cause; the tool already answered it as an unbound session.
  if (refusedKeyBinding(auth)) return '';
  if (auth.impersonation) return ' An impersonation session is a read-only support view.';
  if (isRunPrincipal(auth)) return ' An App run writes only within its own App\'s scope.';
  if (auth.appId && auth.sessionId && !auth.userId) {
    // #3401: the key now reads its session's personal/private memory, but the write question stays open
    // (cor:acl:010:04), so that refusal keeps its bare text, byte-identical to before the read arm.
    if (memory.class === 'personal' || memory.class === 'private') return '';
    return ' A session-bound App key writes only its own session memory.';
  }
  // Strict-owner and user-owned memories name no cause: their audience is the
  // owner alone, and the owner's own gates (App isolation, subscription) are not
  // something to describe to a reader.
  if (memory.class === 'personal' || memory.class === 'private' || memory.ownerUserId !== null) return '';
  if (memory.appId !== null) {
    // hadron-internal#94: an app-class row outside its App's tenant is no App's row to write (the write gate's comparison), so
    // neither participation nor joining the App would help: no hint.
    if (memory.class === 'app' && memory.app && !isAppTenantRow(memory, memory.app)) return '';
    // A participant who is refused holds the read grant only; saying "join the
    // App" would send them to something they already have.
    if (auth.userId && (await memoryAccessRules().appIdReach.participatingAppIds({ db, caller: auth })).includes(memory.appId)) {
      return ' You participate in this memory\'s App but hold only a read grant on it; writing needs a write grant (a read-write item role or the App\'s write access).';
    }
    return ' This memory belongs to an App: writing it needs participation in that App (amalit_list_apps, then amalit_set_active_app).';
  }
  if (memory.class === 'group') {
    return ' Writing a group memory needs a MemoryMember writer or owner grant on it.';
  }
  if (memory.organizationId && auth.userId) {
    const member = await db.orgMember.findFirst({
      where: { organizationId: memory.organizationId, userId: auth.userId, ...LIVE_ORG_MEMBERSHIP },
      select: { role: true },
    });
    if (member && (ROLE_ORDER_FOR_WRITE[member.role] ?? -1) < ROLE_ORDER_FOR_WRITE.CONTRIBUTOR) return ` Your org role is ${member.role}; writing org memories needs CONTRIBUTOR or above.`;
  }
  return '';
}
