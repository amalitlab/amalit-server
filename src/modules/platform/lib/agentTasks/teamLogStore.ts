/**
 * #6880 — the owner's doors for the team event log's other writes. `AgentTeamEvent`, `AgentTeamAlarmSchedule` and
 * `WorkerAvailability` are `platform`'s tables (QOQ, answered A), so a module above writes them through here instead of
 * with a Prisma call of its own. New events are appended by `events.ts`.
 *
 * Each door is a pass-through: the caller's transaction, the caller's arguments, Prisma's own result. The predicate
 * that makes a write safe under concurrency stays with the caller that knows the rule.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';

/** Stamp one event row (an alarm's acknowledgement). */
export function updateTeamEvent(tx: Prisma.TransactionClient, args: Prisma.AgentTeamEventUpdateArgs) {
  return tx.agentTeamEvent.update(args);
}

export function createAlarmSchedule(tx: Prisma.TransactionClient, args: Prisma.AgentTeamAlarmScheduleCreateManyArgs) {
  return tx.agentTeamAlarmSchedule.createMany(args);
}

export function updateAlarmSchedule(tx: Prisma.TransactionClient, args: Prisma.AgentTeamAlarmScheduleUpdateManyArgs) {
  return tx.agentTeamAlarmSchedule.updateMany(args);
}

export function updateWorkerAvailability(tx: Prisma.TransactionClient, args: Prisma.WorkerAvailabilityUpdateArgs) {
  return tx.workerAvailability.update(args);
}

export function updateWorkerAvailabilities(tx: Prisma.TransactionClient, args: Prisma.WorkerAvailabilityUpdateManyArgs) {
  return tx.workerAvailability.updateMany(args);
}

export function upsertWorkerAvailability(tx: Prisma.TransactionClient, args: Prisma.WorkerAvailabilityUpsertArgs) {
  return tx.workerAvailability.upsert(args);
}
