/**
 * amalit-server#6332: the one codec of a chatbot value of shape LOG, shared by A2's append and Slice B's
 * account merge, so the format lives in one place (Byron, issuecomment-8197347606; hrn:node:hadronmemory.com:specs:cor:cht:010:02,
 * "Shapes": a log numbers its entries, a gap stays, a number is never reused, `.last` is the newest by number).
 *
 * The stored JSON is `{ entries: [{ seq, at, value }] }`, nothing else: `entries` strictly ascending by `seq` (gaps allowed),
 * every `seq` below the row's `log_next_seq`, `at` the server's ISO 8601 UTC time with milliseconds. Pure functions; a value
 * that breaks the format throws {@link LogValueMalformed}, whose message names no key and no value.
 */

import { GraphQLError } from 'graphql';

export type LogEntry = { seq: number; at: string; value: unknown };
export type LogValue = { entries: LogEntry[] };

const ISO_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * A stored log value that breaks the format: stored data a write door should never have let in. Coded
 * `CHATBOT_LOG_MALFORMED` (#9545); the message and the extensions name the broken rule only, never a key, a value or
 * a row id. The account merge reads every log before its first write and turns this into its own refusal
 * (`MERGE_CHATBOT_LOG_MALFORMED`, store.ts).
 */
export class LogValueMalformed extends GraphQLError {
  constructor(readonly reason: string) {
    super(`A stored chatbot log value is malformed (${reason}).`, { extensions: { code: 'CHATBOT_LOG_MALFORMED' } });
    this.name = 'LogValueMalformed';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parse a stored LOG value against the row's `log_next_seq`; throws {@link LogValueMalformed} on any break of the format. */
export function parseLogValue(raw: unknown, logNextSeq: number): LogValue {
  if (!isRecord(raw) || Object.keys(raw).length !== 1 || !Array.isArray(raw.entries)) throw new LogValueMalformed('not { entries }');
  let previous = 0;
  const entries = raw.entries.map((e): LogEntry => {
    if (!isRecord(e) || Object.keys(e).sort().join(',') !== 'at,seq,value') throw new LogValueMalformed('entry keys');
    const { seq, at, value } = e;
    if (!Number.isInteger(seq) || (seq as number) <= previous) throw new LogValueMalformed('seq not strictly ascending');
    if ((seq as number) >= logNextSeq) throw new LogValueMalformed('seq not below log_next_seq');
    if (typeof at !== 'string' || !ISO_UTC_MS.test(at)) throw new LogValueMalformed('at not ISO UTC with ms');
    previous = seq as number;
    return { seq: seq as number, at, value };
  });
  return { entries };
}

/**
 * Append `values` (each with its own `at`) to `log` in the order given, numbering from `logNextSeq`. Returns the new value
 * and the new `log_next_seq`. Existing entries keep their numbers; nothing is dropped or cut (a limit is the writer's rule).
 */
export function appendLogEntries(
  log: LogValue,
  logNextSeq: number,
  values: ReadonlyArray<{ at: string; value: unknown }>,
): { value: LogValue; logNextSeq: number } {
  let next = logNextSeq;
  const appended = values.map(({ at, value }) => {
    if (!ISO_UTC_MS.test(at)) throw new LogValueMalformed('at not ISO UTC with ms');
    return { seq: next++, at, value };
  });
  return { value: { entries: [...log.entries, ...appended] }, logNextSeq: next };
}

/** A new log's first state (A2's append): empty, numbering from 1. */
export function emptyLog(): { log: LogValue; logNextSeq: number } {
  return { log: { entries: [] }, logNextSeq: 1 };
}

/** The newest entry (highest `seq`), or null for an empty log. What `.last` reads. */
export function lastLogEntry(log: LogValue): LogEntry | null {
  return log.entries.length > 0 ? log.entries[log.entries.length - 1] : null;
}
