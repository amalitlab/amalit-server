/**
 * spec 047 — re-namespace a user's owner-owned entity URNs after a handle
 * change. The user-facing analogue of {@link propagateOrgUrnRename} (issue
 * #337); it deliberately mirrors that helper's shape and rationale.
 *
 * A user-owned App / Agent / Memory stores a URN rooted on the owner's BARE
 * handle: `<handle>:<slug>` (#697 v2 — no `@` sigil; the principal pool makes
 * handle/org names disjoint). When the owner renames their handle, every such
 * URN must move in lockstep `<old>:<slug>` → `<new>:<slug>` — including a
 * user-owned agent's `<old>:<agent>-system` memory. Node/Edge URNs are COMPOSED
 * on read from the memory URN + loc (no stored `Node.urn`), so they self-heal
 * once the parent memory URN is fixed.
 *
 * **Durable node-URN references** (spec 040 triggers — AgentSchedule /
 * AgentWebhook / WebFetchPollBinding) store a fully-qualified `entry_node_urn`
 * in the v2 flat form (`hrn:node:<handle>:<mem>:<loc>`) when it points at a
 * user-owned memory's node. Those are rewritten too, or an active schedule /
 * webhook / poll would fail to resolve its target after a rename (#686 review).
 *
 * **Scope by FK (`owner_user_id`), not by matching the old prefix.** The three
 * URN tables are selected purely by owner, and the prefix stripped is
 * "everything up to the first colon" — so a row whose prefix drifted from the
 * owner's live handle (a rename that predated this cascade, a direct DB edit) is
 * HEALED, not stranded. A handle is a URN atom and never contains a colon
 * (`validateUserSlug`), so the first colon is an unambiguous handle→slug
 * boundary. The `entry_node_urn` tables have no `owner_user_id`, so they are
 * scoped by the handle substring itself — which uniquely identifies the owner's
 * namespace (handles are unique).
 *
 * One bulk statement per table inside the caller's transaction, so the handle
 * change and every URN rewrite commit (or roll back) together. Agent/Memory
 * `urn` is GLOBALLY unique, so a holder already sitting in the TARGET `@<new>:`
 * namespace can exist — e.g. the SAME user's own rows from a rename that
 * predated this propagation. Live rows already at the target are skipped by the
 * `NOT starts_with(urn, newColon)` guard (idempotent); a SOFT-DELETED holder is
 * reclaimed first (hard-delete before the rewrite), mirroring the create paths,
 * so the unique index can't abort the rewrite. A collision with a still-LIVE
 * row that ISN'T already correct is a genuine conflict and rightly aborts the
 * whole rename (fail-closed, never a partial rename).
 */

import type { Prisma } from '../../../generated/prisma/index.js';
import { RootNameTakenError } from '../../auth/lib/principal/mintPrincipal.js';
import { recordUrnRenameBulk } from '../../core/lib/urnAlias.js';
import { renameUserMemories } from '../../core/lib/ownerRootRename.js';
import { ANY_SCHEME_PATTERN } from '../../../shared/lib/urnScheme.js';

/**
 * The Agent, App and durable node-reference half (#6161). `core`'s `renameUserMemories` runs first. The moving rows are
 * locked before they are aliased, so the alias insert and the update name the same rows.
 */
