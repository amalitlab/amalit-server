// #2109 — App.viewerManages: the caller's own "do I manage this App" fact.
//
// The decision is the shared managesApp fold (src/lib/auth/appManagement.ts),
// batched. Nothing here restates the arms. What this file adds is the PRINCIPAL
// rule for a read-time fact (a pure App key, an impersonated session, a headless
// run and a worker-bound request are not the direct user, so they read false)
// and request-local batching with fresh role and App reads. A worker-bound request
// reads false because this nested field carries no instruction argument, so it is a
// headless read and no worker carries its holder's right on one (cor:dmo:050:12,
// Vera's R9 on #3322).

import { currentActor } from '../../../../../shared/lib/requestActor.js';
import { isRefusedPrincipal } from '../../../../auth/lib/auth/requestPrincipal.js';
import { carriesNoPlatformRole } from '../../../../auth/lib/auth/platformRole.js';
export { isRefusedPrincipal } from '../../../../auth/lib/auth/requestPrincipal.js';
import { appManageFactsBatch, managesAppBatch, type AppManageSource } from '../../../lib/auth/appManagement.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

const APP_CHUNK = 500;

/** One same-tick batch: the Apps asked for `viewerManages`, and those asked for `viewerManageSources`. */
type Batch = { ids: Set<string>; sourceIds: Set<string>; done: Promise<Facts> };
type Facts = { manages: Map<string, boolean>; grants: Map<string, AppManageGrant[]> };

/** Per request and per caller (the Context is built per request): never module- or user-global. */
export interface ViewerManagesCache {
  facts: Map<string, Promise<boolean>>;
  batch: Batch | null;
  actor: Promise<{ roles: string[] } | null> | null;
  /** #8697: `App.viewerManageSources`, same lifetime and the same batch as `viewerManages`. */
  sources?: Map<string, Promise<AppManageGrant[]>>;
}

/** One `AccessGrant` of `App.viewerManageSources`: the closed `AccessSource` set `Memory.effectiveAccess.grants` uses. */
export type AppManageGrant = { source: 'PRINCIPAL_GRANT' | 'PLATFORM_ROLE' | 'ORG_ROLE' | 'APP_MEMBER'; role: string; via: string | null };

/** The request context with the `App.viewerManages` cache (#6153: declared here, by the module that reads it; moved verbatim out of `core`'s `Context`). */
export interface ViewerManagesContext extends Context {
  // #2109 — App.viewerManages: per-request, per-caller facts and the same-tick batch (see resolvers.appViewerManages.ts).
  viewerManagesCache?: ViewerManagesCache;
}

/** Is this request the direct user acting for themself? A worker-bound read is headless (cor:dmo:050:12). */
function isDirectUser(ctx: Context): boolean {
  return !isRefusedPrincipal(ctx) && currentActor().workerId === null;
}

/** The caller as the shared predicate reads it, with LIVE platform roles; null for a user who is gone. */
async function managerCaller(ctx: Context, cache: ViewerManagesCache) {
  // Live platform roles, read once per request: a token's roles are a snapshot.
  const actor = await (cache.actor ??= ctx.db.user
    .findUnique({ where: { id: ctx.userId! }, select: { roles: true, deletedAt: true } })
    .then((u) => (u && !u.deletedAt ? { roles: u.roles as string[] } : null)));
  if (!actor) return null;
  // #7701 item 3 (#1880 QMD): the copy carries the worker credential, and the platform roles read again from the user row
  // are the HOLDER's, which a credential (or an impersonated session) never carries.
  return { db: ctx.db, userId: ctx.userId, impersonation: ctx.impersonation, workerCredential: ctx.workerCredential, roles: carriesNoPlatformRole(ctx) ? [] : actor.roles };
}

/** Fresh identity, ownership and liveness of the Apps, in chunks: not a projection the caller supplied. */
async function liveApps(ctx: Context, ids: string[], each: (apps: Array<{ id: string; organizationId: string | null; ownerUserId: string | null }>) => Promise<void>): Promise<void> {
  for (let i = 0; i < ids.length; i += APP_CHUNK) {
    await each(await ctx.db.app.findMany({
      where: { id: { in: ids.slice(i, i + APP_CHUNK) }, deletedAt: null },
      select: { id: true, organizationId: true, ownerUserId: true },
    }));
  }
}

