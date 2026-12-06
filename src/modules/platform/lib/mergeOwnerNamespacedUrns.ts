/**
 * `mergeUsers` re-own of owner-namespaced resources (issue #695,
 * D-2026-07-15-004) — the "sneaky bulk" materialization site.
 *
 * When two accounts merge, the surviving (target) user must inherit the
 * source's owner-owned App / Agent / Memory rows. Those rows carry a
 * handle-rooted URN (`source:notes` — v2 bare handle, no `@` sigil), so
 * inheriting them re-roots the URN onto the target's handle (`target:notes`). If
 * the target already owns a resource with that slug, re-rooting would collide on
 * the globally-unique `urn` index — so the LOSER (source) side gets a **locally
 * minted, deterministic, author-derived alias** via {@link mintLocalSlug}
 * (`target:notes-source`), never a silent overwrite of the target's resource.
 *
 * This is the merge-time analogue of {@link renameOwnerNamespacedUrns}: same
 * three URN tables, same durable-node-URN (`entry_node_urn`) rewrite. It differs
 * in three ways: (a) ownership moves (`owner_user_id` source → target) rather
 * than staying put; (b) a live-collision RE-MINTS the slug instead of failing
 * the whole operation closed — a merge must always complete; and (c) the
 * soft-deleted-holder reclaim is SURGICAL (one exact URN at a time), not
 * namespace-wide as in the rename — the merge target's `@handle:` namespace is
 * a live, populated account that legitimately holds unrelated tombstoned rows,
 * which a blanket `starts_with(urn, '@target:')` delete would destroy (with a
 * `nodes.memory_id` cascade behind it).
 *
 * Node *content* references to a re-rooted memory URN are deliberately NOT
 * rewritten here (matching `renameOwnerNamespacedUrns`): node/edge URNs are
 * composed on read from the parent memory URN, so they self-heal, and legacy
 * textual refs to the old `@source:slug` are covered by the stored alias map
 * (#697) — each re-rooted row records its pre-merge URN in `legacyUrn`, so
 * `resolve{Memory,Agent,App}Ref` redirects an old reference to the re-owned row.
 * (Single-column caveat: a row later re-normalized by the #697 v2 backfill keeps
 * only its most-recent legacy form.) Runs inside the caller's `mergeUsers`
 * transaction.
 */

import { Prisma } from '../../../generated/prisma/index.js';
import { mintLocalSlug } from '../../core/lib/mintLocalSlug.js';
import { recordUrnRename } from '../../core/lib/urnAlias.js';
import { aliasedAmong } from './derivedSlugProbes.js';
import { isSerializationFailure } from '../../../shared/lib/agentTasks/serializationFailure.js';
import { mergeMemoryOwnerUrns } from '../../core/lib/mergeMemoryOwnerUrns6161.js';

export interface MergeOwnerUrnsArgs {
  sourceUserId: string;
  targetUserId: string;
  /** The surviving user's live handle — the new owner root (no `@`). */
  targetHandle: string;
  /**
   * The source user's ORIGINAL handle (captured before `mergeUsers` releases
   * it), used as the author root for deterministic re-mint disambiguation. Null
   * for a legacy source with no URN-legal handle — the target root then seeds
   * the (rare) disambiguator instead.
   */
  sourceHandle: string | null;
}

/**
 * #709: the Prisma codes a dead row's re-root may be refused with, leaving that row un-rooted: a unique violation
 * (P2002) or a failed constraint (P2004). Every other error aborts the merge.
 */
const REFUSABLE_CODES = new Set(['P2002', 'P2004']);

function slugOf(urn: string): string {
  const colon = urn.indexOf(':');
  return colon >= 0 ? urn.slice(colon + 1) : urn;
}

/** Escape POSIX-regex metacharacters in a dynamic URN atom (a slug may legally
 *  contain `.`), keeping the `^`-anchored entry_node_urn rewrite precise. */
