import { listAppInstallations } from './appInstallations.js';
/**
 * cor:acl:080:03 — the Agent-PUBLIC congruence invariant.
 *
 * An Agent may be `visibility = PUBLIC` only when every memory in its COVERED
 * SET is itself `visibility = PUBLIC`. The covered set is the memories linked
 * via an ACTIVE `AgentMemoryItem`, EXCLUDING memories that can never be part of
 * an agent's public surface:
 *   - per-user personal/private (`class IN ('personal','private')`) — owner-only
 *     by class, never PUBLIC;
 *   - user-owned (`ownerUserId != null`) — strict-owner, never publicly readable;
 *   - legacy per-user holdings (`userMemoryOfAgentId != null`) — scoped to
 *     their creator even if visibility is PUBLIC;
 *   - app-scoped (`appId != null`) — App-internal even at `visibility=PUBLIC`
 *     (#653: `effectiveAccess` blocks public read via `!isAppScopedShared`), so
 *     it is never publicly readable regardless of its visibility value.
 * The agent's system memory is `class='system'` (visibility is always NULL —
 * `chk_memory_visibility_class`) and is governed by its class, NOT this check;
 * it is linked via `Agent.systemMemoryId`, never `AgentMemoryItem`.
 *
 * Enforced at WRITE time on both sides so a read may trust `Agent.visibility ===
 * PUBLIC` alone (Phase-3 `hasPublicResources`) without walking the agent's
 * memories:
 *   - setting an agent PUBLIC (updateAgent),
 *   - un-PUBLIC-ing a covered memory linked to a PUBLIC agent (updateMemory),
 *   - linking a covered non-PUBLIC memory to a PUBLIC agent (addMemoryToAgent).
 */
import { GraphQLError } from 'graphql';
import type { PrismaClient, Prisma } from '../../../generated/prisma/index.js';
import { activeAgentInstallLicenseIds } from './appAgent.js';
import type { MemoryVisibilityChange } from '../../core/needs.js';

import type { DbClient as Db } from '../../../shared/integrations/db/dbClient.js';
import { AGENT_LINK_MEMORY_LIVE } from '../../core/lib/agentLinkMemoryLive.js';

const badInput = (message: string) =>
  new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });

/**
 * True when a memory is excluded from the covered set (never publicly readable).
 *
 * Exported since #1349: the agent-attachment gate needs the SAME notion of
 * "genuinely public audience". A `visibility = 'PUBLIC'` column alone does not
 * mean it — app-scoped rows are App-internal (#653), and strict-owner
 * classes or user-owned rows remain owner-only whatever the column says.
 */
export function isExcludedFromCoveredSet(memory: {
  class: string;
  appId: string | null;
  ownerUserId: string | null;
  userMemoryOfAgentId: string | null;
}): boolean {
  return (
    memory.class === 'personal' ||
    memory.class === 'private' ||
    memory.appId != null ||
    memory.ownerUserId != null ||
    memory.userMemoryOfAgentId != null
  );
}

/**
 * The agent's covered-set memories that would VIOLATE congruence — active
 * `AgentMemoryItem` links to non-excluded memories that are not PUBLIC.
 */
export async function nonPublicLinkedMemories(
  db: Db,
  agentId: string,
): Promise<{ id: string; name: string }[]> {
  return db.memory.findMany({
    where: {
      // #9075: the same live predicate as the Agent's memory list (AGENT_LINK_MEMORY_LIVE: not deleted and not owned by a
      // soft-deleted organization), so publishing is never refused over a link that list hides; and the same as the
      // read-write check in `assertAgentPublicAllowed`, which keeps the two guards agreeing on which links count.
      ...AGENT_LINK_MEMORY_LIVE,
      class: { notIn: ['personal', 'private'] }, // per-user owner-only: excluded
      appId: null, // app-scoped: App-internal even if PUBLIC (#653) — excluded
      ownerUserId: null, // spec-047 user-owned: strict-owner even if PUBLIC
      userMemoryOfAgentId: null, // legacy per-user holding: creator-only
      visibility: { not: 'PUBLIC' },
      agentItems: { some: { agentId, deletedAt: null, role: { in: ['read', 'read-write'] } } },
    },
    select: { id: true, name: true },
  });
}

/**
 * Guard for setting an agent PUBLIC: reject if any covered-set memory is not
 * PUBLIC. Call before persisting `visibility = PUBLIC`.
 */
