/**
 * #6311 — a task or assignment event code as a ticker reason (cor:agt:080:01, :10; D-2026-12-01-R16: a ticker names the
 * code, a role Agent's list or a single worker subscribes to the ticker).
 *
 * The grammar is `task:<type>` over every member of `TASK_EVENT_TYPES` and `assignment:<type>` over every member of
 * `ASSIGNMENT_EVENT_TYPES`, where `<type>` is the event type without its first segment (`task.finished` is `task:finished`,
 * `task.waiting.set` is `task:waiting.set`, `assignment.matched` is `assignment:matched`). The lists are read from those
 * constants, so a new type is subscribable by being added there. Review and question types are outside this slice, and
 * `PASSIVE_EVENT_TYPES` only means "never counts as activity, never clears a wake": a passive task type is a valid code
 * and wakes like any other. Codes live in the ticker's own `event_reasons` column, never in `reasons`: the previous image
 * maps every `reasons` value onto the closed TickerReason enum.
 */

import { ASSIGNMENT_EVENT_TYPES, TASK_EVENT_TYPES } from '../../../platform/lib/agentTasks/events.js';

export const TASK_REASON_PREFIX = 'task:';
export const ASSIGNMENT_REASON_PREFIX = 'assignment:';

/** `task.finished` -> `task:finished`; `assignment.matched` -> `assignment:matched`. */
const reasonOfType = (type: string): string => type.replace('.', ':');
/** The inverse: `task:finished` -> `task.finished`. */
export const eventTypeOfReason = (reason: string): string => reason.replace(':', '.');

/** Every writable event reason, canonical order: the task types, then the assignment types. */
export const EVENT_REASONS: readonly string[] = [...TASK_EVENT_TYPES, ...ASSIGNMENT_EVENT_TYPES].map(reasonOfType);

/** The event types a stored `event_reasons` array subscribes to that are still writable (a retired code never matches). */
export const liveEventTypes = (stored: readonly string[]): string[] =>
  EVENT_REASONS.filter((r) => stored.includes(r)).map(eventTypeOfReason);

/** The wire name of a stored list: every stored string, retired ones too, so a client sees what is stored. */
export const eventReasonsOf = (stored: readonly string[]): string[] => [...stored];

/** A task tag or an assignee role as the filter options spell them: trimmed, non-empty, at most 64 characters, no whitespace. */
export const FILTER_VALUE_MAX = 64;
