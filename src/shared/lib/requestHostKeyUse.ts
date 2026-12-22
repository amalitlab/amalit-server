/**
 * #5989 (cor:agt:070:07; QCM: one call is one use, a nested field read is not its own use): the per-request record of whether a
 * DOOR of the request has left a host key's use row. A field of an object a door returned runs outside the door's own async
 * context, so it cannot see the door through `AsyncLocalStorage` nesting; this store is opened once per HTTP request, around
 * the whole of Apollo, and the writers of a use row fill it AFTER the row exists: a row written apart stands, a row written in
 * a call's own transaction stands only if it committed (checked at the operation's end). The operation's settlement
 * reads it, so the outcome does not depend on resolver order (#6147). Batched HTTP requests are not enabled (a test pins the
 * 400), so one request is one operation. Outside a GraphQL request (an MCP tool, a job, a direct resolver call) there is no
 * store: nothing is marked and a field has no operation to join, so it parks nothing (#7045): `AgentTask.clonedFrom` records for
 * itself, and a signing field writes no row of its own.
 *
 * `signingFieldUsePlugin` settles what a field parked, at the operation's end, and marks the store as settling when it starts
 * ({@link markHostKeyUseSettles}); a field parks only then ({@link inHostKeyUseOperation}), so a route that opens the store
 * without the plugin cannot park a row nothing writes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrismaClient } from '../../generated/prisma/index.js';

/** How many of these uses committed, asked of the outer client in one query. The writer, in `team`, supplies it. */
export type CommittedUseCounter = (db: PrismaClient, ids: string[]) => Promise<number>;
/**
 * The references of one KIND to uses of a call's own transaction, with the counter that asks about that kind: a row id (a use
 * written in the call's transaction), or, in a request that holds its uses (#6234), a transaction id. The counter says, in
 * one query for all of them, how many COMMITTED (#7045).
 */
export type TxUseGroup = { ids: string[]; count: CommittedUseCounter };
/**
 * `doorRecorded`: a use was written or held apart (it stands). `txRows`: the references to uses of a call's own transaction,
 * one group per kind (#7555), each with its own counter, so a late row id (written by a caller that was told "not held" after
 * the uses were taken) is never counted as a transaction id and neither kind hides a use of the other that committed.
 */
export type RequestHostKeyUse = {
  doorRecorded: boolean;
  txRows: TxUseGroup[];
  settles?: boolean;
  /** #6234: the uses held for the request's one row; present only once the plugin that writes it has started. */
  uses?: HeldHostKeyUse[];
  /** #6234: the held uses were handed to the writer (once per request). */
  taken?: boolean;
  /** #6234: how many root fields have started, the next one's position. */
  rootCount?: number;
  /** #6234: the root fields still running (settled, never rejected), which the request's row waits for. */
  running?: Array<Promise<unknown>>;
  /** #7866: every root field that started, by its ordinal and its response key (the alias if it has one). */
  rootFields?: Array<{ ordinal: number; key: string }>;
};
export const requestHostKeyUseStorage = new AsyncLocalStorage<RequestHostKeyUse>();

/** A use row was written, in a write of its own, for a call of this request: any nested field read of the same request is part of it. */
export function markHostKeyDoorRecorded(): void {
  const store = requestHostKeyUseStorage.getStore();
  if (store) store.doorRecorded = true;
}

/** A reference to a use of a call's own transaction, filed under the counter that asks about its kind (one group per counter). */
function addTxReference(store: RequestHostKeyUse, id: string, count: CommittedUseCounter): void {
  const group = store.txRows.find((g) => g.count === count);
  if (group) group.ids.push(id);
  else store.txRows.push({ ids: [id], count });
}

/** A use row was written in a call's own transaction: it stands for the request only if `countCommitted` (run on the outer client at the operation's end) finds it. */
export function markHostKeyTxRow(id: string, countCommitted: CommittedUseCounter): void {
  const store = requestHostKeyUseStorage.getStore();
  if (!store) return;
  addTxReference(store, id, countCommitted);
}

