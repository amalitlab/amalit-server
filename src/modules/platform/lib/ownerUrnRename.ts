/** Platform-owned handle cascade (#6161). Direct-call wrapper preserves existing integration callers. */
import type { Prisma } from '../../../generated/prisma/index.js';
import { recordUrnRenameBulk, renameUserMemories } from '../../core/lib/ownerRootRename6161.js';

export async function renamePlatformOwnerUrns(tx: Prisma.TransactionClient, userId: string, oldHandle: string | null, newHandle: string): Promise<void> {
  const newPrefix = newHandle;
  const newColon = `${newPrefix}:`;
  await tx.$executeRaw`
    DELETE FROM agents
    WHERE deleted_at IS NOT NULL AND starts_with(urn, ${newColon})
  `;
  const agents = await tx.$queryRaw<Array<{ id: string; urn: string }>>`
    SELECT id, urn FROM agents WHERE owner_user_id = ${userId} AND strpos(urn, ':') > 0
      AND NOT starts_with(urn, ${newColon}) ORDER BY id FOR UPDATE`;
  const apps = await tx.$queryRaw<Array<{ id: string; urn: string }>>`
    SELECT id, urn FROM apps WHERE owner_user_id = ${userId} AND strpos(urn, ':') > 0
      AND NOT starts_with(urn, ${newColon}) ORDER BY id FOR UPDATE`;
  const movingAgentIds = agents.map(row => row.id);
  const movingAppIds = apps.map(row => row.id);
  await recordUrnRenameBulk(tx, [
    ...agents.map(row => ({ urn: row.urn, entityType: 'AGENT' as const, entityId: row.id, replacedByUrn: newPrefix + row.urn.slice(row.urn.indexOf(':')) })),
    ...apps.map(row => ({ urn: row.urn, entityType: 'APP' as const, entityId: row.id, replacedByUrn: newPrefix + row.urn.slice(row.urn.indexOf(':')) })),
  ], 'RENAME', null);
  await tx.$executeRaw`
    UPDATE agents
    SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${movingAgentIds}::text[])
  `;
  await tx.$executeRaw`
    UPDATE apps
    SET urn = ${newPrefix} || substr(urn, strpos(urn, ':'))
    WHERE id = ANY(${movingAppIds}::text[])
  `;

  // Durable node-URN references (spec 040). `entry_node_urn` is stored VERBATIM
  // (validated, not normalized — resolvers.appRun.ts), so it can be any accepted
  // v2 node form: bare `<handle>:<mem>:<loc…>` OR scheme-prefixed
  // `hrn:node:`/`urn:node:<handle>:…`. In every form the owner handle is the ROOT
  // atom at the front (after the optional prefix). A rename never re-mints the
  // memory slug (it fails closed on a live collision), so this is a pure ROOT
  // swap — a `^`-anchored regex rewrite so it can't touch a `<handle>` substring
  // inside the loc. A LEGACY `@<handle>::…` ref is deliberately NOT rewritten:
  // post-v2 the target memory is bare-stored and resolves that ref through its
  // `legacyUrn` alias (#697, set by the Task A backfill, unchanged by a rename),
  // and rewriting it to `@<new>::` would break it. Skipped when the old handle
  // isn't URN-legal (nothing was namespaced under it).
  if (oldHandle) {
    const pattern = `^((hrn|urn):node:)?${reEscape(oldHandle)}:`;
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

export async function renameOwnerNamespacedUrns(tx: Prisma.TransactionClient, userId: string, oldHandle: string | null, newHandle: string): Promise<void> {
  await renameUserMemories(tx, userId, oldHandle, newHandle);
  await renamePlatformOwnerUrns(tx, userId, oldHandle, newHandle);
}

/** Escape POSIX-regex metacharacters in a dynamic root/URN atom (a slug may
 *  legally contain `.`). Keeps the `^`-anchored rewrites from mis-matching. */
function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
