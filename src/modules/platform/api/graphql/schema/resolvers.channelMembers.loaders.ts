/**
 * #9214 (#8888 follow-up): request-scoped batching for the Channel member lists. A page serves up to 200 rows, and each
 * row's `user`, `worker` and (through the worker) `agent` was its own query; the repo has no DataLoader, so this is the
 * small piece those fields need: ids asked in one tick go out as one `findMany`.
 *
 * Same answers as the per-row reads they replace (a soft-deleted or anonymized user included: nothing is filtered that
 * the per-row read did not filter), and the same gates: the Worker licence filter and `readableNestedAgent` still decide
 * each row. The state is held per request context, in a WeakMap keyed by the context object itself, so it is never
 * shared across callers, requests or sessions; a context copy (`withoutRequestCaches`, a transaction's) starts empty.
 *
 * Batched in a query operation only (see `inQuery`). Two limits, on purpose. The WeakMap sits beside the repo's `*Cache` convention (which `withoutRequestCaches` strips by
 * key suffix): it is correct because a copy is a NEW object, so code that changed `ctx.db` or `ctx.sessionId` on the same
 * object in place after a write would be served the earlier answer; no resolver here does. And a key's answer, a miss
 * included, is kept for the whole request: a document that changes a Worker, a user or an Agent between two member reads
 * shows the earlier answer for the second, as every other per-request memo of this API does.
 */
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { workerLicenceFilter } from '../../../lib/channelMembers.js';

/** Asks for ids in one tick; the first ask of the tick sends one batch for all of them. */
function batched<K extends string, V>(load: (keys: K[]) => Promise<Map<K, V>>): (key: K) => Promise<V | undefined> {
  const settled = new Map<K, Promise<V | undefined>>();
  let queue: K[] = [];
  let flush: Promise<Map<K, V>> | null = null;
  return (key) => {
    const known = settled.get(key);
    if (known) return known;
    queue.push(key);
    flush ??= Promise.resolve().then(() => {
      const keys = queue;
      queue = [];
      flush = null;
      return load(keys);
    });
    const batch = flush;
    const answer = batch.then((found) => found.get(key));
    settled.set(key, answer);
    // A failed batch is not remembered: the next ask sends it again.
    answer.catch(() => { if (settled.get(key) === answer) settled.delete(key); });
    return answer;
  };
}

export type MemberUserView = { handle: string; displayName: string } | null;
export type MemberWorkerRow = {
  id: string; name: string | null; slug: string; runBy: unknown; appId: string; agentId: string; app: { urn: string };
};

const WORKER_SELECT = { id: true, name: true, slug: true, runBy: true, appId: true, agentId: true, app: { select: { urn: true } } } as const;

/** The Agent read gate a caller passes in (`readableNestedAgent`): it stays named in the resolver file, where the cross-parent manifest looks for it. */
export type AgentGate = (ctx: Context, row: any) => Promise<unknown>;

type Loaders = {
  workerId?: Promise<string | null>;
  user: (id: string) => Promise<MemberUserView | undefined>;
  worker: (id: string) => Promise<MemberWorkerRow | null | undefined>;
  agent: (id: string, gate: AgentGate) => Promise<unknown>;
};

const loaders = new WeakMap<object, Loaders>();

function loadersOf(ctx: Context): Loaders {
  let l = loaders.get(ctx);
  if (l) return l;
  const visible = workerLicenceFilter(ctx.db);
  const agents = new Map<string, Promise<unknown>>();
  const agentRows = batched<string, NonNullable<Awaited<ReturnType<Context['db']['agent']['findUnique']>>>>(async (ids) => {
    const rows = await ctx.db.agent.findMany({ where: { id: { in: [...new Set(ids)] } } });
    return new Map(rows.map((r) => [r.id, r]));
  });
  l = {
    user: batched<string, MemberUserView>(async (ids) => {
      const rows = await ctx.db.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, handle: true, name: true } });
      // #552: another tenant's person shows by handle and display name only; the projection type has nothing else.
      return new Map(rows.map((u) => [u.id, { handle: u.handle, displayName: u.name?.trim() || u.handle }]));
    }),
    worker: (() => {
      const rows = batched<string, MemberWorkerRow>(async (ids) => {
        const found = await ctx.db.worker.findMany({
          where: { id: { in: [...new Set(ids)] } },
          select: WORKER_SELECT,
        });
        return new Map(found.map((w) => [w.id, w as MemberWorkerRow]));
      });
      return async (id: string) => {
        const w = await rows(id);
        return w && (await visible(w)) ? w : null;
      };
    })(),
    agent: (id: string, gate: AgentGate) => {
      let answer = agents.get(id);
      if (!answer) {
        answer = agentRows(id).then((row) => gate(ctx, row));
        agents.set(id, answer);
        answer.catch(() => { if (agents.get(id) === answer) agents.delete(id); });
      }
      return answer;
    },
  };
  loaders.set(ctx, l);
  return l;
}

/**
 * Batched only while a QUERY operation executes (`ctx.membershipReadsCache` is set then and only then, #6293): a mutation
 * can change a membership, an Agent's access or a Worker's licence and answer in the same request, so its fields read the
 * database every time, one row at a time, as before. Louis's LOCAL F1 on #9217.
 */
const inQuery = (ctx: Context) => ctx.membershipReadsCache !== undefined;

export const memberUser = (ctx: Context, userId: string) =>
  inQuery(ctx) ? loadersOf(ctx).user(userId).then((v) => v ?? null) : directUser(ctx, userId);
export const memberWorker = (ctx: Context, workerId: string) =>
  inQuery(ctx) ? loadersOf(ctx).worker(workerId).then((v) => v ?? null) : directWorker(ctx, workerId);
export const memberAgent = (ctx: Context, agentId: string, gate: AgentGate) =>
  inQuery(ctx)
    ? loadersOf(ctx).agent(agentId, gate)
    : ctx.db.agent.findUnique({ where: { id: agentId } }).then((row) => gate(ctx, row));

async function directUser(ctx: Context, userId: string): Promise<MemberUserView> {
  const u = await ctx.db.user.findUnique({ where: { id: userId }, select: { handle: true, name: true } });
  return u ? { handle: u.handle, displayName: u.name?.trim() || u.handle } : null;
}

async function directWorker(ctx: Context, workerId: string): Promise<MemberWorkerRow | null> {
  const w = await ctx.db.worker.findUnique({ where: { id: workerId }, select: WORKER_SELECT });
  return w && (await workerLicenceFilter(ctx.db)(w)) ? (w as MemberWorkerRow) : null;
}

/**
 * The caller's session Worker, asked once per request (never across requests or sessions: the context is the request's).
 * Memoised in a mutation too: no membership change alters which Worker a session is bound to.
 */
export function memoCallerWorkerId(ctx: Context, read: () => Promise<string | null>): Promise<string | null> {
  const l = loadersOf(ctx);
  if (!l.workerId) {
    const pending = read();
    l.workerId = pending;
    pending.catch(() => { if (l.workerId === pending) l.workerId = undefined; });
  }
  return l.workerId;
}
