/**
 * hadron-internal#198 (and #1325, H4): who MANAGES a memory-config template's owner, as a leaf of `core` so that both the template API
 * (`resolvers.memoryConfigTemplate.ts`) and the memory-config fields that name a template (`resolvers.memoryConfig.ts`) call the one
 * predicate, without an import cycle between those two files.
 */
import type { MemoryConfigTemplate } from '../../../../../generated/prisma/index.js';
import { isPlatformAdmin, requireOrgRole, type ContextBase } from './resolvers.helpers.js';
import { allowed } from '../../../lib/auth/allowed.js';
import { OWNER_COLUMNS, type OwnerColumn } from '../../../needs.js';
import { ownerKindByColumn } from '../../../lib/ownerKinds.js';
import { tickBatch } from './tickBatch.js';

export type OwnerColumns = Pick<MemoryConfigTemplate, 'hadronServerId' | 'organizationId' | 'ownerUserId' | 'appId'>;

/** The owner column a template row fills other than core's own, with its id; null for a core owner's template. */
export function kindOwnerOf(t: OwnerColumns): { column: OwnerColumn; id: string } | null {
  const columns = t as Partial<Record<OwnerColumn, string | null>>;
  for (const column of OWNER_COLUMNS) {
    const id = columns[column];
    if (id) return { column, id };
  }
  return null;
}

/** The template owner kind of a column, when one is registered with a template part. */
export function templateKindOf(column: OwnerColumn) {
  const kind = ownerKindByColumn(column);
  return kind?.template ? kind : undefined;
}

/** The MANAGE gate for a template's owner (H4). Boolean, so callers can conceal. */
export async function canManageOwner(ctx: ContextBase, owner: OwnerColumns): Promise<boolean> {
  if (owner.hadronServerId) {
    if (ctx.impersonation || !isPlatformAdmin(ctx)) return false;
    return !!(await ctx.db.hadronServer.findFirst({ where: { id: owner.hadronServerId, deletedAt: null }, select: { id: true } }));
  }
  if (owner.organizationId) {
    const org = await ctx.db.organization.findFirst({ where: { id: owner.organizationId, deletedAt: null }, select: { id: true } });
    return !!org && (await allowed(() => requireOrgRole(ctx, org.id, 'ADMIN')));
  }
  if (owner.ownerUserId) return !ctx.impersonation && !!ctx.userId && ctx.userId === owner.ownerUserId;
  const kindOwner = kindOwnerOf(owner);
  const kind = kindOwner ? templateKindOf(kindOwner.column) : undefined;
  return !!kindOwner && !!kind && kind.template!.manages({ ctx, id: kindOwner.id });
}

/** What a caller may see of a template named by a memory's rule or skip record: its id, name and deleted flag. */
export type SourceTemplateView = { id: string; name: string; deleted: boolean };

/**
 * hadron-internal#198 (cor:acl:110:02): a template named by a rule or a skip record answers as the template's own read does
 * (`managedTemplate`): only a caller who MANAGES the template's owner sees it (a deleted template too: its `deleted` flag is the
 * point), everyone else gets null, as for a template that is not there. One read per tick for every template a list names, and the
 * manage gate asked once per distinct owner; nothing is kept past the tick (`tickBatch`).
 */
export const sourceTemplateOf = tickBatch<string, SourceTemplateView | null, ContextBase>(async (ctx, ids) => {
  // An impersonating caller manages no template (cor:api:290:01, the ruling on hadron-internal#198): both fields, the id and the
  // refusal's id are null for them, whatever the template's owner. (`memoryConfigTemplate` itself is judged separately.)
  if (ctx.impersonation) return new Map(ids.map((id) => [id, null]));
  const rows = await ctx.db.memoryConfigTemplate.findMany({ where: { id: { in: ids } } });
  const byOwner = new Map<string, Promise<boolean>>();
  const found = new Map<string, SourceTemplateView | null>();
  await Promise.all(rows.map(async (t) => {
    const key = `${t.hadronServerId ?? ''}|${t.organizationId ?? ''}|${t.ownerUserId ?? ''}|${JSON.stringify(kindOwnerOf(t))}`;
    let may = byOwner.get(key);
    if (!may) { may = canManageOwner(ctx, t); byOwner.set(key, may); }
    found.set(t.id, (await may) ? { id: t.id, name: t.name, deleted: t.deletedAt != null } : null);
  }));
  return found;
}, null);