export async function assertAgentPublicAllowed(db: Db, agentId: string): Promise<void> {
  // #1349 (@codex, PR #1357) — the WRITE half of congruence. A PUBLIC agent's
  // audience is every org that installs it, and PUBLIC is a READ audience, so a
  // `read-write` item would hand each installer the write cap on the
  // publisher's own memory. Checked here as well as at attach time, because
  // either side can move: an agent with read-write knowledge must not become
  // PUBLIC, just as a PUBLIC agent must not be given read-write knowledge.
  const writable = await db.agentMemoryItem.findMany({
    // Same predicate shape as nonPublicLinkedMemories, deliberately (@codex,
    // PR #1357):
    //  - `memory.deletedAt: null` — an item pointing at a soft-deleted memory
    //    grants no capability, so counting it would refuse publication forever
    //    over a link that cannot confer anything;
    //  - the COVERED-SET exclusions — a personal/private or app-scoped item is
    //    outside a PUBLIC agent's public surface by #653/`cor:acl:080:03`, so a
    //    legitimate read-write app-scoped link must not block publication while
    //    the sibling congruence checks are happily allowing it. Two guards
    //    disagreeing about which links count is the drift, not the safety.
    where: {
      agentId,
      deletedAt: null,
      role: 'read-write',
      memory: {
        ...AGENT_LINK_MEMORY_LIVE, // #9075: with nonPublicLinkedMemories below; the Agent's memory list hides what this leaves out
        class: { notIn: ['personal', 'private'] },
        appId: null,
        ownerUserId: null,
        userMemoryOfAgentId: null,
      },
    },
    select: { memory: { select: { name: true } } },
  });
  if (writable.length > 0) {
    const names = writable.map((w: { memory: { name: string } }) => w.memory.name).join(', ');
    throw badInput(
      `Cannot make this agent PUBLIC: it holds read-write knowledge (${names}). ` +
        `A PUBLIC agent may hold read-only knowledge only — every organization that ` +
        `installs it would receive that write access. Downgrade the link to read, or ` +
        `unlink it first (cor:acl:080:03).`,
    );
  }
  const bad = await nonPublicLinkedMemories(db, agentId);
  if (bad.length === 0) return;
  const names = bad.map((m) => m.name).join(', ');
  throw badInput(
    `Cannot make this agent PUBLIC: it links ${bad.length} non-public ` +
      `memor${bad.length === 1 ? 'y' : 'ies'} (${names}). Make ${bad.length === 1 ? 'it' : 'them'} ` +
      `PUBLIC first, or unlink — a PUBLIC agent may reference only PUBLIC knowledge (cor:acl:080:03).`,
  );
}

/**
 * Guard for the reverse side (un-PUBLIC-ing a memory): reject if a COVERED
 * memory whose visibility is about to become non-PUBLIC is linked to any PUBLIC
 * agent. Excluded memories (per-user, app-scoped) never block. Pass the memory
 * row (class + appId) and its INTENDED next visibility.
 */
export async function assertMemoryVisibilityChangeAllowed(
  db: Db,
  memory: {
    id: string;
    class: string;
    appId: string | null;
    organizationId: string | null;
    ownerUserId: string | null;
    userMemoryOfAgentId: string | null;
  },
  nextVisibility: string | null | undefined,
): Promise<void> {
  if (isExcludedFromCoveredSet(memory)) return; // not part of any public surface
  if (nextVisibility === 'PUBLIC') return; // still public — congruence preserved
  // Only a PUBLIC agent in the memory's OWN tenant blocks the narrowing
  // (@copilot, PR #1357). A FOREIGN one holds a link that only PUBLIC ever
  // justified, which `revokeLinksForeignToTenant` removes in this same
  // transaction — counting it here would refuse before that sweep runs,
  // handing another tenant a veto over the owner's own visibility setting.
  const sameTenant: Prisma.AgentWhereInput[] = [];
  if (memory.organizationId != null) sameTenant.push({ organizationId: memory.organizationId });
  if (memory.ownerUserId != null) sameTenant.push({ ownerUserId: memory.ownerUserId });
  if (sameTenant.length === 0) return;
  // #9075, left on purpose: this guard is about the ONE memory given (`memory.id`) losing PUBLIC and returns no memory, so the
  // link filter AGENT_LINK_MEMORY_LIVE does not apply: the memory's own organization is not what it asks.
  const publicAgent = await db.agent.findFirst({
    where: {
      deletedAt: null,
      visibility: 'PUBLIC',
      OR: sameTenant,
      memoryItems: { some: { memoryId: memory.id, deletedAt: null, role: { in: ['read', 'read-write'] } } },
    },
    select: { name: true },
  });
  if (publicAgent) {
    throw badInput(
      `Cannot make this memory non-public: it is knowledge of the PUBLIC agent ` +
        `"${publicAgent.name}". Make the agent non-public first, or unlink the memory ` +
        `(cor:acl:080:03).`,
    );
  }
}

