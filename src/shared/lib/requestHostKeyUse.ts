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

/** How many of these use rows are committed, asked of the outer client. The writer, in `team`, owns the table and supplies it. */
export type CommittedUseCounter = (db: PrismaClient, ids: string[]) => Promise<number>;
/**
 * `doorRecorded`: a row was written apart (it stands). `txRows`: the ids of the rows written inside a call's own transaction;
 * `countCommitted` says, in one query for all of them, how many COMMITTED (#7045).
 */
export type RequestHostKeyUse = { doorRecorded: boolean; txRows: string[]; countCommitted?: CommittedUseCounter; settles?: boolean };
export const requestHostKeyUseStorage = new AsyncLocalStorage<RequestHostKeyUse>();

/** A use row was written, in a write of its own, for a call of this request: any nested field read of the same request is part of it. */
export function markHostKeyDoorRecorded(): void {
  const store = requestHostKeyUseStorage.getStore();
  if (store) store.doorRecorded = true;
}

/** A use row was written in a call's own transaction: it stands for the request only if `countCommitted` (run on the outer client at the operation's end) finds it. */
export function markHostKeyTxRow(id: string, countCommitted: CommittedUseCounter): void {
  const store = requestHostKeyUseStorage.getStore();
  if (!store) return;
  store.txRows.push(id);
  store.countCommitted = countCommitted;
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
  if (!store.countCommitted) return false; // set with the first id, so never an empty list
  return (await store.countCommitted(db, store.txRows)) > 0;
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
