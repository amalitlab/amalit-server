/**
 * The agent-memory link doors: `addMemoryToAgent`, `updateAgentMemoryRole` and `removeMemoryFromAgent`, with the
 * attach gate they share (`requireAgentMemoryGrant` and its same-App branch `sameAppAttachAdmitted`) and the pair lock
 * they take (`lockAttachmentPair`).
 *
 * Moved verbatim out of `core` (#6153): the doors from `memoryMutations` (resolvers.mutation.memory.ts) with
 * `lockAttachmentPair`, the gate from the resolver helpers (resolvers.helpers.ts). They write `agent_memory_items`,
 * which is `platform`'s, and judge on `platform`'s App installations, App management and PUBLIC-agent congruence; the
 * memory layer imports nothing from the modules above it. They keep calling `core`'s read and write gates. The composed
 * `Mutation` map spreads `agentMemoryMutations`; the fields, their gates, their lock order and their answers are
 * unchanged.
 */
import { GraphQLError } from 'graphql';
import { isLifecycleActive, type LifecycleLike } from '@hadron-memory/access-control';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { AgentNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { isAuthorizationDenial } from '../../../../auth/lib/auth/isAuthorizationDenial.js';
import { withAuthorizedMemoryTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { withoutRequestCaches } from '../../../../auth/lib/auth/authRequest.js';
import { MemoryNotFoundError } from '../../../../core/lib/asset/gate.js';
import { resolveMemoryRef } from '../../../../core/lib/entityRef/memoryRef.js';
import { subscribedAgentMemoriesAdmitted, subscribedAgentMemoryAdmitted } from '../../../../core/lib/auth/memorySubscriptionAccess.js';
import { type Context,
  type AgentMemoryRole,
  AGENT_INCLUDE,
  canReadMemoryRecord,
  holdsContentReadIndependently,
  memoryIdsHeldIndependently,
  parseAgentMemoryRole,
  requireAgentAccess,
  requireCallerIdentity,
  requireMemoryWriteAccess,
  userPrincipalOnly, type ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { tickBatch } from '../../../../core/api/graphql/schema/tickBatch.js';
import { resolveReadableAgentRef } from '../../../lib/auth/readableAgentRef.js';
import { listUnfilteredAppInstallations, lockAppInstallation } from '../../../lib/appInstallations.js';
import { managesApp } from '../../../lib/auth/appManagement.js';
import { assertLinkAllowedForPublicAgent, isExcludedFromCoveredSet } from '../../../lib/agentPublicCongruence.js';

/** A memory row as the gates below read it. */
type MemoryRow = Prisma.MemoryGetPayload<{ include: { organization: { select: { deletedAt: true } } } }>;

/**
 * The same-App attach (#1357; Holger's ruling, 2026-09-26): an appropriately
 * authorized caller may attach an App's own memory, READ-ONLY, to another
 * agent installed in that same App.
 *
 * Why it needs its own branch: the capability check excludes App-derived reach
 * on purpose — counting it let a memory reachable only through App B be
 * laundered into App A. That also made an App-scoped memory (#653: App-internal,
 * excluded from every org-wide gate) unattachable by anyone, including the
 * App's own admins, so provisioning a SECOND agent in the App could not give it
 * the App's knowledge. This admits exactly that and nothing wider:
 *
 *  - **the memory's OWN App** — `memory.appId`, never whichever App the caller
 *    happens to reach it through. That is the "no cross-App shortcut";
 *  - **the target agent is installed in that App**, which is live (not deleted,
 *    not uninstalled, its org not soft-deleted);
 *  - **the caller manages that App** (#3254; ruling 0063 A, point 4;
 *    hrn:node:hadronmemory.com:specs:cor:dmo:050:09 and :12): the shared
 *    `managesApp` predicate, so an owner-role App member counts exactly as the
 *    org's ADMINs/OWNERs and platform admins do. It is identity-scoped, so an
 *    impersonated session never manages (cor:dmo:050:12), where the earlier
 *    `requireOwnerOrOrgRole(app, 'ADMIN')` admitted an impersonated org admin
 *    inside the shared org;
 *  - **knowledge / group only**, and never a user-owned row — never a
 *    strict-owner shape;
 *  - **`read` only**, mirroring provisioning, which links App knowledge `read`
 *    and leaves writes with the org admin. This also holds for a platform
 *    admin, whose independent read capability must not bypass App scope.
 *
 * The row this admits confers no ambient authority of its own: the access fold
 * (`admissibleFoldRows`) confines an App-scoped row to its own App, so the new
 * agent reaches the memory only inside the App that owns it (#1376).
 */
async function sameAppAttachAdmitted(
  ctx: ContextBase,
  agent: { id: string; organizationId: string | null; ownerUserId: string | null },
  memory: { appId: string | null; class: string; organizationId: string | null; ownerUserId: string | null; userMemoryOfAgentId: string | null },
  // `false` for the read on the pooled connection before any anchor: the same conditions, with no row lock.
  lock: boolean,
): Promise<boolean> {
  const share = lock ? Prisma.sql`FOR SHARE` : Prisma.empty;
  if (memory.appId == null) return false;
  if (memory.class !== 'knowledge' && memory.class !== 'group') return false;
  // Legacy knowledge/group holdings with this pointer are creator-scoped,
  // even when the App owns their namespace and ownerUserId is null.
  if (memory.userMemoryOfAgentId != null) return false;
  // A spec-047 USER-owned row is strictly owner-only (@copilot, PR #1357). Its
  // owner already holds content read in their own right and never needs this
  // branch; anyone else must not get it through an App admin role.
  if (memory.ownerUserId != null) return false;
  const app = await ctx.db.app.findUnique({
    where: { id: memory.appId },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  if (!app) return false;
  // A stale appId on a transferred memory does not grant the destination
  // tenant's content to the App's installed Agents.
  if (app.organizationId !== memory.organizationId || app.ownerUserId !== memory.ownerUserId) return false;
  // deleteApp and App uninstall update the App row without removing the
  // AppAgent join. Lock and recheck lifecycle inside the attach transaction:
  // the earlier lookup identifies the row, not its authoritative live state.
  const liveApp = await ctx.db.$queryRaw<{ id: string }[]>`
    SELECT id FROM apps WHERE id = ${app.id} AND deleted_at IS NULL AND uninstalled_at IS NULL ${share}
  `;
  if (liveApp.length === 0) return false;
  if (app.organizationId != null) {
    const liveOrg = await ctx.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM organizations WHERE id = ${app.organizationId} AND deleted_at IS NULL ${share}
    `;
    if (liveOrg.length === 0) return false;
  }
  // A foreign Agent's owning org can be deleted while its AppAgent and grant
  // survive. Hold that lifecycle row through the attach decision too.
  if (agent.organizationId != null && agent.organizationId !== app.organizationId) {
    const liveAgentOrg = await ctx.db.$queryRaw<{ id: string }[]>`
      SELECT id FROM organizations WHERE id = ${agent.organizationId} AND deleted_at IS NULL ${share}
    `;
    if (liveAgentOrg.length === 0) return false;
  }
  // FOR KEY SHARE, not a plain read (@copilot, PR #1357): uninstalling DELETES
  // this join row without locking the agent or the memory, so a snapshot could
  // pass here and the uninstall commit before the grant — leaving a latent row
  // that re-activates if the agent is reinstalled. The lock makes that delete
  // wait for this transaction instead. No deadlock: uninstall takes no memory
  // or agent lock.
  const installed = lock
    ? await lockAppInstallation(ctx.db as Prisma.TransactionClient, app.id, agent.id)
    : (await listUnfilteredAppInstallations(ctx.db, app.id, agent.id))[0];
  if (!installed) return false;
  // The join can outlive a revoked/expired install license. Lock that row and
  // evaluate the same lifecycle predicate as the App access fold, so a revoke
  // cannot commit between this decision and the attached grant.
  if (app.organizationId == null) {
    if (app.ownerUserId == null) return false;
    if (app.ownerUserId !== agent.ownerUserId) {
      const license = await ctx.db.$queryRaw<LifecycleLike[]>`
        SELECT activated_at AS "activatedAt", revoked_at AS "revokedAt", expires_at AS "expiresAt"
        FROM agent_subscriptions WHERE user_id = ${app.ownerUserId} AND agent_id = ${agent.id} ${share}
      `;
      if (!license[0] || !isLifecycleActive(license[0])) return false;
    }
  } else if (app.organizationId !== agent.organizationId) {
    const license = await ctx.db.$queryRaw<LifecycleLike[]>`
      SELECT activated_at AS "activatedAt", revoked_at AS "revokedAt", expires_at AS "expiresAt"
      FROM agent_org_grants WHERE org_id = ${app.organizationId} AND agent_id = ${agent.id} FOR SHARE
    `;
    if (!license[0] || !isLifecycleActive(license[0])) return false;
  }
  // A licensed foreign Agent is permitted below for this App's read audience,
  // so the caller must explicitly manage this App as well as the Agent (#3254,
  // hrn:node:hadronmemory.com:specs:cor:dmo:050:12). Hold the deciding
  // memberships first, then judge on this transaction: a removal or demotion
  // that committed first is seen, and one arriving later waits for the grant
  // (removeAppMember holds the member row FOR UPDATE). These are the last locks
  // this gate takes; the attach's anchors are already held, as the removal's are.
  if (ctx.userId && !ctx.impersonation) {
    await ctx.db.$queryRaw`SELECT 1 FROM app_members WHERE app_id = ${app.id} AND user_id = ${ctx.userId} FOR SHARE`;
    if (app.organizationId != null) {
      await ctx.db.$queryRaw`SELECT 1 FROM org_members WHERE organization_id = ${app.organizationId} AND user_id = ${ctx.userId} FOR SHARE`;
    }
  }
  return managesApp(ctx, app, 'content');
}

/** The read an attach needs: the caller's own content read, or the same-App branch (#1357), for `read` only. */
async function attachRead(
  ctx: ContextBase,
  agent: Parameters<typeof sameAppAttachAdmitted>[1],
  memory: Parameters<typeof sameAppAttachAdmitted>[2] & { id: string },
  rawRole: string | null | undefined,
  lock: boolean,
  // #10018: the same judgment, answered from a set the caller read once (`AgentMemoryItem.viewerMayChange` asks it of every item of a list).
  held: (memoryId: string) => Promise<boolean> = (memoryId) => holdsContentReadIndependently(ctx, memoryId),
): Promise<{ canRead: boolean; sameAppRead: boolean }> {
  const independentlyReadable = await held(memory.id);
  // The ONE route by which App reach may admit an attach (#1357).
  const sameAppRead = (rawRole ?? 'read') === 'read' && (await sameAppAttachAdmitted(ctx, agent, memory, lock));
  return { canRead: independentlyReadable || sameAppRead, sameAppRead };
}

/**
 * The named memory, judged on the pooled connection before any anchor or row lock (hadron-internal#219): a memory that
 * is missing, deleted, in a deleted organization or not admitted answers `MEMORY_NOT_FOUND` (cor:api:140:03). The
 * gate inside the transaction runs as before and stays the authority.
 */
async function requireNameableMemory(
  ctx: Context,
  memoryId: string,
  ref: string,
  admits: (c: ContextBase, memory: MemoryRow) => Promise<boolean>,
): Promise<void> {
  const c = withoutRequestCaches(ctx);
  const memory = await c.db.memory.findUnique({ where: { id: memoryId }, include: { organization: { select: { deletedAt: true } } } });
  if (!memory || memory.deletedAt || memory.organization?.deletedAt || !(await admits(c, memory))) throw new MemoryNotFoundError(ref);
}

/**
 * Gate an agent-memory ATTACHMENT on the capability it grants (#1349).
 *
 * `addMemoryToAgent` / `updateAgentMemoryRole` authorize the AGENT (its owner
 * or an org ADMIN). That is necessary and not sufficient: the row they write is
 * the sole knowledge-memory write cap (`cor:dmo:050:09`) and folds into every
 * App access map, so administering an agent used to be enough to hand that
 * agent's audience read — and with `read-write`, WRITE — over a memory the
 * caller could not touch themselves. `findings:installing-an-agent-is-a-read-grant`
 * states the rule this restores: **an attach operation's gate is a read gate on
 * the attached entity.**
 *
 * Two conditions, both required:
 *
 * 1. **Tenancy.** The memory must belong to the agent's own tenant (same org,
 *    or the same owning user for a spec-047 user-owned agent), be genuinely
 *    PUBLIC, be the knowledge of an App where the Agent is live-installed
 *    and licensed (both read-only), or carry a live subscription of the Agent
 *    org up to its subscription role (#3253 / ruling0089 A).
 *    Ruling0089 A extends the earlier cross-tenant refusal only to these
 *    counted subscriptions; the ordinary tenant and same-App doors are unchanged.
 * 2. **Capability.** The caller must hold, on their own user principal, the
 *    capability being granted: the node-CONTENT read gate for `read`, and the
 *    memory write gate for `read-write`. The content gate (not the record gate)
 *    is the right one because an attach grants node content: an org member may
 *    open an app-scoped memory's RECORD while `getAccessibleMemoryIds`
 *    deliberately excludes its nodes (#653), and that gap is a same-tenant
 *    amplification a tenancy check alone cannot see.
 *
 * A caller who cannot read the memory at all is answered as if it did not exist
 * (#1316) — the refusal itself must not disclose that a guessable URN names a
 * real memory. A caller who CAN read it but may not grant what they asked for
 * gets an actionable `FORBIDDEN`, since existence is not a secret from them.
 */
export async function requireAgentMemoryGrant(
  ctx: ContextBase,
  agent: { id: string; organizationId: string | null; ownerUserId: string | null; visibility: string | null },
  memory: {
    id: string;
    class: string;
    visibility: string | null;
    userId: string | null;
    ownerUserId: string | null;
    organizationId: string | null;
    appId: string | null;
    userMemoryOfAgentId: string | null;
  },
  // The RAW role argument (@copilot, PR #1357): it is parsed only AFTER the
  // concealment decision below, so a real-but-unreadable memory cannot be told
  // from a missing one by sending an invalid role (BAD_USER_INPUT vs
  // MEMORY_NOT_FOUND). Returns the parsed role for the caller to store.
  rawRole: string | null | undefined,
  ref: string,
  // #10018: the doors take the defaults (row locks, the per-memory read judgment). The read field `AgentMemoryItem.viewerMayChange`
  // asks the same gate on the pooled connection (no lock) and answers the read judgment from a set read once per request.
  options: { lock?: boolean; held?: (memoryId: string) => Promise<boolean>; subscribed?: (memoryId: string) => Promise<boolean> } = {},
): Promise<AgentMemoryRole> {
  // Also a KNOWN mutation survivor (harness #8), for #7's reason: `self` feeds
  // only the write check below, which no reachable caller depends on today.
  const self = userPrincipalOnly(ctx);
  // The role asked for only selects the same-App branch here; it is validated after concealment.
  const { canRead, sameAppRead } = await attachRead(ctx, agent, memory, rawRole, options.lock ?? true, options.held);
  // Existence-hiding first: every refusal below this line is addressed to
  // someone who already knows the memory exists.
  if (!canRead) throw new MemoryNotFoundError(ref);
  // Both attachment mutations use this gate, including re-role on a legacy
  // AgentMemoryItem. Check class AFTER concealment: an unreadable memory must
  // still answer like a miss, without revealing its class (#1349, #1101).
  if (memory.class === 'system') {
    throw new GraphQLError('Agent system memories can only be attached via systemMemoryId, not as a memory item', { extensions: { code: 'BAD_USER_INPUT' } });
  }
  // #1101: these classes have no App audience to grant. A personal share is
  // per-user, and a private memory is not shareable.
  if (memory.class === 'personal' || memory.class === 'private') {
    throw new GraphQLError(
      memory.class === 'private'
        ? 'A private-class memory cannot be attached to an agent — an attach grants the agent’s whole audience, and this class has no audience to grant. Private memories are never shareable either, not even by their owner. If this content needs to reach an agent, it has to live in a memory whose class has readers.'
        : 'A personal-class memory cannot be attached to an agent — an attach grants the agent’s whole audience, and this class has no audience to grant. Giving another person access is the owner’s to do, not an administrator’s: createMemoryShare is the mechanism and only the owner may call it, so if you are not the owner, ask them.',
      { extensions: { code: 'UNSUPPORTED_MEMORY_CLASS', memoryId: memory.id, memoryClass: memory.class } },
    );
  }
  // An APP-class memory is App-internal and never an agent's to hold, for any
  // caller (@copilot, PR #1357): its fold would break session isolation.
  if (memory.class === 'app') {
    throw new GraphQLError('An App-class memory belongs to its App and cannot be attached to an agent.', {
      extensions: { code: 'UNSUPPORTED_MEMORY_CLASS', memoryClass: memory.class },
    });
  }
  const role = parseAgentMemoryRole(rawRole);
  // Platform ADMIN can independently read App-scoped knowledge through its
  // global branch, but the row is still App-internal. Its grant must satisfy
  // the same live-install, App-admin and read-only rule as every other caller.
  if (memory.appId != null && memory.ownerUserId == null &&
      (memory.class === 'knowledge' || memory.class === 'group') && !sameAppRead) {
    throw new GraphQLError('App-scoped knowledge can only be attached read-only to an agent installed in its App.', {
      extensions: { code: 'FORBIDDEN', reason: 'APP_SCOPED_ATTACH' },
    });
  }

  const sameTenant =
    (agent.organizationId != null && agent.organizationId === memory.organizationId) ||
    (agent.ownerUserId != null && agent.ownerUserId === memory.ownerUserId);
  // The live same-App READ branch is an App-local audience even for a licensed
  // cross-tenant Agent. createMemoryInApp provisions that same link, so the
  // generic attach path must be able to restore it for an authorized caller.
  // A PUBLIC *column* is not a public AUDIENCE (@codex, PR #1357). An
  // app-scoped row is App-internal even when marked PUBLIC (#653), and a
  // personal/private or spec-047 user-owned row is owner-only regardless — so
  // the cross-tenant exception uses the SAME covered-set predicate
  // `cor:acl:080:03` uses, not the raw column. Otherwise a platform admin, or
  // the strict owner, could attach one to an agent in another organization and
  // expose it through that agent's App map.
  const genuinelyPublic =
    memory.visibility === 'PUBLIC' &&
    !isExcludedFromCoveredSet(memory) &&
    memory.ownerUserId == null;
  const publicRead = role === 'read' && genuinelyPublic;
  // #3253 / cor:dmo:050:09: a live subscription counts exactly as canonical read, capped by its role.
  // It belongs to the Agent's org, never a different org the caller happens to administer. Other doors stay intact.
  const subscribed = !sameTenant && !publicRead && !(role === 'read' && sameAppRead) &&
    await (options.subscribed ? options.subscribed(memory.id) : subscribedAgentMemoryAdmitted(ctx.db, agent.organizationId, memory.id, role));
  if (!sameTenant && !publicRead && !(role === 'read' && sameAppRead) && !subscribed) {
    throw new GraphQLError(
      genuinelyPublic
        ? 'A PUBLIC memory from another tenant can only be attached read-only — its audience is a read audience.'
        : "This memory belongs to another tenant; attach it to an agent in its own tenant, or share it with the agent's tenant first.",
      { extensions: { code: 'FORBIDDEN', reason: 'CROSS_TENANT_ATTACH' } },
    );
  }

  if (role === 'read-write') {
    // A PUBLIC agent's audience is EVERY org that installs it (@codex, PR
    // #1357). `cor:acl:080:03` already keeps such an agent's knowledge public;
    // the missing half is that PUBLIC is a READ audience, so a read-write item
    // on a public agent hands every installer the write cap. Measured before
    // this guard: a foreign App key, holding only an AgentOrgGrant on the
    // published agent, overwrote the publisher's node. Same-tenant ownership
    // does not make that safe — the audience, not the tenancy, is what widens.
    // The App-scoped grant rule above admits read only, including for platform
    // admins. Legacy writable App-scoped links remain outside the PUBLIC
    // covered set, but this mutation cannot create or escalate one.
    // Only for a COVERED memory, exactly as publication judges it (@codex,
    // PR #1357): an App-scoped or strict-owner memory is not part of any
    // public surface — the fold confines it to its own App — so
    // assertAgentPublicAllowed ignores such links. Without the same exemption
    // here, attach-then-publish succeeded (reachable by a platform admin, who
    // can read and write an App-scoped memory) while publish-then-attach was
    // refused: one invariant, two answers depending on order.
    if (agent.visibility === 'PUBLIC' && !isExcludedFromCoveredSet(memory)) {
      throw new GraphQLError(
        'A PUBLIC agent may hold read-only knowledge only — publishing it would grant write access to every organization that installs it.',
        { extensions: { code: 'FORBIDDEN', reason: 'PUBLIC_AGENT_READ_WRITE' } },
      );
    }
    // The caller still needs independent write, even when the Agent org's subscription admits this link.
    // #3253 pins this shared guard with an org READER: that principal cannot manage the Agent through the resolver,
    // but must not gain write from a subscription cap when this helper is called. Outages are never read as denial.
    try {
      await requireMemoryWriteAccess(self, memory.id);
    } catch (error) {
      if (!isAuthorizationDenial(error)) throw error;
      throw new GraphQLError(
        'Attaching a memory read-write grants the agent write access you do not hold on it yourself.',
        { extensions: { code: 'FORBIDDEN', reason: 'INSUFFICIENT_MEMORY_CAPABILITY' } },
      );
    }
  }
  // cor:acl:080:03 — both fresh attach and legacy-row re-role can leave an
  // active item on a PUBLIC agent. Judge the locked agent and memory together
  // here so neither door can retain non-PUBLIC covered knowledge (#1357).
  await assertLinkAllowedForPublicAgent(agent.visibility, memory);
  return role;
}

/**
 * #10018: the gate `updateAgentMemoryRole` runs inside its transaction, as one function: the right on the Agent
 * (`requireAgentAccess`, ADMIN), then the attach gate (`requireAgentMemoryGrant`). The mutation calls it, and so does
 * {@link mayChangeAgentMemoryItem} (the read field `AgentMemoryItem.viewerMayChange`), so the two cannot drift. `admitAgent`
 * replaces the first step only for a list that has judged the same Agent already (the same call, read once).
 */
export async function requireAgentMemoryChange(
  ctx: ContextBase,
  agent: Parameters<typeof requireAgentMemoryGrant>[1],
  memory: Parameters<typeof requireAgentMemoryGrant>[2],
  rawRole: string | null | undefined,
  ref: string,
  options: Parameters<typeof requireAgentMemoryGrant>[5] & { admitAgent?: () => Promise<void> } = {},
): Promise<AgentMemoryRole> {
  await (options.admitAgent ?? (() => requireAgentAccess(ctx, agent, 'ADMIN')))();
  return requireAgentMemoryGrant(ctx, agent, memory, rawRole, ref, options);
}

/**
 * #10018 (cor:dmo:050:09): may this caller change this item (its retrieval mark, the level `updateAgentMemoryRole` judges
 * when it is sent no role) as that mutation would accept it? The SAME gate the mutation runs (`requireAgentMemoryChange`: the
 * right on the Agent, ADMIN, and the attach gate at `read`), called here and not copied.
 * Only a refusal is a false; any other failure propagates, as `passesAgentManageGate` does. The caller's own capability only,
 * never another person's.
 */
export async function mayChangeAgentMemoryItem(
  ctx: ContextBase,
  agent: Parameters<typeof requireAgentMemoryGrant>[1],
  memory: Parameters<typeof requireAgentMemoryGrant>[2],
  // A list asks this of every item: what it repeats per item is read once per request (see `viewerMayChangeAgentMemoryItem`).
  shared: { admitAgent?: () => Promise<void>; held?: (memoryId: string) => Promise<boolean>; subscribed?: (memoryId: string) => Promise<boolean> } = {},
): Promise<boolean> {
  try {
    await requireAgentMemoryChange(ctx, agent, memory, 'read', memory.id, { lock: false, ...shared });
    return true;
  } catch (e) {
    if (e instanceof MemoryNotFoundError) return false;
    if (e instanceof GraphQLError && CHANGE_REFUSAL_CODES.has(String(e.extensions?.code))) return false;
    throw e;
  }
}

/**
 * `AgentMemoryItem.viewerMayChange` (#10018): {@link mayChangeAgentMemoryItem} for one item of a list. What a list repeats
 * per item is read once per request, keyed by the request's context object (as `memoryReadCache`): the right on each Agent,
 * and the memories the caller holds in their own right (the judgment `requireAgentMemoryGrant` asks per memory, answered from
 * the same function's whole answer).
 */
/** The live subscriptions of an Agent's organization to the memories of a list, read in one statement per tick (key: organization, memory). */
const subscribedOf = tickBatch<string, boolean, ContextBase>(async (ctx, keys) => {
  const byOrg = new Map<string, string[]>();
  for (const key of keys) {
    const [org, memoryId] = key.split(':') as [string, string];
    byOrg.set(org, [...(byOrg.get(org) ?? []), memoryId]);
  }
  const found = new Map<string, boolean>();
  for (const [org, ids] of byOrg) for (const id of await subscribedAgentMemoriesAdmitted(ctx.db, org, ids, 'read')) found.set(`${org}:${id}`, true);
  return found;
}, false);
// What a request guarantees (#10036): the memos below are built once per request, on the request's context object. A document with several
// mutation roots that select `Agent { memoryItems { viewerMayChange } }` reuses the memo the first selection built, so a later selection can be
// STALE for that request (the caller's own capability only). Every mutation re-runs the change gate itself (`requireAgentMemoryChange`), so
// the field is a hint for a UI to hide or disable a control, never an authorization. A door that must answer fresh after it changes a right
// hands the field a fresh context (`withoutRequestCaches`).
const changeMemos = new WeakMap<object, { agents: Map<string, Promise<void>>; held?: Promise<Set<string>> }>();
export function viewerMayChangeAgentMemoryItem(
  ctx: ContextBase,
  agent: Parameters<typeof requireAgentMemoryGrant>[1] & { id: string },
  memory: Parameters<typeof requireAgentMemoryGrant>[2],
): Promise<boolean> {
  let memo = changeMemos.get(ctx);
  if (!memo) { memo = { agents: new Map() }; changeMemos.set(ctx, memo); }
  const m = memo;
  return mayChangeAgentMemoryItem(ctx, agent, memory, {
    admitAgent: () => {
      let gate = m.agents.get(agent.id);
      if (!gate) { gate = requireAgentAccess(ctx, agent, 'ADMIN'); m.agents.set(agent.id, gate); }
      return gate;
    },
    subscribed: (memoryId) => agent.organizationId == null ? Promise.resolve(false) : subscribedOf(ctx, `${agent.organizationId}:${memoryId}`),
    held: async (memoryId) => (await (m.held ??= memoryIdsHeldIndependently(ctx).then((ids) => new Set(ids)))).has(memoryId),
  });
}

/** The codes the two gates refuse with (a class with no audience, a tenancy or capability refusal, no right on the Agent). */
const CHANGE_REFUSAL_CODES = new Set(['FORBIDDEN', 'UNAUTHENTICATED', 'BAD_USER_INPUT', 'UNSUPPORTED_MEMORY_CLASS']);

/**
 * Lock the (memory, agent) pair an attachment depends on, then re-read both
 * inside the transaction (#1349, @codex on PR #1357).
 *
 * `requireAgentMemoryGrant` decides from a memory's VISIBILITY and tenancy and
 * from the agent's VISIBILITY — three values another in-flight mutation may be
 * changing. Read outside the write's transaction, every one of those checks is
 * a check-then-act race:
 *
 *   - an attach reads the memory while it is PUBLIC, `updateMemory` narrows it
 *     and finds no link to revoke, then the attach writes its grant from the
 *     stale PUBLIC snapshot — a live foreign link to a now-private memory;
 *   - an attach reads the agent as non-PUBLIC while `updateAgent` publishes it
 *     and sees no read-write item — a PUBLIC agent holding write knowledge.
 *
 * Both writers already take `FOR UPDATE` on their own row (`updateMemory` on
 * the memory, `updateAgent` on the agent), so taking BOTH here serializes the
 * attach behind whichever is in flight and makes the re-read authoritative.
 *
 * LOCK ORDER IS MEMORY, THEN AGENT, and it matters: a pair of transactions
 * taking the same two rows in opposite orders deadlocks. No other path locks an
 * agent row and then a memory row (`updateAgent` syncs its system memory in a
 * SEPARATE transaction), so this order is consistent with what exists.
 */
async function lockAttachmentPair(
  tx: Prisma.TransactionClient,
  memoryId: string,
  agentId: string,
  // The caller's own refs, for the miss errors below.
  refs: { memoryRef: string; agentRef: string },
) {
  await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memoryId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} FOR UPDATE`;
  const memory = await tx.memory.findUniqueOrThrow({
    where: { id: memoryId },
    select: {
      deletedAt: true,
      id: true,
      class: true,
      visibility: true,
      appId: true,
      userId: true,
      ownerUserId: true,
      organizationId: true,
      userMemoryOfAgentId: true,
    },
  });
  const agent = await tx.agent.findUniqueOrThrow({
    where: { id: agentId },
    select: { id: true, organizationId: true, ownerUserId: true, visibility: true, deletedAt: true },
  });
  // LIVENESS under the lock (@copilot, PR #1357). The resolvers refused a
  // deleted row only BEFORE the transaction, so a concurrent deleteAgent — or a
  // memory soft-delete — committing in between would otherwise get a grant
  // written onto a row that no longer exists. Answered exactly as the
  // resolvers answer a miss, agent first as they resolve.
  if (agent.deletedAt) throw new AgentNotFoundError(refs.agentRef);
  if (memory.deletedAt) throw new MemoryNotFoundError(refs.memoryRef);
  return { memory, agent };
}

export const agentMemoryMutations = {
    // ── Agent management ──────────────────────────────────────────────────

    addMemoryToAgent: async (
      _: unknown,
      { agentRef, memoryRef, role, retrieval }: { agentRef: string; memoryRef: string; role?: string; retrieval?: boolean | null },
      ctx: Context,
    ) => {
      requireCallerIdentity(ctx);
      // 007-entity-id-or-urn: agentId and memoryId may be IDs, bare URNs,
      // or prefixed URNs. Resolve both to definite IDs before any
      // subsequent checks. #1944: the Agent through the read gate, so one
      // the caller can't read answers as absent.
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      const resolvedAgentId = agent.id;
      // cor:api:140:02: the right on the Agent is judged before the memory ref is resolved.
      await requireAgentAccess(ctx, agent, 'ADMIN');
      const { id: resolvedMemoryId } = await resolveMemoryRef(ctx.db, memoryRef);
      // #1349: the role is validated before anything is stored (the column is
      // a free String, so an unknown value used to persist as an inert grant)
      // — by the gate below, AFTER its concealment decision (@copilot, PR #1357).
      // #1349 — the gate and the write are ONE transaction, over locked rows
      // (see lockAttachmentPair). Everything the gate decides from — the
      // memory's visibility and tenancy, the agent's visibility — is re-read
      // under those locks, so no concurrent narrowing or publication can be
      // stale by the time the grant is persisted.
      await requireNameableMemory(ctx, resolvedMemoryId, memoryRef,
        async (c, memory) => (await attachRead(c, agent, memory, role, false)).canRead);
      let lockedPair: Awaited<ReturnType<typeof lockAttachmentPair>>;
      let grantedRole: Awaited<ReturnType<typeof requireAgentMemoryGrant>>;
      await withAuthorizedMemoryTx(
        ctx, resolvedMemoryId,
        [
          { kind: 'agent', id: resolvedAgentId },
          ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
          ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
        ],
        async (txCtx) => {
          if (lockedPair.agent.organizationId !== agent.organizationId ||
              lockedPair.agent.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          await requireAgentAccess(txCtx, lockedPair.agent, 'ADMIN');
          grantedRole = await requireAgentMemoryGrant(txCtx, lockedPair.agent, lockedPair.memory, role, memoryRef);
        },
        async (tx) => {
          // #3951 (Jorge's blind P2 7 on #7373): a soft-deleted item (the congruence sweep's detach) revived here
          // starts unmarked unless this call marks it; only a live item keeps its mark when the argument is omitted.
          const prior = retrieval == null
            ? await tx.agentMemoryItem.findUnique({
              where: { agentId_memoryId: { agentId: resolvedAgentId, memoryId: resolvedMemoryId } },
              select: { deletedAt: true },
            })
            : null;
          const mark = retrieval != null ? retrieval : prior?.deletedAt != null ? false : undefined;
          await tx.agentMemoryItem.upsert({
        where: { agentId_memoryId: { agentId: resolvedAgentId, memoryId: resolvedMemoryId } },
        create: {
          agentId: resolvedAgentId,
          memoryId: resolvedMemoryId,
          role: grantedRole,
          // #3951 (cor:dmo:050:09): the retrieval mark rides the attach and its gate above, which already requires
          // read access to the memory; omitted is unmarked on a new or revived item and unchanged on a live one.
          retrieval: retrieval === true,
          createdBy: ctx.userId ?? ctx.clientId ?? null,
        },
        update: {
          role: grantedRole,
          ...(mark !== undefined ? { retrieval: mark } : {}),
          deletedAt: null,
          deletedBy: null,
          updatedAt: new Date(),
          updatedBy: ctx.userId ?? ctx.clientId ?? null,
        },
          });
        },
        { lockMode: 'exclusive', afterLock: async (tx) => {
          lockedPair = await lockAttachmentPair(tx, resolvedMemoryId, resolvedAgentId, { memoryRef, agentRef });
        } },
      );
      return ctx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId }, include: AGENT_INCLUDE });
    },

    updateAgentMemoryRole: async (
      _: unknown,
      { agentRef, memoryRef, role, retrieval }: { agentRef: string; memoryRef: string; role?: string | null; retrieval?: boolean | null },
      ctx: Context,
    ) => {
      // #3951 (cor:dmo:050:09): with no role the item keeps its role and the caller is judged at `read`, the level the
      // retrieval mark needs; a role, when sent, is judged as before.
      const keepRole = role == null;
      // #1944: an Agent the caller can't read answers as absent.
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      const resolvedAgentId = agent.id;
      // cor:api:140:02: the right on the Agent is judged before the memory ref is resolved.
      await requireAgentAccess(ctx, agent, 'ADMIN');
      const { id: resolvedMemoryId } = await resolveMemoryRef(ctx.db, memoryRef);
      // #1349: re-role is its own escalation path — an existing `read` row
      // becomes the write cap here — so the NEW role gets the same memory-side
      // gate as a fresh attach, not merely the agent gate. The new role is
      // parsed by that gate, after its concealment decision (@copilot, PR #1357).
      // #1349 — gate and write in ONE transaction over locked rows, for the
      // same reason as addMemoryToAgent: a re-role to `read-write` racing an
      // `updateAgent(visibility: PUBLIC)` could otherwise leave a PUBLIC agent
      // holding write knowledge, with both guards having passed.
      await requireNameableMemory(ctx, resolvedMemoryId, memoryRef,
        async (c, memory) => (await attachRead(c, agent, memory, keepRole ? 'read' : role, false)).canRead);
      let lockedPair: Awaited<ReturnType<typeof lockAttachmentPair>>;
      let grantedRole: Awaited<ReturnType<typeof requireAgentMemoryGrant>>;
      const updated = await withAuthorizedMemoryTx(
        ctx, resolvedMemoryId,
        [
          { kind: 'agent', id: resolvedAgentId },
          ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
          ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
        ],
        async (txCtx) => {
          if (lockedPair.agent.organizationId !== agent.organizationId ||
              lockedPair.agent.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          grantedRole = await requireAgentMemoryChange(txCtx, lockedPair.agent, lockedPair.memory, keepRole ? 'read' : role, memoryRef);
          // After the gate and its concealment, so the refusal says nothing about a memory the caller cannot read.
          if (keepRole && retrieval == null) {
            throw new GraphQLError('Send role, retrieval or both.', { extensions: { code: 'BAD_USER_INPUT' } });
          }
        },
        async (tx) => {
      // #501: only a LIVE grant is updatable — updateMany + deletedAt:null
      // (findUnique on the composite PK can't filter soft-deletes; the
      // requireOrgRole-pattern rule from findings:revoked-membership-auth-
      // gates, PR-512 review). Zero rows = typed NOT_FOUND, never a raw
      // P2025 → 500; a soft-deleted grant stays inactive until
      // addMemoryToAgent resurrects it.
          return tx.agentMemoryItem.updateMany({
        where: { agentId: resolvedAgentId, memoryId: resolvedMemoryId, deletedAt: null },
        // #1349: stamp the actor. Before this the row recorded WHO escalated it
        // nowhere, so a later audit could not tell an original grant from a
        // re-role — which is what made a delegator-attribution containment
        // strategy unworkable.
        // #3951: the retrieval mark, under the same gate as the role (omitted: unchanged).
        data: { ...(keepRole ? {} : { role: grantedRole }), ...(retrieval != null ? { retrieval } : {}), updatedBy: ctx.userId ?? ctx.clientId ?? null },
          });
        },
        { lockMode: 'exclusive', afterLock: async (tx) => {
          lockedPair = await lockAttachmentPair(tx, resolvedMemoryId, resolvedAgentId, { memoryRef, agentRef });
        } },
      );
      if (updated.count === 0) {
        throw new GraphQLError(
          'No active grant exists for this agent+memory pair — use addMemoryToAgent to create one.',
          { extensions: { code: 'NOT_FOUND' } },
        );
      }
      return ctx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId }, include: AGENT_INCLUDE });
    },

    removeMemoryFromAgent: async (
      _: unknown,
      { agentRef, memoryRef }: { agentRef: string; memoryRef: string },
      ctx: Context,
    ) => {
      requireCallerIdentity(ctx);
      // #1944: an Agent the caller can't read answers as absent.
      const agent = await resolveReadableAgentRef(ctx, agentRef);
      const resolvedAgentId = agent.id;
      // cor:api:140:02: the right on the Agent is judged before the memory ref is resolved.
      await requireAgentAccess(ctx, agent, 'ADMIN');
      const { id: resolvedMemoryId } = await resolveMemoryRef(ctx.db, memoryRef);
      // The Agent's admin may take away a link it holds to a memory that still exists in a live organization, whether or not
      // the caller can open that memory. A memory that is deleted, or in a deleted organization, is refused as missing before
      // this check runs (requireNameableMemory), so a link to one is not removable here. Without a link, only a memory the
      // caller can open is named.
      // The link probe does not filter `deletedAt`, on purpose: a link row that is itself marked deleted still admits the
      // call, and the deleteMany below removes it for good.
      await requireNameableMemory(ctx, resolvedMemoryId, memoryRef, async (c, memory) =>
        (await c.db.agentMemoryItem.findUnique({
          where: { agentId_memoryId: { agentId: resolvedAgentId, memoryId: resolvedMemoryId } },
          select: { agentId: true },
        })) !== null || canReadMemoryRecord(c, memory));
      let lockedPair: Awaited<ReturnType<typeof lockAttachmentPair>>;
      await withAuthorizedMemoryTx(
        ctx, resolvedMemoryId,
        [
          { kind: 'agent', id: resolvedAgentId },
          ...(agent.organizationId ? [{ kind: 'org' as const, id: agent.organizationId }] : []),
          ...(agent.ownerUserId ? [{ kind: 'user' as const, id: agent.ownerUserId }] : []),
        ],
        async (txCtx) => {
          if (lockedPair.agent.organizationId !== agent.organizationId ||
              lockedPair.agent.ownerUserId !== agent.ownerUserId) {
            throw new Error('Agent ownership changed; retry the operation');
          }
          await requireAgentAccess(txCtx, lockedPair.agent, 'ADMIN');
        },
        async (tx) => {
          const { count } = await tx.agentMemoryItem.deleteMany({ where: { agentId: resolvedAgentId, memoryId: resolvedMemoryId } });
          if (count === 0) {
            throw new GraphQLError('No grant exists for this agent and memory.', { extensions: { code: 'NOT_FOUND' } });
          }
        },
        { lockMode: 'exclusive', afterLock: async (tx) => {
          lockedPair = await lockAttachmentPair(tx, resolvedMemoryId, resolvedAgentId, { memoryRef, agentRef });
        } },
      );
      return ctx.db.agent.findUniqueOrThrow({ where: { id: resolvedAgentId }, include: AGENT_INCLUDE });
    },
};