/**
 * Revoke the agent links that are FOREIGN to a memory's CURRENT tenant, when
 * the memory is no longer PUBLIC (#1349, @codex on PR #1357).
 *
 * Two things make a live link foreign: the memory leaving PUBLIC (the
 * cross-tenant read exception that justified it is gone), and the memory moving
 * to a DIFFERENT tenant (links to the source tenant are now outsiders'). Both
 * are evaluated from the post-write row, so either trigger is handled by the
 * same predicate.
 *
 * `requireAgentMemoryGrant` lets another tenant attach a PUBLIC memory
 * read-only, because a public audience is exactly what PUBLIC means. That
 * permission is evaluated once, at attach time — so when the owner later makes
 * the memory ORGANIZATION-visible, every access fold keeps trusting the stored
 * row and the foreign App keeps reading nodes that are no longer public.
 * Measured before this sweep: a foreign App key read the content unchanged
 * after the owner narrowed it.
 *
 * The owner's change WINS rather than being blocked: refusing the narrowing
 * would hand a foreign tenant a veto over the publisher's own visibility
 * setting. (That is why this is not simply another clause in
 * `assertMemoryVisibilityChangeAllowed`, whose PUBLIC-agent rule is a genuine
 * refusal.) Ordinary same-tenant links survive; they never depended on PUBLIC.
 *
 * A legacy writable link on a PUBLIC agent is also revoked, even when the
 * post-transfer memory and agent share a tenant. New links cannot take that
 * shape, but a transfer must restore the invariant for old rows.
 * A read link to the memory's own App remains valid for an Agent with a live,
 * licensed install there, even when that Agent belongs to another tenant.
 * The App confines its audience; createMemoryInApp provisions exactly this
 * link for cross-org installs. A moved memory whose tenant no longer matches
 * its App receives no such exemption.
 *
 * Soft-delete, not hard: the row is an audit record of a grant that once
 * existed, and `addMemoryToAgent` resurrects it if the memory becomes PUBLIC
 * again and someone re-attaches deliberately.
 */
