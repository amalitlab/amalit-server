/**
 * #6321: what the personal-data access operations accept. Every bound refuses; nothing is cut. Lengths count characters
 * (code points), as the table's CHECKs do.
 */
import { GraphQLError } from 'graphql';
import { pathPatternProblem } from './listPatterns.js';

export const MAX_LIST_ENTRIES = 200;
/** All patterns of one list together: the hook reads the whole list, and each change row keeps a copy of it. */
export const MAX_LIST_CHARS = 32_768;
export const MAX_PATH = 1024;
export const MAX_TOOL_NAME = 128;
export const MAX_HARNESS = 32;
export const MAX_SESSION_ID = 64;
export const MAX_MISSED_COUNT = 1_000_000;
/** How far past the database clock a hook's gap time may lie (its machine's clock differs). */
export const GAP_CLOCK_SKEW_MS = 5 * 60_000;
/** The most reviewers one App names; at most the default page of any list, so the list is never cut. */
export const MAX_REVIEWERS = 20;

export interface PiiAccessListEntry { kind: 'PATH' | 'TOOL'; pattern: string }

/** The GraphQL `PiiAccessEntryInput`. */
export interface PiiAccessEntryInput {
  kind: 'ACCESS' | 'GAP';
  toolName?: string | null;
  harness?: string | null;
  sessionId?: string | null;
  path?: string | null;
  listRevision?: number | null;
  missedCount?: number | null;
  gapFirstAt?: string | null;
  gapLastAt?: string | null;
}

/** The entry's own columns, checked. The actor, the App and the time are never among them. */
export type PiiAccessEntry =
  | { kind: 'ACCESS'; toolName: string; harness: string; path: string | null; listRevision: number }
  | { kind: 'GAP'; harness: string | null; missedCount: number; gapFirstAt: Date; gapLastAt: Date };

const refuse = (code: string, message: string) => new GraphQLError(message, { extensions: { code } });
export const badInput = (message: string) => refuse('BAD_USER_INPUT', message);
const length = (value: string) => [...value].length;

/** The list as given, or a typed refusal. Returns only `kind` and `pattern` of each entry. */
export function checkedList(entries: readonly PiiAccessListEntry[]): PiiAccessListEntry[] {
  if (entries.length === 0) throw refuse('PII_ACCESS_LIST_EMPTY', 'The list must hold at least one entry.');
  if (entries.length > MAX_LIST_ENTRIES) throw refuse('PII_ACCESS_LIST_TOO_LARGE', `The list may hold at most ${MAX_LIST_ENTRIES} entries.`);
  let total = 0;
  const checked = entries.map(({ kind, pattern }, i) => {
    const max = kind === 'PATH' ? MAX_PATH : MAX_TOOL_NAME;
    const problem = length(pattern) > max ? `it is longer than ${max} characters`
      : kind === 'PATH' ? pathPatternProblem(pattern)
      : !pattern.trim() || pattern.includes('\u0000') ? 'a tool entry is the exact tool name' : null;
    if (problem) throw refuse('PII_ACCESS_PATTERN_INVALID', `Entry ${i + 1} cannot be used: ${problem}.`);
    total += length(pattern);
    return { kind, pattern };
  });
  if (total > MAX_LIST_CHARS) throw refuse('PII_ACCESS_LIST_TOO_LARGE', `The list's patterns may hold at most ${MAX_LIST_CHARS} characters together.`);
  return checked;
}

/** A field with text in it, within its bound. */
function text(name: string, value: string | null | undefined, max: number): string {
  if (value == null || !value.trim()) throw badInput(`${name} is required.`);
  if (value.includes('\u0000')) throw badInput(`${name} may not hold a NUL character.`);
  if (length(value) > max) throw badInput(`${name} may hold at most ${max} characters.`);
  return value;
}

/** The entry's columns for its kind, or a refusal. A field of the other kind is refused, never dropped. */
export function checkedEntry(entry: PiiAccessEntryInput): PiiAccessEntry {
  if (entry.sessionId != null) text('sessionId', entry.sessionId, MAX_SESSION_ID);
  const refuseFields = (names: readonly (keyof PiiAccessEntryInput)[]) => {
    const given = names.filter((n) => entry[n] != null);
    if (given.length) throw badInput(`An entry of kind ${entry.kind} takes no ${given.join(', ')}.`);
  };
  if (entry.kind === 'ACCESS') {
    refuseFields(['missedCount', 'gapFirstAt', 'gapLastAt']);
    if (entry.listRevision == null || entry.listRevision < 1) throw badInput('listRevision is required: the revision of the list the access matched under.');
    return {
      kind: 'ACCESS',
      toolName: text('toolName', entry.toolName, MAX_TOOL_NAME),
      harness: text('harness', entry.harness, MAX_HARNESS),
      path: entry.path == null ? null : text('path', entry.path, MAX_PATH),
      listRevision: entry.listRevision,
    };
  }
  refuseFields(['toolName', 'path', 'listRevision']);
  if (entry.missedCount == null || entry.missedCount < 1 || entry.missedCount > MAX_MISSED_COUNT) throw badInput(`missedCount must be from 1 to ${MAX_MISSED_COUNT}.`);
  if (entry.gapFirstAt == null || entry.gapLastAt == null) throw badInput('gapFirstAt and gapLastAt are required.');
  const gapFirstAt = new Date(entry.gapFirstAt), gapLastAt = new Date(entry.gapLastAt);
  if (!(gapFirstAt <= gapLastAt)) throw badInput('gapFirstAt must not be after gapLastAt.');
  return { kind: 'GAP', harness: entry.harness == null ? null : text('harness', entry.harness, MAX_HARNESS), missedCount: entry.missedCount, gapFirstAt, gapLastAt };
}
