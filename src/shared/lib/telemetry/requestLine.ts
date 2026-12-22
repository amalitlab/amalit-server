/**
 * hadron-server#7097 — one log line per GraphQL request and per MCP tool call, written when the response closes, with
 * a warning above `AMALIT_SLOW_REQUEST_MS`.
 *
 * The fields are a closed list (the issue's "Fields, exhaustive"): surface, name, operation type, caller kind, session,
 * outcome, HTTP status, duration, `db_ops`, `db_ms`, `db_rows` and the server-minted request id, plus the fields every
 * line of the logger carries (src/shared/lib/log). Never in a line: query variables or tool arguments, node or message
 * content, an e-mail address, a token, any user, organization or key identifier (hashed or not), SQL text, an inbound
 * trace id, or the client's own operation name. {@link requestLineFields} builds every line from a {@link WorkScope},
 * which holds none of those.
 *
 * Writing the line never changes the response: it runs after the response has closed, and a logger that throws is
 * caught here and dropped.
 */
import { readRenamedEnv } from '../renamedEnv.js';
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { log } from '../log/index.js';
import { currentRequestId } from '../requestContext.js';
import { emitRequestSpans, type RequestLineRecord } from './spans.js';
import { newWorkScope, runInWorkScope, type WorkScope, type WorkSurface } from './workScope.js';

/** The default of `AMALIT_SLOW_REQUEST_MS`. */
export const DEFAULT_SLOW_REQUEST_MS = 2000;

let slowThreshold: number | null = null;

/**
 * `AMALIT_SLOW_REQUEST_MS`: a plain integer from 1 to 3,600,000 milliseconds; unset or empty is 2000. Anything else
 * throws, without echoing the value, and the server reads it at boot, so a malformed value refuses boot.
 */
export function readSlowRequestMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = readRenamedEnv('SLOW_REQUEST_MS', env)?.trim();
  if (!raw) return DEFAULT_SLOW_REQUEST_MS;
  const value = /^[0-9]{1,7}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 1 && value <= 3_600_000)) {
    throw new Error('AMALIT_SLOW_REQUEST_MS must be a whole number of milliseconds from 1 to 3600000 (the value set is not shown).');
  }
  return value;
}

/** The threshold this process uses, read once. */
export function slowRequestMs(): number {
  return (slowThreshold ??= readSlowRequestMs());
}

const round = (ms: number) => Math.round(ms * 10) / 10;

/** A stable code, or nothing: anything else a caller could have chosen never reaches a line. */
export function stableCode(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : null;
}

/** The database work a line counts. */
type DbCounts = Pick<WorkScope, 'dbOps' | 'dbMs' | 'dbRows'>;

/** The response, as far as the line needs it. */
export interface ClosedResponse {
  statusCode: number;
  /** False when the client left before the response was complete. */
  writableFinished: boolean;
}

/**
 * The lines one closed request writes: one per tool call when the request carried any (a request with exactly one
 * call is that call, so its line carries the whole request's duration and database work), otherwise one for the
 * request. In a request with several calls, the first call's line also carries the request's own work, done outside
 * any call (the key and session lookups before the calls): its window starts with the request and its counts include
 * those operations, so every operation of the request is counted on exactly one line (#8003).
 *
 * The window is exact only for work done before the calls. The request's own work done after the last call is counted on
 * the first line too, and a span made of it lies after that line's window, which ends when the first call ends (#8015).
 * Counts and the span cap are right; only the nesting of such a span in its parent's window is not.
 */
export function requestLineFields(scope: WorkScope, response: ClosedResponse, requestId: string | null, now = performance.now()): Array<Record<string, unknown>> {
  return requestLineRecords(scope, response, requestId, now).map((record) => record.fields);
}

/**
 * #7099: the same lines as {@link requestLineFields}, each with the window of the work it describes (in
 * `performance.now()` milliseconds), so a span made from a line covers exactly what the line does.
 */
