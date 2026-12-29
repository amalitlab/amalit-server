/**
 * amalit-server#6332: the stored form of a LOG value, the one place it is read and written (A2's append, Slice B's merge).
 * Agreed on the issue (comment 8197347606):
 *
 *   `{ "entries": [{ "seq": <int>, "at": "<ISO 8601 UTC, ms, Z>", "value": <any JSON> }] }`, no other keys.
 *
 * - `entries` is sorted by `seq`, strictly ascending. Gaps are allowed (deleting an entry leaves one); every `seq` is below
 *   the row's `log_next_seq`, and a number is never reused.
 * - `at` is the server's time when the entry was appended, never a time the model gives. A merge keeps it.
 * - `.last` is the entry with the highest `seq` (a correction appends, so the last appended wins).
 * - An encrypted log is sealed as a whole; these functions see only the plaintext.
 *
 * Pure functions. A stored value that breaks the shape throws: a log is never repaired or cut silently.
 */

export interface LogEntry {
  seq: number;
  at: string;
  value: unknown;
}

export interface LogValue {
  entries: LogEntry[];
}

export class LogValueShapeError extends Error {
  constructor(what: string) {
    super(`chatbot value log: ${what}`);
    this.name = 'LogValueShapeError';
  }
}

const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Read a stored log, checking its shape against the row's `log_next_seq`. Throws {@link LogValueShapeError}. */
export function parseLogValue(stored: unknown, logNextSeq: number): LogValue {
  if (!isRecord(stored) || Object.keys(stored).length !== 1 || !Array.isArray(stored.entries)) {
    throw new LogValueShapeError('not { entries: [...] }');
  }
  let previous = 0;
  const entries: LogEntry[] = [];
  for (const raw of stored.entries) {
    if (!isRecord(raw) || Object.keys(raw).length !== 3 || !('value' in raw)) throw new LogValueShapeError('an entry is not { seq, at, value }');
    const { seq, at, value } = raw;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= previous) throw new LogValueShapeError('seq is not ascending');
    if (seq >= logNextSeq) throw new LogValueShapeError('seq is not below log_next_seq');
    if (typeof at !== 'string' || !AT.test(at)) throw new LogValueShapeError('at is not an ISO UTC time');
    entries.push({ seq, at, value });
    previous = seq;
  }
  return { entries };
}

/**
 * Append `values` to `log` with numbers counting up from `logNextSeq`, each keeping its own `at`. Answers the new log and
 * the row's next `log_next_seq`. The entries already there keep their numbers.
 */
export function appendLogEntries(
  log: LogValue,
  logNextSeq: number,
  values: ReadonlyArray<{ at: string; value: unknown }>,
): { log: LogValue; logNextSeq: number } {
  let next = logNextSeq;
  const appended = values.map(({ at, value }) => {
    if (!AT.test(at)) throw new LogValueShapeError('at is not an ISO UTC time');
    return { seq: next++, at, value };
  });
  return { log: { entries: [...log.entries, ...appended] }, logNextSeq: next };
}

/** A new log's first state: empty, numbering from 1. */
export function emptyLog(): { log: LogValue; logNextSeq: number } {
  return { log: { entries: [] }, logNextSeq: 1 };
}

/** The newest entry (highest `seq`), or null for an empty log. What `.last` reads. */
export function lastLogEntry(log: LogValue): LogEntry | null {
  return log.entries.length > 0 ? log.entries[log.entries.length - 1] : null;
}
