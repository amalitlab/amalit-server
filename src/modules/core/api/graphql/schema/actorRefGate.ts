/**
 * The named actors of a projection (a node's author, a comment's author, who asked for a signature), each shown only as far as the
 * actor's own read admits the caller (cor:acl:110:01 and :02, the closed-projection way; the worker kind cor:dmo:050:11, the session
 * cor:acl:090:02). A kind the caller may not read answers null whole, the id included, as a missing child would.
 *
 * One helper per kind, so the GraphQL fields and the MCP read line cannot drift:
 *   - agent: PUBLIC, or a READER of the Agent (`agentRowReadable`, the read gate's own predicate). A retired Agent keeps resolving for
 *     those readers: history keeps its author's name, judged on the row with its `deletedAt` ignored.
 *   - app: `canReadApp`, and the App's own key on itself.
 *   - worker: the worker profile read, which `platform` owns, asked through the `actorGates` slot. With no filler the answer is null.
 *   - session: the session read, through the same slot.
 *   - user: no identity for a caller with neither a user nor an App (an anonymous one).
 */
import type { Context, ContextBase } from './resolvers.helpers.js';
import { agentRowReadable, canReadApp, safeCanonicalUrn } from './resolvers.helpers.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import { normalizeUrnForLookup } from '../../../../../shared/lib/urn.js';
import { coreNeeds } from '../../../needs.js';

export type ActorRef = { id: string; name: string; urn: string | null };
export type GatedActorKind = 'worker' | 'agent' | 'app';

const caches = new WeakMap<Context, Map<string, Promise<ActorRef | null>>>();

/**
 * One lookup per actor per request. The cache is on the request's context, which is one caller's, so an answer is never
 * served to another caller.
 */
export function loadGatedActorRef(ctx: Context, kind: GatedActorKind, id: string): Promise<ActorRef | null> {
  let cache = caches.get(ctx);
  if (!cache) caches.set(ctx, (cache = new Map()));
  const key = `${kind}:${id}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = kind === 'worker' ? loadWorker(ctx, id) : kind === 'agent' ? loadAgent(ctx, id) : loadApp(ctx, id);
    cache.set(key, pending);
  }
  return pending;
}

async function loadWorker(ctx: Context, id: string): Promise<ActorRef | null> {
  const worker = await ctx.db.worker.findUnique({
    where: { id },
    select: {
      id: true, name: true, slug: true,
      app: { select: { id: true, name: true, urn: true, organizationId: true, ownerUserId: true, uninstalledAt: true, deletedAt: true } },
    },
  });
  if (!worker) return null;
  const gates = coreNeeds.use('actorGates')();
  if (!gates || !(await gates.workerReadable(ctx, worker.app))) return null;
  let urn: string | null = null;
  try {
    urn = composeWorkerUrn(normalizeUrnForLookup(worker.app.urn), worker.slug);
  } catch {
    urn = null;
  }
  // #8827: a Worker with no name is shown by its URN (D-2026-12-11-005).
  return { id: worker.id, name: worker.name ?? urn ?? worker.slug, urn };
}

async function loadAgent(ctx: Context, id: string): Promise<ActorRef | null> {
  // A soft-deleted Agent still names who wrote the node (history keeps resolving), to the Agent's own readers.
  const agent = await ctx.db.agent.findUnique({
    where: { id },
    select: { id: true, name: true, urn: true, visibility: true, organizationId: true, ownerUserId: true },
  });
  if (!agent || !(await agentRowReadable(ctx, agent))) return null;
  return { id: agent.id, name: agent.name, urn: safeCanonicalUrn('agent', agent.urn) };
}

async function loadApp(ctx: Context, id: string): Promise<ActorRef | null> {
  const app = await ctx.db.app.findUnique({
    where: { id },
    select: { id: true, name: true, urn: true, organizationId: true, ownerUserId: true, deletedAt: true },
  });
  // A deleted App answers null, as `Query.app` does.
  if (!app || app.deletedAt) return null;
  // The App's own key reads its own row, as `Query.app` lets it.
  if (ctx.appId !== app.id && !(await canReadApp(ctx, app))) return null;
  return { id: app.id, name: app.name, urn: safeCanonicalUrn('app', app.urn) };
}

/** A user is named only to a caller who is somebody: a user or an App key (hadron-internal#195, QXH B). Anonymous callers get none. */
export const mayNameUsers = (ctx: ContextBase): boolean => !!(ctx.userId || ctx.appId);

/** Whether `ctx` may read the session `id` (cor:acl:090:02), through the slot; false when nothing fills it. */
export async function mayReadSession(ctx: ContextBase, id: string): Promise<boolean> {
  const gates = coreNeeds.use('actorGates')();
  return gates ? gates.sessionReadable(ctx, id) : false;
}

/** The ids a signing request records for who asked, each kept only as far as that part's own read admits `ctx` (cor:dmo:130:03). */
export interface RequesterIds { userId: string | null; appId: string | null; workerId: string | null; sessionId: string | null }

export async function gatedRequester(ctx: Context, r: RequesterIds): Promise<RequesterIds> {
  const [appId, workerId, sessionId] = await Promise.all([
    r.appId ? loadGatedActorRef(ctx, 'app', r.appId).then((a) => a?.id ?? null) : null,
    r.workerId ? loadGatedActorRef(ctx, 'worker', r.workerId).then((w) => w?.id ?? null) : null,
    r.sessionId ? mayReadSession(ctx, r.sessionId).then((ok) => (ok ? r.sessionId : null)) : null,
  ]);
  return { userId: r.userId && mayNameUsers(ctx) ? r.userId : null, appId, workerId, sessionId };
}
