/**
 * hadron-server#7098 — one `job.pass` log line per pass of a background job, with its steps, so the log alone names the
 * slowest step of a pass and its database work; and the `AMALIT_LOG_DETAIL` switch, which adds one `db.op` line per
 * database operation.
 *
 * A pass runs in a root work scope of surface `job` ({@link runJobPass}); each step of it in a child scope
 * ({@link jobStep}). The database client counts its operations into both (workScope.ts, `recordDbOperation`). Every
 * value in a line is one the server chose: the job's and the step's names (constants in the job's code), a stable
 * error code, times and counts. No SQL text, no query parameters, no node or message content, in any mode (decided by
 * the project lead on #7091, question 6).
 *
 * Writing a line never changes what the job does: the line is written after the pass, a logger that throws is caught
 * and dropped, and a step's result and error pass through unchanged.
 */
import { readRenamedEnv } from '../renamedEnv.js';
import { performance } from 'node:perf_hooks';
import { log } from '../log/index.js';
import { stableCode } from './requestLine.js';
import { emitJobSpans } from './spans.js';
import { currentWorkScope, nameWork, newWorkScope, runInChildWorkScope, runInWorkScope, setWorkOutcome, type WorkScope } from './workScope.js';

const round = (ms: number) => Math.round(ms * 10) / 10;

/** The outcome a line records for an error: its `code` when that is a stable code (a Prisma `P2002`), else `error`. */
function errorOutcome(err: unknown): string {
  return stableCode((err as { code?: unknown } | null)?.code) ?? 'error';
}

/**
 * The fields of one pass's line. Exported for tests.
 *
 * #7294: `outcome` is the pass's own: a job that catches a step's error still ends `ok`. `failed_steps` counts the steps
 * whose outcome is not `ok`, so a degraded pass shows on the line without reading each step.
 */
export function jobPassLineFields(scope: WorkScope, now = performance.now()): Record<string, unknown> {
  return {
    event: 'job.pass',
    job: scope.name,
    outcome: scope.outcome ?? 'ok',
    failed_steps: scope.children.filter((step) => (step.outcome ?? 'ok') !== 'ok').length,
    duration_ms: round(now - scope.startedAt),
    db_ops: scope.dbOps,
    db_ms: round(scope.dbMs),
    db_rows: scope.dbRows,
    steps: scope.children.map((step) => ({
      step: step.name,
      outcome: step.outcome ?? 'ok',
      duration_ms: round(step.durationMs ?? now - step.startedAt),
      db_ops: step.dbOps,
      db_ms: round(step.dbMs),
      db_rows: step.dbRows,
    })),
  };
}

/**
 * Run one pass of the job `job` (a constant of the job's code) and write its `job.pass` line when it ends, whether it
 * returned or threw, and hand it to telemetry (#7099). The pass's result or error is returned or thrown unchanged.
 */
export async function runJobPass<T>(job: string, fn: () => T | PromiseLike<T>): Promise<T> {
  const scope = newWorkScope('job');
  scope.name = job;
  try {
    return await runInWorkScope(scope, async () => await fn());
  } catch (err) {
    scope.outcome = errorOutcome(err);
    throw err;
  } finally {
    const endedAt = performance.now();
    let fields: Record<string, unknown> | null = null;
    try {
      fields = jobPassLineFields(scope, endedAt);
      log.info(fields);
    } catch {
      // The line observes a pass that has already run; a failing logger loses the line only.
    }
    // #7099: the pass's spans, when telemetry is on (a single null check when it is off; a failing sink is dropped).
    if (fields !== null) emitJobSpans(scope, fields, endedAt);
  }
}

/** The pass the current code runs in directly (not inside one of its steps), or undefined. */
function currentPass(): WorkScope | undefined {
  const scope = currentWorkScope();
  return scope && scope.surface === 'job' && scope.parent === null ? scope : undefined;
}

