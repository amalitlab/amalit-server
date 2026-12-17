/**
 * hadron-server#7097 — one log line per GraphQL request and per MCP tool call, written when the response closes, with
 * a warning above `HADRON_SLOW_REQUEST_MS`.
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
import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { log } from '../log/index.js';
import { currentRequestId } from '../requestContext.js';
import { newWorkScope, runInWorkScope, type WorkScope, type WorkSurface } from './workScope.js';

/** The default of `HADRON_SLOW_REQUEST_MS`. */
export const DEFAULT_SLOW_REQUEST_MS = 2000;

let slowThreshold: number | null = null;

/**
 * `HADRON_SLOW_REQUEST_MS`: a plain integer from 1 to 3,600,000 milliseconds; unset or empty is 2000. Anything else
 * throws, without echoing the value, and the server reads it at boot, so a malformed value refuses boot.
 */
export function readSlowRequestMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HADRON_SLOW_REQUEST_MS?.trim();
  if (!raw) return DEFAULT_SLOW_REQUEST_MS;
  const value = /^[0-9]{1,7}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 1 && value <= 3_600_000)) {
    throw new Error('HADRON_SLOW_REQUEST_MS must be a whole number of milliseconds from 1 to 3600000 (the value set is not shown).');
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

/** The response, as far as the line needs it. */
export interface ClosedResponse {
  statusCode: number;
  /** False when the client left before the response was complete. */
  writableFinished: boolean;
}

/**
 * The lines one closed request writes: one per tool call when the request carried any (a request with exactly one
 * call is that call, so its line carries the whole request's duration and database work), otherwise one for the
 * request.
 */
export function requestLineFields(scope: WorkScope, response: ClosedResponse, requestId: string | null, now = performance.now()): Array<Record<string, unknown>> {
  const requestMs = now - scope.startedAt;
  const fallbackOutcome = !response.writableFinished ? 'CLIENT_CLOSED' : response.statusCode >= 400 ? `HTTP_${response.statusCode}` : 'ok';
  const line = (work: WorkScope, counts: WorkScope, durationMs: number): Record<string, unknown> => ({
    event: 'request',
    surface: scope.surface,
    name: work.name ?? scope.name ?? 'unresolved',
    op_type: work.operationType ?? scope.operationType ?? null,
    caller: work.callerKind ?? scope.callerKind ?? 'unresolved',
    session: work.session ?? scope.session ?? 'none',
    outcome: work.outcome ?? (work === scope ? fallbackOutcome : (work.durationMs === null ? 'CLIENT_CLOSED' : 'ok')),
    status: response.statusCode,
    duration_ms: round(durationMs),
    db_ops: counts.dbOps,
    db_ms: round(counts.dbMs),
    db_rows: counts.dbRows,
    requestId,
  });
  if (scope.children.length === 1) {
    const only = scope.children[0];
    return [line(only, scope, requestMs)];
  }
  if (scope.children.length > 1) {
    return scope.children.map((child) => line(child, child, child.durationMs ?? now - child.startedAt));
  }
  return [line(scope, scope, requestMs)];
}

/** Write the lines of a closed request. Never throws. */
export function writeRequestLines(scope: WorkScope, response: ClosedResponse, requestId: string | null): void {
  try {
    const threshold = slowRequestMs();
    for (const fields of requestLineFields(scope, response, requestId)) {
      if ((fields.duration_ms as number) > threshold) log.warn({ ...fields, slow: true });
      else log.info(fields);
    }
  } catch {
    // The line is an observation of a request that has already been answered; a failing logger loses the line only.
  }
}

/**
 * Express middleware: open the request's work scope, and write its lines when the response closes. Mount it right
 * after `bindRequestId`, so the request id is known and everything after it (the context builder's own reads too)
 * counts. `name` names a request that no inner code named (an MCP request that called no tool).
 */
export function openRequestWork(surface: WorkSurface, name?: (req: Request) => string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const scope = newWorkScope(surface);
    const requestId = typeof res.locals?.requestId === 'string' ? res.locals.requestId : currentRequestId() ?? null;
    res.once('close', () => {
      try {
        if (scope.name === null && name) scope.name = name(req);
      } catch {
        // A namer that fails leaves the line named `unresolved`.
      }
      writeRequestLines(scope, res, requestId);
    });
    runInWorkScope(scope, next);
  };
}