export function requestLineRecords(scope: WorkScope, response: ClosedResponse, requestId: string | null, now = performance.now()): RequestLineRecord[] {
  const requestMs = now - scope.startedAt;
  const fallbackOutcome = !response.writableFinished ? 'CLIENT_CLOSED' : response.statusCode >= 400 ? `HTTP_${response.statusCode}` : 'ok';
  // A call that finished `ok` inside a response that failed as a whole (a 5xx after the call, a client that left) says
  // how the response ended; a child that never finished did not get to answer. The rule is for children only: a
  // child's `ok` says the call finished, which a later failure of the response contradicts. The request's own outcome
  // was set by whoever judged the whole request (the GraphQL plugin reads the response body), so it is never overridden.
  const outcomeOf = (work: WorkScope): string => {
    if (work === scope) return work.outcome ?? fallbackOutcome;
    if (work.durationMs === null) return work.outcome ?? 'CLIENT_CLOSED';
    if ((work.outcome ?? 'ok') === 'ok' && fallbackOutcome !== 'ok') return fallbackOutcome;
    return work.outcome ?? 'ok';
  };
  const line = (work: WorkScope, counts: DbCounts, startedAt: number, durationMs: number, dbScopes: readonly WorkScope[]): RequestLineRecord => ({
    fields: {
      event: 'request',
      surface: scope.surface,
      name: work.name ?? scope.name ?? 'unresolved',
      op_type: work.operationType ?? scope.operationType ?? null,
      caller: work.callerKind ?? scope.callerKind ?? 'unresolved',
      session: work.session ?? scope.session ?? 'none',
      outcome: outcomeOf(work),
      status: response.statusCode,
      duration_ms: round(durationMs),
      db_ops: counts.dbOps,
      db_ms: round(counts.dbMs),
      db_rows: counts.dbRows,
      requestId,
    },
    startedAt,
    endedAt: startedAt + durationMs,
    dbScopes,
  });
  if (scope.children.length === 1) {
    const only = scope.children[0];
    return [line(only, scope, scope.startedAt, requestMs, [scope, only])];
  }
  if (scope.children.length > 1) {
    // #8003: the request's own operations hold slots of the root's span cap (spans.ts), so they go with a line that makes
    // spans of them: the first call's, which is the one that follows the work before the calls.
    // `own` is the request's totals minus its calls' totals. That is the request's own work only because recordDbOperation
    // (workScope.ts) counts each operation in its scope and in every scope above it, the root included (#8015).
    const own = { dbOps: scope.dbOps, dbMs: scope.dbMs, dbRows: scope.dbRows };
    for (const child of scope.children) {
      own.dbOps -= child.dbOps;
      own.dbMs -= child.dbMs;
      own.dbRows -= child.dbRows;
    }
    return scope.children.map((child, i) => {
      const endedAt = child.startedAt + (child.durationMs ?? now - child.startedAt);
      if (i > 0) return line(child, child, child.startedAt, endedAt - child.startedAt, [child]);
      const counts = { dbOps: child.dbOps + own.dbOps, dbMs: child.dbMs + own.dbMs, dbRows: child.dbRows + own.dbRows };
      return line(child, counts, scope.startedAt, endedAt - scope.startedAt, [scope, child]);
    });
  }
  return [line(scope, scope, scope.startedAt, requestMs, [scope])];
}

/** Write the lines of a closed request, then hand them to telemetry (#7099) when it is on. Never throws. */
export function writeRequestLines(scope: WorkScope, response: ClosedResponse, requestId: string | null): void {
  let records: RequestLineRecord[];
  try {
    records = requestLineRecords(scope, response, requestId);
  } catch {
    return;
  }
  try {
    const threshold = slowRequestMs();
    for (const { fields } of records) {
      if ((fields.duration_ms as number) > threshold) log.warn({ ...fields, slow: true });
      else log.info(fields);
    }
  } catch {
    // The line is an observation of a request that has already been answered; a failing logger loses the line only.
  }
  emitRequestSpans(records);
}

const RESPONSE_SCOPE = Symbol('hadron.requestWorkScope');
type ScopedResponse = Response & { [RESPONSE_SCOPE]?: WorkScope };

/**
 * Express middleware: open the request's work scope, and write its lines when the response closes. Mounted early, right
 * after `assignRequestId` and before any body parser, so a request refused there (malformed JSON, a body over the limit,
 * a query over the source cap) still writes its line. `finish` runs just before the lines are written, with the request
 * and its scope (it names a request that no inner code named, and adds what only the surface knows).
 *
 * Body parsers resume on stream events, which can drop AsyncLocalStorage, so the handler re-enters the scope with
 * {@link enterRequestWork} (the bindRequestId pattern).
 */
export function openRequestWork(surface: WorkSurface, finish?: (req: Request, scope: WorkScope) => void) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const scope = newWorkScope(surface);
    (res as ScopedResponse)[RESPONSE_SCOPE] = scope;
    const requestId = typeof res.locals?.requestId === 'string' ? res.locals.requestId : currentRequestId() ?? null;
    res.once('close', () => {
      try {
        finish?.(req, scope);
      } catch {
        // A finisher that fails leaves the line as it stands (named `unresolved` when nothing named it).
      }
      writeRequestLines(scope, res, requestId);
    });
    runInWorkScope(scope, next);
  };
}

/** Express middleware: re-enter the scope {@link openRequestWork} opened for this response (a no-op when none was). */
export function enterRequestWork(_req: Request, res: Response, next: NextFunction): void {
  const scope = (res as ScopedResponse)[RESPONSE_SCOPE];
  if (scope) runInWorkScope(scope, next);
  else next();
}