export async function renamePlatformOwnerUrns(
  tx: Prisma.TransactionClient,
  userId: string,
  oldHandle: string | null,
  newHandle: string,
): Promise<void> {
  const newPrefix = newHandle;
  const newColon = `${newPrefix}:`;

  // Reclaim any SOFT-DELETED holder already parked in the target namespace so
  // the globally-unique `urn` index can't abort the rewrite. App.urn is only
  // partial-unique (active rows), so apps need no reclaim. A tombstone an install
  // memory still records (`install_of_agent_id`) is KEPT, like the other reclaim
  // paths (#8320, cor:agt:040:06: an install memory outlives the uninstall); a
  // detached one (reference cleared by an erasure) is not referenced.
  await tx.$executeRaw`
    DELETE FROM agents a
    WHERE a.deleted_at IS NOT NULL AND starts_with(a.urn, ${newColon})
      AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.install_of_agent_id = a.id)
  `;
  const agents = await tx.$queryRaw<Array<{ id: string; urn: string }>>`
    SELECT id, urn FROM agents WHERE owner_user_id = ${userId} AND strpos(urn, ':') > 0
      AND NOT starts_with(urn, ${newColon}) ORDER BY id FOR UPDATE`;
  const apps = await tx.$queryRaw<Array<{ id: string; urn: string }>>`
    SELECT id, urn FROM apps WHERE owner_user_id = ${userId} AND strpos(urn, ':') > 0
      AND NOT starts_with(urn, ${newColon}) ORDER BY id FOR UPDATE`;
  const reRooted = (urn: string) => newPrefix + urn.slice(urn.indexOf(':'));
  await recordUrnRenameBulk(tx, [
    ...agents.map((row) => ({ urn: row.urn, entityType: 'AGENT' as const, entityId: row.id, replacedByUrn: reRooted(row.urn) })),
    ...apps.map((row) => ({ urn: row.urn, entityType: 'APP' as const, entityId: row.id, replacedByUrn: reRooted(row.urn) })),
  ], 'RENAME', null);
  try {
    await tx.$executeRaw`
      UPDATE agents
      SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
      WHERE id = ANY(${agents.map((row) => row.id)}::text[])
    `;
  } catch (err) {
    // #8320: a tombstone kept above (or a live Agent) already holds a URN this rename moves in. The unique index refuses
    // the rewrite (a raw query: P2010 carrying SQLSTATE 23505), which would surface as an internal error; the rename
    // is refused as a taken name instead, and the transaction rolls back whole.
    if ((err as { code?: unknown; meta?: { code?: unknown } })?.code === 'P2010'
      && (err as { meta?: { code?: unknown } }).meta?.code === '23505') throw new RootNameTakenError(newHandle);
    throw err;
  }
  await tx.$executeRaw`
    UPDATE apps
    SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${apps.map((row) => row.id)}::text[])
  `;

  // Durable node-URN references (spec 040). `entry_node_urn` is stored VERBATIM
  // (validated, not normalized — resolvers.appRun.ts), so it can be any accepted
  // v2 node form: bare `<handle>:<mem>:<loc…>` OR scheme-prefixed
  // `ama:node:`/`hrn:node:`/`urn:node:<handle>:…` (every scheme the server reads, #4534). In every form the owner handle is the ROOT
  // atom at the front (after the optional prefix). A rename never re-mints the
  // memory slug (it fails closed on a live collision), so this is a pure ROOT
  // swap — a `^`-anchored regex rewrite so it can't touch a `<handle>` substring
  // inside the loc. A LEGACY `@<handle>::…` ref is deliberately NOT rewritten:
  // post-v2 the target memory is bare-stored and resolves that ref through its
  // `legacyUrn` alias (#697, set by the Task A backfill, unchanged by a rename),
  // and rewriting it to `@<new>::` would break it. Skipped when the old handle
  // isn't URN-legal (nothing was namespaced under it).
  if (oldHandle) {
    const pattern = `^(${ANY_SCHEME_PATTERN}:node:)?${reEscape(oldHandle)}:`;
    const replacement = `\\1${newHandle}:`;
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

/** Escape POSIX-regex metacharacters in a dynamic root/URN atom (a slug may
 *  legally contain `.`). Keeps the `^`-anchored rewrites from mis-matching. */
function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite the caller's owner-owned URNs onto the `@<newHandle>` namespace.
 * `oldHandle` / `newHandle` must be normalized (lowercase, URN-legal); a null
 * `oldHandle` (legacy row with no URN-legal handle) skips the handle-substring-
 * scoped `entry_node_urn` rewrites — nothing was ever namespaced under it — but
 * still runs the FK-scoped `urn` rewrites (which heal drift). Idempotent, and
 * must run inside the same transaction as the `User.handle` update.
 *
 * **Test seam (#7237).** No production code calls this. The owner-root hooks run `core`'s `renameUserMemories` and
 * `platform`'s `renamePlatformOwnerUrns` as two handlers (`ownerRootHandlers.ts`, registered in
 * `src/composition/hooks.ts`); this runs both in one transaction for the tests that want the whole cascade. A test of
 * the platform half alone calls the handler (`platformOwnerRootHandlers6161.test.ts`).
 */
export async function renameOwnerNamespacedUrns(
  tx: Prisma.TransactionClient,
  userId: string,
  oldHandle: string | null,
  newHandle: string,
): Promise<void> {
  await renameUserMemories(tx, userId, oldHandle, newHandle);
  await renamePlatformOwnerUrns(tx, userId, oldHandle, newHandle);
}
