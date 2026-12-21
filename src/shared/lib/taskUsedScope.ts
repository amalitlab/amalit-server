/**
 * #6360 — the role task the write now running claims (`authoredWith`), for the two places that record it, as
 * `requestActor.ts` does for who is writing: the database client stamps the node row, and the revision snapshot
 * stamps the row of the edit.
 *
 * One scope per write door, so two writes of one request never share a claim. Outside a scope the claim is nothing:
 * an authored write by any other path clears the node's claim, as it clears `updatedBy*`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface TaskUsedRecord {
  updatedUsing: string | null;
  updatedUsingRevision: number | null;
  updatedUsingReason: string | null;
}

export const NO_TASK_USED: Readonly<TaskUsedRecord> = Object.freeze({ updatedUsing: null, updatedUsingRevision: null, updatedUsingReason: null });

/** The holder a door opens; `record` is set only once the claim has passed every check. */
export interface TaskUsedScope { record: Readonly<TaskUsedRecord> | null }

export const taskUsedStorage = new AsyncLocalStorage<TaskUsedScope>();

export function currentTaskUsed(): Readonly<TaskUsedRecord> {
  return taskUsedStorage.getStore()?.record ?? NO_TASK_USED;
}
