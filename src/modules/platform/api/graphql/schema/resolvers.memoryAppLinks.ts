/**
 * #5276 (hrn:node:hadronmemory.com:specs:cor:dmo:060:22, QKA = B, Holger 2026-12-15; envelope
 * hrn:node:hadronmemory.com:specs:cor:api:120:02): `Memory.appLinksPage`, the memory side of attach. `App.attachedMemories` is the
 * App side; this lists the links of ONE memory, so its owner and its organization's administrators can find what to detach.
 *
 * Who reads it (the gate `detachMemoryFromApp` judges the memory side with, shared, so the two doors cannot drift):
 *   - person only: signed out is UNAUTHENTICATED; an App key, a worker session, an impersonation or a run is FORBIDDEN (the
 *     detach door's own order and answers);
 *   - the memory's strict owner (`isLinkMemoryOwner`), or, for a SHARED memory, a live ADMIN/OWNER of its organization
 *     (`isLinkMemoryOrgAdmin`, D-2026-12-01-R2; never on a personal or private memory, even one anchored in the organization);
 *   - anyone else who reached the Memory object gets null (WITHHELD, as `App.attachedMemories` answers under #5636), never the
 *     rows. A caller who cannot read the memory never reaches the object: the read that would return it answers first. A
 *     platform admin gets no bypass; a soft-deleted memory answers null.
 *
 * The rows, one per LINK (`AppMemoryLink` has no row id; attacher and `active` are per link), links to a soft-deleted App left
 * out (detach cannot reach them; they go with the App's hard delete):
 *   - `app` is the App only when the viewer may see it, `canReadApp`, judged per App at read time; otherwise null, with nothing of
 *     the App anywhere in the row (QKA = B; the clients say "an App in another organization").
 *   - `attachedById` / `attachedByHandle`: null on a withheld row; on a named row the App side's roster rule (#2089), passed in
 *     as `rosterWithheld` because it lives with the App type's resolvers.
 *   - `linkHandle`: the opaque handle of (memory, App) (`appLinkHandle.ts`), on every row, the one detach accepts.
 *   - `active`: the shared at-use judgement (`judgeAppLinks`), as on the App side.
 * Order: `createdAt`, then `linkHandle`, then the attacher (the last only separates two links of one App made at one instant).
 * limit default 20, cap 200, 0 = the count only; offset skips. The judgements run for the returned page only.
 */
import { GraphQLError } from 'graphql';
import type { App } from '../../../../../generated/prisma/index.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { admitOperationRate } from '../../../../auth/lib/rateLimit/index.js';
import { transportRateIdentity } from '../../../../auth/lib/rateLimit/identity.js';
import { APP_INCLUDE, canReadApp, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { judgeAppLinks } from '../../../lib/appMemoryLinks.js';
import { mintAppLinkHandle } from '../../../lib/appLinkHandle.js';
import { isLinkMemoryOrgAdmin, isLinkMemoryOwner } from './resolvers.mutation.appMemory.js';

export type MemoryAppLinkRow = {
  linkHandle: string;
  app: App | null;
  attachedById: string | null;
  attachedByHandle: string | null;
  createdAt: Date;
  active: boolean;
};

export async function memoryAppLinksPage(
  ctx: Context,
  memoryId: string,
  { limit, offset }: { limit?: number | null; offset?: number | null },
  rosterWithheld: (app: { id: string }) => Promise<boolean>,
): Promise<{ items: MemoryAppLinkRow[]; total: number } | null> {
  // The detach door's principal checks, in its order: they read nothing.
  if (!ctx.userId) {
    throw new GraphQLError('Listing a memory\'s App links requires a signed-in user.', { extensions: { code: 'UNAUTHENTICATED' } });
  }
  if (ctx.appKeyId || ctx.sessionId || ctx.sessionBindingRefused || ctx.impersonation || isRunPrincipal(ctx)) {
    throw authorizationDenied();
  }
  // The memory as it is now (never the parent object's copy, which another read may have shaped).
  const memory = await ctx.db.memory.findUnique({
    where: { id: memoryId }, select: { organizationId: true, ownerUserId: true, userId: true, class: true, deletedAt: true },
  });
  if (!memory || memory.deletedAt) return null;
  if (!isLinkMemoryOwner(memory, ctx.userId) && !(await isLinkMemoryOrgAdmin(ctx.db, memory, ctx.userId))) return null;
  // Admitted only for a caller who gets rows: a withheld answer costs one or two point reads, the page many more.
  await admitOperationRate(ctx, ctx.db, 'FAN_OUT_READS', ctx.limiterIdentity ?? transportRateIdentity(ctx));

  const links = await ctx.db.appMemoryLink.findMany({
    where: { memoryId, app: { deletedAt: null } },
    select: { appId: true, attachedBy: true, createdAt: true, attacher: { select: { handle: true } } },
  });
  const handles = new Map<string, string>();
  for (const l of links) if (!handles.has(l.appId)) handles.set(l.appId, mintAppLinkHandle(memoryId, l.appId));
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const ordered = links
    .map((l) => ({ ...l, linkHandle: handles.get(l.appId)! }))
    .sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) || cmp(a.linkHandle, b.linkHandle) || cmp(a.attachedBy, b.attachedBy));
  const total = ordered.length;
  const take = clampListTake(limit);
  const page = take === 0 ? [] : ordered.slice(Math.max(0, offset ?? 0)).slice(0, take);
  if (page.length === 0) return { items: [], total };

  // One judgement of each kind per App on the page.
  const appIds = [...new Set(page.map((l) => l.appId))];
  const apps = new Map((await ctx.db.app.findMany({ where: { id: { in: appIds } }, include: APP_INCLUDE })).map((a) => [a.id, a]));
  const seen = new Map<string, { app: App | null; rosterWithheld: boolean; active: Map<string, boolean> }>();
  await Promise.all(appIds.map(async (appId) => {
    const app = apps.get(appId);
    const visible = app && !app.deletedAt && (await canReadApp(ctx, app)) ? app : null;
    const judged = await judgeAppLinks(ctx.db, appId, { onlyMemoryIds: [memoryId] });
    seen.set(appId, {
      app: visible,
      rosterWithheld: visible ? await rosterWithheld(visible) : true,
      active: new Map(judged.map((j) => [j.attachedBy, j.active])),
    });
  }));
  const items = page.map((l): MemoryAppLinkRow => {
    const judged = seen.get(l.appId)!;
    // A withheld App withholds its attacher too: the person is usually of the other organization (Proposed reading).
    const attacherShown = judged.app !== null && !judged.rosterWithheld;
    return {
      linkHandle: l.linkHandle,
      app: judged.app,
      attachedById: attacherShown ? l.attachedBy : null,
      attachedByHandle: attacherShown ? (l.attacher.handle ?? null) : null,
      createdAt: l.createdAt,
      active: judged.active.get(l.attachedBy) ?? false,
    };
  });
  return { items, total };
}
