/**
 * What `proj`'s task doors ask of `team`, through `proj`'s slots (`../../needs.ts`, "The task doors' slots";
 * hadron-server#6890, slice 26 of #6864).
 *
 * As in `platform/lib/workerWriteNeeds.ts`: each call here has the name and the arguments of `team`'s function that
 * answers it, so `api/graphql/schema/resolvers.agentTask.ts` and `matcher.ts` call it exactly as they called `team`'s
 * function before the slot: the same client, the same place in the transaction, the same lock order. A call asks its
 * slot each time; nothing is kept between calls. Every one of `team`'s functions answered with a promise already, so
 * none of the calls changes from waited-on to not; `runAsSelfRecordedKeyCall` answered with its `fn`'s promise and
 * still does, run inside `team`'s mark.
 *
 * A call through an empty slot rejects (`NeedsUnfilledError`), and the task door with it. A server cannot reach that
 * state: each slot is required, and `createServer` refuses to start without it.
 */
import { projNeeds } from '../../needs.js';
import type {
  AssigneeStops, AssignmentLaunch, ContextResets, EventPayloads, HostKeyDoors, SessionEnds, StoppedAndHeld, WakeBudget,
} from '../../needs.js';

const sessionEnds = () => projNeeds.use('sessionEnds')();
const hostKeyDoors = () => projNeeds.use('hostKeyDoors')();

/** The App's stop fence, from `stoppedAndHeld` (#6889): the one lock of that record, taken at the caller's place in the order. */
export const lockStopFence: StoppedAndHeld['lockStopFence'] = async (tx, appId, mode) =>
  (await projNeeds.use('stoppedAndHeld')()).lockStopFence(tx, appId, mode);

export const refuseStoppedAssignee: AssigneeStops['refuseStoppedAssignee'] = async (tx, appId, workerId, now, taskId) =>
  (await projNeeds.use('assigneeStops')()).refuseStoppedAssignee(tx, appId, workerId, now, taskId);

export const lockWakeBudget: WakeBudget['lockWakeBudget'] = async (tx, appId) =>
  (await projNeeds.use('wakeBudget')()).lockWakeBudget(tx, appId);

/**
 * `now` and `anchor` are handed on only when the caller gave them, so `team`'s own defaults (`new Date()` and
 * `anchorNow()`, taken beside each other at the call) stay the defaults.
 */
export const launchForAssignment: AssignmentLaunch['launchForAssignment'] = async (db, a, ...rest) =>
  (await projNeeds.use('assignmentLaunch')()).launchForAssignment(db, a, ...rest);

export const requestSessionEnd: SessionEnds['requestSessionEnd'] = async (tx, args) =>
  (await sessionEnds()).requestSessionEnd(tx, args);
export const withdrawSessionEndRequests: SessionEnds['withdrawSessionEndRequests'] = async (tx, workerId, now) =>
  (await sessionEnds()).withdrawSessionEndRequests(tx, workerId, now);

export const requestContextResetSafely: ContextResets['requestContextResetSafely'] = async (tx, a) =>
  (await projNeeds.use('contextResets')()).requestContextResetSafely(tx, a);

export const keyHostId: HostKeyDoors['keyHostId'] = async (db, key) =>
  (await hostKeyDoors()).keyHostId(db, key);
export async function runAsSelfRecordedKeyCall<T>(fn: () => Promise<T>): Promise<T> {
  return (await hostKeyDoors()).runAsSelfRecordedKeyCall(fn);
}

export const eventPayloadFor: EventPayloads['eventPayloadFor'] = async (e, ctx) =>
  (await projNeeds.use('eventPayloads')()).eventPayloadFor(e, ctx);
