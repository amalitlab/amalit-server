/**
 * What `platform`'s `createApp`, worker view and task-reference doors ask of `proj`, through `platform`'s slots `projectZero`, `modelGroups` and `taskRefs`
 * (`../needs.ts`, "Three slots of `proj`"; hadron-server#6882, slice 18 of #6153).
 *
 * As in `needsCalls.ts`: each call has the name and the arguments of the function that answers it, so its callers call
 * it exactly as they called `proj`'s function before the slot. The caller's client or transaction is handed on as it
 * is. A call asks its slot each time; nothing is kept between calls. `matchingModelGroupNames` was synchronous; it
 * answers with a promise now, because every slot does.
 */
import { platformNeeds } from '../needs.js';
import type { ModelGroupsNeed, ProjectZeroNeed, TaskRefsNeed } from '../needs.js';

export const ensureProjectZero: ProjectZeroNeed['ensureProjectZero'] = async (tx, appId, owner) =>
  (await platformNeeds.use('projectZero')()).ensureProjectZero(tx, appId, owner);

export const effectiveModelGroups: ModelGroupsNeed['effectiveModelGroups'] = async (db, appId, agentId) =>
  (await platformNeeds.use('modelGroups')()).effectiveModelGroups(db, appId, agentId);

export const matchingModelGroupNames = async (...args: Parameters<ModelGroupsNeed['matchingModelGroupNames']>): Promise<string[]> =>
  (await platformNeeds.use('modelGroups')()).matchingModelGroupNames(...args);

/** #7497: a task reference to the task id it names, or null. The caller's context is handed on as it is. */
export const resolveTaskRef: TaskRefsNeed['resolveTaskRef'] = async (ctx, ref, inApp) =>
  (await platformNeeds.use('taskRefs')()).resolveTaskRef(ctx, ref, inApp);