export async function revokeLinksForeignToTenant(
  db: Db,
  memory: {
    id: string;
    organizationId: string | null;
    ownerUserId: string | null;
    visibility: string | null;
    class: string;
    appId: string | null;
    userMemoryOfAgentId: string | null;
  },
  actor: string | null,
): Promise<number> {
  // Takes the memory's state AFTER the write (@codex, PR #1357). Classifying
  // "foreign" against the pre-update row read tenancy from the OLD
  // organization, so a memory TRANSFERRED to another tenant kept its source
  // tenant's links alive — they looked same-tenant against the org it had just
  // left. This is also why the caller must fire on an org change, not only on
  // a visibility change: a transfer makes existing links foreign without
  // touching visibility at all.
  // PUBLIC justifies a cross-tenant READ link and nothing more — that is
  // exactly the exception `requireAgentMemoryGrant` grants. So a still-PUBLIC
  // memory keeps its foreign READ links, but a foreign WRITABLE one is never
  // justified by PUBLIC and must go (@codex P1, PR #1357): a PUBLIC memory
  // carrying a same-tenant read-write item and then TRANSFERRED to another
  // organization left that item live and writable from what is now a foreign
  // tenant, because this early return skipped the sweep entirely.
  //
  // "PUBLIC" here means a genuine public AUDIENCE — the same predicate the
  // attach gate uses — not the raw column (@copilot, PR #1357). An App-scoped
  // or user-owned row marked PUBLIC has no cross-tenant audience, so none of
  // its foreign links (read ones included) was ever justified.
  const writableOnly =
    memory.visibility === 'PUBLIC' && !isExcludedFromCoveredSet(memory) && memory.ownerUserId == null;
  // #9075, NEVER filtered on AGENT_LINK_MEMORY_LIVE: this REVOKES the links another tenant may no longer hold. A link it skipped
  // (its memory's organization is soft-deleted) would stay live and give access again if the organization were restored.
  // Revocations and locks see every live link row on purpose (cor:dmo:010:05, cor:api:140:03).
  const links = await db.agentMemoryItem.findMany({
    where: {
      memoryId: memory.id,
      deletedAt: null,
      ...(writableOnly ? { role: 'read-write' } : {}),
    },
    select: { id: true, role: true, agentId: true, agent: { select: { organizationId: true, ownerUserId: true, visibility: true } } },
  });
  const appKnowledge = memory.appId != null && (memory.class === 'knowledge' || memory.class === 'group') &&
    memory.userMemoryOfAgentId == null;
  let appTenantMismatch = false;
  let licensedAppReaders = new Set<string>();
  if (appKnowledge && memory.appId != null) {
    const app = await db.app.findUnique({
      where: { id: memory.appId },
      select: { organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
    });
    appTenantMismatch = !!app &&
      (app.organizationId !== memory.organizationId || app.ownerUserId !== memory.ownerUserId);
    if (app && !appTenantMismatch && app.deletedAt == null && app.uninstalledAt == null) {
      const readerIds = links.filter((link) => link.role === 'read').map((link) => link.agentId);
      const installs = readerIds.length === 0 ? [] : (await listAppInstallations(db,memory.appId)).filter(row=>readerIds.includes(row.agentId));
      licensedAppReaders = await activeAgentInstallLicenseIds(db, app, installs.map((row) => row.agent));
    }
  }
  const invalid = links.filter((l) => {
    const sameTenant =
      (l.agent.organizationId != null && l.agent.organizationId === memory.organizationId) ||
      (l.agent.ownerUserId != null && l.agent.ownerUserId === memory.ownerUserId);
    // A destination-tenant PUBLIC agent can carry a legacy writable link
    // created before the attach gate. A PUBLIC memory transfer must not retain
    // that link merely because the transfer makes the agent same-tenant.
    const publicAgentWriter =
      l.role === 'read-write' && l.agent.visibility === 'PUBLIC' &&
      !isExcludedFromCoveredSet(memory);
    return appTenantMismatch ||
      (!sameTenant && !(l.role === 'read' && licensedAppReaders.has(l.agentId))) || publicAgentWriter;
  });
  if (invalid.length === 0) return 0;
  const result = await db.agentMemoryItem.updateMany({
    where: { id: { in: invalid.map((f) => f.id) }, deletedAt: null },
    data: { deletedAt: new Date(), deletedBy: actor },
  });
  return result.count;
}

/**
 * Guard for linking a memory to an agent: reject if the target agent is PUBLIC
 * and the memory is a COVERED, non-PUBLIC memory. Excluded memories (per-user,
 * app-scoped) may always be linked. `memory` is the row being linked.
 */
export async function assertLinkAllowedForPublicAgent(
  agentVisibility: string | null,
  memory: { class: string; appId: string | null; ownerUserId: string | null; userMemoryOfAgentId: string | null; visibility: string | null },
): Promise<void> {
  if (agentVisibility !== 'PUBLIC') return;
  if (isExcludedFromCoveredSet(memory)) return; // strict-owner / app-scoped: allowed
  if (memory.visibility === 'PUBLIC') return;
  throw badInput(
    `Cannot link a non-public memory to a PUBLIC agent — a PUBLIC agent may ` +
      `reference only PUBLIC knowledge. Make the memory PUBLIC first, or make the ` +
      `agent non-public (cor:acl:080:03).`,
  );
}

/**
 * #6153: `core`'s slot `beforeMemoryVisibilityChange` (`core/needs.ts`): the check above, before `updateMemory`'s
 * transaction, on the request's client. Writes nothing.
 */
export async function agentLinksBeforeVisibilityChange(db: PrismaClient, change: MemoryVisibilityChange): Promise<void> {
  await assertMemoryVisibilityChangeAllowed(db, change.memory, change.nextVisibility);
}

/**
 * #6153: `core`'s slot `memoryVisibilityChanged` (`core/needs.ts`): in `updateMemory`'s transaction, under the memory
 * row's lock and against the row as written, the same check again (#1349: a publication that committed between the
 * first check and the lock is caught here), then the links foreign to the memory's tenant are soft-deleted, stamped
 * with `actor`.
 */
export async function agentLinksOnVisibilityChanged(
  tx: Prisma.TransactionClient, change: MemoryVisibilityChange & { actor: string | null },
): Promise<void> {
  await assertMemoryVisibilityChangeAllowed(tx, change.memory, change.nextVisibility);
  await revokeLinksForeignToTenant(tx, change.memory, change.actor);
}