const GRANT_OF: Record<AppManageSource['kind'], AppManageGrant['source']> = {
  owner: 'PRINCIPAL_GRANT', // as `effectiveAccess` names an App's owner (appGrants)
  'platform-role': 'PLATFORM_ROLE',
  'org-role': 'ORG_ROLE',
  'app-member': 'APP_MEMBER',
};

/**
 * Both facts for one batch. With no App asked for its sources this is `viewerManages`' own read; otherwise ONE read of the
 * memberships answers both fields (#8772).
 */
async function evaluate(ctx: Context, cache: ViewerManagesCache, ids: string[], sourceIds: ReadonlySet<string>): Promise<Facts> {
  const facts: Facts = { manages: new Map(), grants: new Map() };
  const caller = await managerCaller(ctx, cache);
  if (!caller) return facts;
  await liveApps(ctx, ids, async (apps) => {
    if (sourceIds.size === 0) {
      for (const [id, manages] of await managesAppBatch(caller, apps, 'manage')) facts.manages.set(id, manages);
      return;
    }
    const { verdict, sources } = await appManageFactsBatch(caller, apps);
    for (const [id, manages] of verdict) facts.manages.set(id, manages);
    const wanted = [...sources].filter(([id]) => sourceIds.has(id));
    const orgIds = [...new Set(wanted.flatMap(([, list]) => list.flatMap((x) => (x.kind === 'org-role' ? [x.organizationId] : []))))];
    const urns = new Map((orgIds.length === 0 ? [] : await ctx.db.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true, urn: true } })).map((o) => [o.id, o.urn]));
    for (const [id, list] of wanted) {
      facts.grants.set(id, list.map((x) => ({ source: GRANT_OF[x.kind], role: x.role, via: x.kind === 'org-role' ? (urns.get(x.organizationId) ?? null) : null })));
    }
  });
  return facts;
}

/**
 * The batch of the current synchronous resolver pass, so every App a list or nested read selects in that pass, by either
 * field, shares one set of queries.
 */
function currentBatch(ctx: Context, cache: ViewerManagesCache): Batch {
  if (cache.batch) return cache.batch;
  const ids = new Set<string>();
  const sourceIds = new Set<string>();
  cache.batch = {
    ids,
    sourceIds,
    done: Promise.resolve().then(() => {
      cache.batch = null;
      return evaluate(ctx, cache, [...new Set([...ids, ...sourceIds])], sourceIds);
    }),
  };
  return cache.batch;
}

/**
 * #8697: `App.viewerManageSources`: why the viewer manages the App, as the caller's own `AccessGrant`s; `[]` when they do not.
 * The principal rule is `viewerManages`' (a key, an impersonated session, a run and a worker-bound request read `[]`), and
 * the decision is the shared fold's ({@link appManageFactsBatch}).
 */
export function loadViewerManageSources(ctx: ViewerManagesContext, appId: string): Promise<AppManageGrant[]> {
  if (!isDirectUser(ctx)) return Promise.resolve([]);
  const cache: ViewerManagesCache = (ctx.viewerManagesCache ??= { facts: new Map(), batch: null, actor: null });
  const store = (cache.sources ??= new Map());
  const hit = store.get(appId);
  if (hit) return hit;
  const batch = currentBatch(ctx, cache);
  batch.sourceIds.add(appId);
  const pending = batch.done.then((facts) => facts.grants.get(appId) ?? []);
  store.set(appId, pending);
  return pending;
}

export function loadViewerManages(ctx: ViewerManagesContext, appId: string): Promise<boolean> {
  if (!isDirectUser(ctx)) return Promise.resolve(false);
  const cache = (ctx.viewerManagesCache ??= { facts: new Map(), batch: null, actor: null });
  const hit = cache.facts.get(appId);
  if (hit) return hit;
  const batch = currentBatch(ctx, cache);
  batch.ids.add(appId);
  const pending = batch.done.then((facts) => facts.manages.get(appId) ?? false);
  cache.facts.set(appId, pending);
  return pending;
}