function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Platform half (#6161); `memRemap` is the core handler's transaction-local result. */
export async function mergePlatformOwnerUrns(tx: Prisma.TransactionClient, { sourceUserId, targetUserId, targetHandle, sourceHandle }: MergeOwnerUrnsArgs, memRemap: ReadonlyArray<readonly [string, string]>): Promise<void> {
  const newRoot = targetHandle;
  const authorRoot = sourceHandle ?? newRoot;
  const forwarded = (entityType: 'AGENT' | 'APP') => async (u: string) => (await aliasedAmong(tx, entityType, [u])).length > 0;
  const forwardedAgent = forwarded('AGENT'), forwardedApp = forwarded('APP');
  // ── Agents ───────────────────────────────────────────────────────────────
  const agents = await tx.agent.findMany({
    where: { ownerUserId: sourceUserId, deletedAt: null },
    select: { id: true, urn: true },
  });
  for (const a of agents) {
    const { urn: newUrn } = await mintLocalSlug({
      root: newRoot,
      desiredSlug: slugOf(a.urn),
      authorRoot,
      isTaken: async (u) =>
        Boolean(await tx.agent.findFirst({ where: { urn: u, OR: [{ deletedAt: null }, { installMemories: { some: {} } }] }, select: { id: true } }))
        || forwardedAgent(u),
    });
    // Surgical reclaim of a soft-deleted holder at this exact URN — see the
    // memory loop above (agents.urn is likewise a full unique over tombstones).
    await tx.agent.deleteMany({ where: { urn: newUrn, deletedAt: { not: null }, installMemories: { none: {} } } });
    await tx.agent.update({
      where: { id: a.id },
      data: { urn: newUrn, ownerUserId: targetUserId, legacyUrn: a.urn },
    });
    // #1079 (PR #1080 review, Copilot P2) — a merge RE-ROOTS a urn, which is a
    // rename by any other name, so it owes an alias. `legacyUrn` alone is not
    // enough for two reasons: it is a single column, so a second merge
    // overwrites the first source's urn and that published URN 404s forever;
    // and node/edge refs reach the alias map rather than that column, so
    // without this a merge stranded every published node URN under a re-rooted
    // memory.
    await recordUrnRename(tx, {
      entityType: 'AGENT',
      entityId: a.id,
      oldUrn: a.urn,
      newUrn,
    });
  }

  // ── Apps ─────────────────────────────────────────────────────────────────
  // Liveness for the urn clash is the partial-unique predicate `uninstalled_at
  // IS NULL`; also skip soft-deleted rows (`deletedAt: null`), matching the
  // Memory/Agent loops — a dead row holds no live namespace to re-root, and its
  // ownership is moved by the sweep at the end.
  const apps = await tx.app.findMany({
    where: { ownerUserId: sourceUserId, uninstalledAt: null, deletedAt: null },
    select: { id: true, urn: true },
  });
  for (const app of apps) {
    const { urn: newUrn } = await mintLocalSlug({
      root: newRoot,
      desiredSlug: slugOf(app.urn),
      authorRoot,
      isTaken: async (u) =>
        Boolean(await tx.app.findFirst({ where: { urn: u, uninstalledAt: null }, select: { id: true } })) || forwardedApp(u),
    });
    await tx.app.update({
      where: { id: app.id },
      data: { urn: newUrn, ownerUserId: targetUserId, legacyUrn: app.urn },
    });
    // #1079 (PR #1080 review, Copilot P2) — a merge RE-ROOTS a urn, which is a
    // rename by any other name, so it owes an alias. `legacyUrn` alone is not
    // enough for two reasons: it is a single column, so a second merge
    // overwrites the first source's urn and that published URN 404s forever;
    // and node/edge refs reach the alias map rather than that column, so
    // without this a merge stranded every published node URN under a re-rooted
    // memory.
    await recordUrnRename(tx, {
      entityType: 'APP',
      entityId: app.id,
      oldUrn: app.urn,
      newUrn,
    });
  }
  const rerootDead = async (
    entityType: 'MEMORY' | 'AGENT' | 'APP',
    row: { id: string; urn: string },
    isTaken: (urn: string) => Promise<boolean>,
    write: (newUrn: string) => Promise<unknown>,
  ): Promise<string | null> => {
    const { urn: newUrn } = await mintLocalSlug({ root: newRoot, desiredSlug: slugOf(row.urn), authorRoot, isTaken });
    await tx.$executeRawUnsafe('SAVEPOINT merge_dead_reroot');
    try {
      await write(newUrn);
      await recordUrnRename(tx, { entityType, entityId: row.id, oldUrn: row.urn, newUrn });
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT merge_dead_reroot');
      return newUrn;
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError) || isSerializationFailure(e) || !REFUSABLE_CODES.has(e.code)) throw e;
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT merge_dead_reroot');
      console.warn(JSON.stringify({ event: 'merge.dead_reroot_refused', entityType, entityId: row.id, code: e.code }));
      return null;
    }
  };
  const anyAgentAt = async (u: string) => Boolean(await tx.agent.findFirst({ where: { urn: u }, select: { id: true } })) || forwardedAgent(u);
  const anyAppAt = async (u: string) => Boolean(await tx.app.findFirst({ where: { urn: u }, select: { id: true } })) || forwardedApp(u);
  // A dead agent with install memories is re-rooted like any other: an install memory pairs with its agent by id
  // (`installOfAgentId`), and its own address was minted once, independent of the agent's URN (cor:agt:040:06).
  const deadAgents = await tx.agent.findMany({
    where: { ownerUserId: sourceUserId, deletedAt: { not: null } }, select: { id: true, urn: true }, orderBy: { id: 'asc' },
  });
  for (const a of deadAgents) {
    await rerootDead('AGENT', a, anyAgentAt, (urn) =>
      tx.agent.update({ where: { id: a.id }, data: { urn, ownerUserId: targetUserId, legacyUrn: a.urn } }));
  }
  const deadApps = await tx.app.findMany({
    where: { ownerUserId: sourceUserId, OR: [{ deletedAt: { not: null } }, { uninstalledAt: { not: null } }] },
    select: { id: true, urn: true }, orderBy: { id: 'asc' },
  });
  for (const app of deadApps) {
    await rerootDead('APP', app, anyAppAt, (urn) =>
      tx.app.update({ where: { id: app.id }, data: { urn, ownerUserId: targetUserId, legacyUrn: app.urn } }));
  }
  await tx.agent.updateMany({ where: { ownerUserId: sourceUserId }, data: { ownerUserId: targetUserId } });
  await tx.app.updateMany({ where: { ownerUserId: sourceUserId }, data: { ownerUserId: targetUserId } });

  // ── Durable node-URN references (spec 040) ─────────────────────────────────
  // AgentSchedule / AgentWebhook / WebFetchPollBinding store a fully-qualified
  // `entry_node_urn` VERBATIM (validated, not normalized — resolvers.appRun.ts),
  // so it can be any accepted v2 node form: bare `<root>:<mem>:<loc…>` OR
  // scheme-prefixed `hrn:node:`/`urn:node:<root>:<mem>:…`. The re-rooted memory
  // URN sits at the front (after the optional prefix). Swap the FULL old→new
  // memory URN (correct even when the slug was re-minted) via a `^`-anchored
  // regex, so it can't touch a matching substring inside the loc. A legacy
  // v1-form ref (`@old::mem::loc`) is NOT rewritten — it resolves through the
  // re-rooted row's `legacyUrn` alias (#697), set above.
  for (const [oldUrn, newUrn] of memRemap) {
    if (oldUrn === newUrn) continue;
    const pattern = `^((hrn|urn):node:)?${reEscape(oldUrn)}:`;
    const replacement = `\\1${newUrn}:`;
    await tx.$executeRaw`
      UPDATE agent_schedules SET entry_node_urn = regexp_replace(entry_node_urn, ${pattern}, ${replacement})
      WHERE entry_node_urn ~ ${pattern}`;
    await tx.$executeRaw`
      UPDATE agent_webhooks SET entry_node_urn = regexp_replace(entry_node_urn, ${pattern}, ${replacement})
      WHERE entry_node_urn ~ ${pattern}`;
    await tx.$executeRaw`
      UPDATE webfetch_poll_bindings SET entry_node_urn = regexp_replace(entry_node_urn, ${pattern}, ${replacement})
      WHERE entry_node_urn ~ ${pattern}`;
  }

}

/** Compatibility for direct callers: run both halves in the same transaction. */
export async function mergeOwnerNamespacedUrns(tx: Prisma.TransactionClient, args: MergeOwnerUrnsArgs): Promise<void> {
  const remap = await mergeMemoryOwnerUrns(tx, args);
  await mergePlatformOwnerUrns(tx, args, remap);
}
