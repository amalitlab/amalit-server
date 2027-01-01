/**
 * Does a worker's or a family's availability record make it unavailable now (cor:agt:060:02, :07, cor:agt:050:27)?
 * Moved down from `proj/lib/agentTasks/availability.ts` (hadron-server#6882, slice 18 of #6153), which re-exports it:
 * `platform`'s worker view reads the one predicate, and it reads no table.
 */
/** The fields of an availability record the predicate reads. */
export type AvailabilityRecord = {
  state: string;
  reason: string | null;
  until: Date | null;
  setAt: Date;
  /** #3865: the full stored row carries who set it; the predicate does not read it. */
  setBy?: string;
  /** #2162: a `resetting` mark's stop instant; activity after it ends the mark. Absent reads as null. */
  clearsOnActivityAfter?: Date | null;
} | null;

/**
 * Does this record make its subject unavailable for work right now? No record,
 * an `available` record, a lapsed `until`, and a `stalled` mark the worker has
 * since acted past all read as no.
 */
export function recordInEffect(record: AvailabilityRecord, now: Date, lastActivityAt: Date | null = null): boolean {
  if (!record || record.state !== 'unavailable') return false;
  // cor:agt:060:02: a passed `until` reads as available, before the sweep records the lapse (#1766).
  if (record.until && record.until.getTime() <= now.getTime()) return false;
  // cor:agt:060:07 (Proposed): the worker's next activity ends a stall mark.
  if (record.reason === 'stalled' && lastActivityAt && lastActivityAt.getTime() > record.setAt.getTime()) return false;
  // #2162 (cor:agt:050:27): the relaunched agent's first activity ends a `resetting` mark. Only activity AFTER the host
  // reported the old agent stopped counts, never after the mark was set: the old agent's own last calls, between the
  // claim and the stop, must not lift it.
  if (record.reason === 'resetting' && record.clearsOnActivityAfter && lastActivityAt
      && lastActivityAt.getTime() > record.clearsOnActivityAfter.getTime()) return false;
  return true;
}
