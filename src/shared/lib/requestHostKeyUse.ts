/**
 * #5989 (cor:agt:070:07; QCM: one call is one use, a nested field read is not its own use): the per-request mark of whether a
 * DOOR of the request has recorded (or is recording) a host key's use. A field of an object a door returned runs outside the
 * door's own async context, so it cannot see the door through `AsyncLocalStorage` nesting; this store is opened once per HTTP
 * request, around the whole of Apollo, and the writers of a use row set it. A field that resolves before or after its door
 * reads the same flag, so the outcome does not depend on resolver order (#6147). One store per HTTP request, so a batch of
 * operations in one request shares it: the first door of the batch stands for all (the same limit as the signing fields').
 * Outside a GraphQL request (an MCP tool, a job, a direct resolver call) there is no store: nothing is marked and a field
 * has no operation to join, so it records for itself as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestHostKeyUseStorage = new AsyncLocalStorage<{ doorRecorded: boolean }>();

/** A use row is being written for a call of this request: any nested field read of the same request is part of it. */
export function markHostKeyDoorRecorded(): void {
  const store = requestHostKeyUseStorage.getStore();
  if (store) store.doorRecorded = true;
}

/** Has a door of the current request recorded a host key use? False outside a GraphQL request. */
export function hostKeyDoorRecorded(): boolean {
  return requestHostKeyUseStorage.getStore()?.doorRecorded === true;
}

/** Is there an operation to settle a field's use at the end of? True only inside a GraphQL request that opened the store. */
export function inHostKeyUseOperation(): boolean {
  return requestHostKeyUseStorage.getStore() !== undefined;
}