/**
 * Run one step of the current pass, `step` a constant of the job's code: timed, its database work counted, its
 * outcome recorded, and its result or error passed through unchanged. Outside a pass (a test driving the tick, a
 * request, a step inside a step) it is a pass-through: `fn` runs as it would without it.
 */
export async function jobStep<T>(step: string, fn: () => T | PromiseLike<T>): Promise<T> {
  if (!currentPass()) return await fn();
  return runInChildWorkScope(async () => {
    nameWork(step);
    try {
      const result = await fn();
      setWorkOutcome('ok');
      return result;
    } catch (err) {
      setWorkOutcome(errorOutcome(err));
      throw err;
    }
  });
}

/** What `AMALIT_LOG_DETAIL` asks for: nothing more (`off`), or one line per database operation (`statements`). */
export type LogDetail = 'off' | 'statements';

/**
 * `AMALIT_LOG_DETAIL`: unset or empty is `off`; `statements` (case ignored) adds the `db.op` lines. Anything else throws,
 * without echoing the value; the server reads it at boot, so a malformed value refuses boot.
 */
export function readLogDetail(env: NodeJS.ProcessEnv = process.env): LogDetail {
  const raw = readRenamedEnv('LOG_DETAIL', env)?.trim().toLowerCase();
  if (!raw || raw === 'off') return 'off';
  if (raw === 'statements') return 'statements';
  throw new Error('AMALIT_LOG_DETAIL must be unset, "off" or "statements" (the value set is not shown).');
}

let detail: LogDetail | null = null;
/**
 * #7184 (Local F2): set when {@link statementLinesOn} found the value malformed, so a process that never booted (a
 * script) parses and refuses it once, not on every database operation. Only that reader keeps it: {@link logDetail}, the
 * boot read, still throws on a malformed value.
 */
let detailUnreadable = false;

/** The detail this process logs at, read once; the server's boot reads it first, so a malformed value refuses boot. */
export function logDetail(): LogDetail {
  return (detail ??= readLogDetail());
}

/**
 * Whether the database client writes a `db.op` line per operation. Never throws: a process that did not boot the server
 * (a script) and carries a malformed value logs no detail rather than failing its statements, and says so in one
 * `log.detail_invalid` warning, without the value (#7304).
 */
export function statementLinesOn(): boolean {
  if (detail !== null) return detail === 'statements';
  if (detailUnreadable) return false;
  try {
    return logDetail() === 'statements';
  } catch {
    detailUnreadable = true;
    try {
      log.warn({ event: 'log.detail_invalid' }, 'AMALIT_LOG_DETAIL must be unset, "off" or "statements"; writing no db.op lines');
    } catch {
      // A failing logger loses the warning only.
    }
    return false;
  }
}

/** Tests: set the detail this process logs at (null re-reads the environment). Returns the undo. */
export function setLogDetailForTest(value: LogDetail | null): () => void {
  const previous = detail;
  const previousUnreadable = detailUnreadable;
  detail = value;
  detailUnreadable = false;
  return () => {
    detail = previous;
    detailUnreadable = previousUnreadable;
  };
}

/**
 * Write one `db.op` line: the Prisma model (none for a raw query), the operation, its milliseconds and rows, and where
 * it ran: the request (its `requestId`, added by the logger inside a request) or the job and step. Never the
 * operation's arguments or SQL text. Never throws.
 */
export function writeDbOpLine(model: string | undefined, operation: string, ms: number, rows: number, failed: boolean): void {
  try {
    const scope = currentWorkScope();
    let job: string | null = null;
    let step: string | null = null;
    if (scope?.surface === 'job') {
      let root = scope;
      while (root.parent) root = root.parent;
      job = root.name;
      step = scope === root ? null : scope.name;
    }
    log.info({
      event: 'db.op', model: model ?? null, operation, ms: round(ms), rows, outcome: failed ? 'error' : 'ok',
      ...(job !== null ? { job, step } : {}),
    });
  } catch {
    // A failing logger loses the line only.
  }
}