/**
 * Did a door of the current request leave a use row? A row written apart stands; a row written in a transaction stands only
 * if it is there now, so a rollback (a deadlock, a serialization failure, a timeout) does not hide a nested field's parked
 * row. Read at the operation's end, from the outer client. False outside a GraphQL request.
 */
export async function hostKeyDoorRecorded(db: PrismaClient): Promise<boolean> {
  const store = requestHostKeyUseStorage.getStore();
  if (!store) return false;
  if (store.doorRecorded) return true;
  // A group exists only with its first id and its counter, so none is empty and none lacks a counter (#7555).
  for (const group of store.txRows) {
    if ((await group.count(db, group.ids)) > 0) return true;
  }
  return false;
}

/** The operation's settling plugin announces itself: from here on a field of this request may park its use, because something will write it. */
export function markHostKeyUseSettles(): void {
  const store = requestHostKeyUseStorage.getStore();
  if (store) store.settles = true;
}

/** Is there something to settle a field's use at the end of this request? True only when the store is open AND the settling plugin has started on it, so a route with the store but no plugin makes the field record for itself. */
export function inHostKeyUseOperation(): boolean {
  return requestHostKeyUseStorage.getStore()?.settles === true;
}

/**
 * #6234 (cor:agt:070:07; QEG-QEJ, all A: one request is one use, holding every action, the sum of its counts and the first
 * refusal code, mutations included): a host key's use, held for the request's one row instead of written when it happens.
 * `root` is the root field it was recorded under (its position in the operation, {@link withRootFieldOrdinals}); `seq` its
 * order within the request. `xid` names the transaction a use recorded in a call's own transaction belongs to: it counts only
 * if that transaction COMMITTED (a rolled-back try, a deadlock retry, records nothing). A use recorded apart has none.
 */
export type HeldHostKeyUse = {
  root: number;
  seq: number;
  appKeyId: string;
  appId: string;
  hostId: string;
  action: string;
  operationId: string | null;
  count: number | null;
  refusedCode: string | null;
  xid: string | null;
};

/** The request holds its uses for one row ({@link markHostKeyUsesHeld}): only the plugin that writes that row turns this on. */
export function holdsHostKeyUses(): boolean {
  return requestHostKeyUseStorage.getStore()?.uses !== undefined;
}

/** The plugin that writes the request's one row announces itself: from here the use writers hold their uses for it. */
export function markHostKeyUsesHeld(): void {
  const store = requestHostKeyUseStorage.getStore();
  if (store && !store.uses) store.uses = [];
}

/**
 * Hold a use for the request's one row. False when the request does not hold (no store, or no plugin to write it): the
 * caller then writes its own row, as outside a GraphQL request. A use held apart marks the request at once (it stands); one
 * held in a transaction marks it through `countCommitted`, judged at the operation's end, like {@link markHostKeyTxRow}.
 */
export function holdHostKeyUse(use: Omit<HeldHostKeyUse, 'root' | 'seq'>, countCommitted?: CommittedUseCounter): boolean {
  const store = requestHostKeyUseStorage.getStore();
  // After the row was written (a root field still running when the answer went, which the settlement waits for, so this is
  // the backstop): the caller writes its own row rather than lose the use.
  if (!store?.uses || store.taken) return false;
  store.uses.push({ ...use, root: rootFieldOrdinal.getStore() ?? Number.MAX_SAFE_INTEGER, seq: store.uses.length });
  if (countCommitted && use.xid !== null) addTxReference(store, use.xid, countCommitted);
  else store.doorRecorded = true;
  return true;
}

/**
 * Wait until every root field of the request has finished, or `boundMs` has passed (#7479 item 3). graphql-js answers as soon
 * as a refused NON-NULL root field nulls the whole `data`, while its siblings may still be running, and those record their
 * uses when they finish: the request's row waits for them, so one row holds them all. A root started while waiting is waited
 * for too. The wait is BOUNDED, because a sibling that hangs would otherwise hold the answer to the caller with it: true when
 * every root finished, false at the bound. At the bound the row is written with what it holds, and a use a root records
 * after that is written on its own row (the backstop in {@link holdHostKeyUse}: the use is never lost, only not in the one row).
 */
export async function rootFieldsFinished(boundMs: number = Number.POSITIVE_INFINITY): Promise<boolean> {
  const store = requestHostKeyUseStorage.getStore();
  const deadline = Date.now() + boundMs;
  // The batch is taken BEFORE the await: a root that starts while it is awaited is past `seen` and waited for next round.
  for (let seen = 0; store?.running && seen < store.running.length;) {
    const batch = store.running.slice(seen);
    seen += batch.length;
    if (!Number.isFinite(boundMs)) { await Promise.all(batch); continue; }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), Math.max(0, deadline - Date.now())); });
    const timedOut = await Promise.race([Promise.all(batch).then(() => false), late]);
    clearTimeout(timer);
    if (timedOut) return false;
  }
  return true;
}

/** The uses the request held, once: a second call (a context shared by two settlements) gets none, so the row is written once. */
export function takeHeldHostKeyUses(): HeldHostKeyUse[] {
  const store = requestHostKeyUseStorage.getStore();
  if (!store?.uses || store.taken) return [];
  store.taken = true;
  return store.uses;
}

/** #7866: the root fields that started in this request, in order, each with the key it answers under in the response. */
export function startedRootFields(): ReadonlyArray<{ ordinal: number; key: string }> {
  return requestHostKeyUseStorage.getStore()?.rootFields ?? [];
}

/** The root field (its position among the operation's root fields) the current code runs under. */
const rootFieldOrdinal = new AsyncLocalStorage<number>();

type FieldResolver = (...args: unknown[]) => unknown;

/**
 * #6234: run every Query and Mutation root field under its position in the operation, so the request's one use row lists
 * actions and picks its refusal code in ROOT-FIELD order, not in the order concurrent root fields happened to finish.
 * graphql-js starts the root fields of an operation one after another, in the document's order (a query's run on together,
 * a mutation's in series), so the n-th root resolver to start is the n-th root field. Outside a request store it changes
 * nothing. Only the two root types are wrapped; a field of any other type runs under its root's position.
 */
export function withRootFieldOrdinals<R>(resolvers: R): R {
  if (Array.isArray(resolvers)) return resolvers.map((r) => withRootFieldOrdinals(r)) as R;
  const map = resolvers as Record<string, unknown>;
  const out: Record<string, unknown> = { ...map };
  for (const type of ['Query', 'Mutation']) {
    const fields = map[type] as Record<string, unknown> | undefined;
    if (!fields) continue;
    out[type] = Object.fromEntries(Object.entries(fields).map(([name, field]) => {
      if (typeof field === 'function') return [name, atRootOrdinal(field as FieldResolver)];
      const resolve = (field as { resolve?: unknown } | null)?.resolve;
      if (typeof resolve === 'function') return [name, { ...(field as object), resolve: atRootOrdinal(resolve as FieldResolver) }];
      return [name, field];
    }));
  }
  return out as R;
}

function atRootOrdinal(resolve: FieldResolver): FieldResolver {
  return function (this: unknown, ...args: unknown[]) {
    const store = requestHostKeyUseStorage.getStore();
    if (!store) return resolve.apply(this, args);
    const ordinal = store.rootCount ?? 0;
    store.rootCount = ordinal + 1;
    const key = (args[3] as { path?: { key?: unknown } } | undefined)?.path?.key;
    if (typeof key === 'string') (store.rootFields ??= []).push({ ordinal, key });
    const out = rootFieldOrdinal.run(ordinal, () => resolve.apply(this, args));
    if (out && typeof (out as { then?: unknown }).then === 'function') {
      (store.running ??= []).push(Promise.resolve(out).then(() => undefined, () => undefined));
    }
    return out;
  };
}
