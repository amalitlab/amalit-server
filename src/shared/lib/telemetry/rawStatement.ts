/**
 * hadron-server#7100 (Scope 3) — count a statement run on a raw `pg` client the way the database client counts a Prisma
 * operation (src/shared/integrations/db/client.ts): in the current work scope's `db_ops`, `db_ms` and `db_rows` and every
 * scope above it, as a candidate database span under #7099 slice 3b's rules (minimum duration, per-trace cap), and as a
 * `db.op` line when `AMALIT_LOG_DETAIL=statements`.
 *
 * Used by the three advisory-lock helpers that open their own `pg` client (sweepLock.ts, and mirrorCheckoutLock.ts and
 * syncRunLock.ts in src/tools/gh). A statement is known by a fixed label, `<helper>.<step>` (`sweepLock.lock`), a
 * constant of the helper's code: its span is `db sweepLock.lock` and carries that label as its operation. Never its SQL,
 * its parameters (a lock key, a memory id) or its result.
 *
 * Counting never changes the statement: its result or error passes through unchanged, and nothing here throws.
 */
import { performance } from 'node:perf_hooks';
import { statementLinesOn, writeDbOpLine } from './jobLine.js';
import { noteDbOperation } from './spans.js';
import { currentWorkScope, recordDbOperation } from './workScope.js';

/** The helpers whose statements are counted, and the steps each may name. A closed list: a label is never built from data. */
export const RAW_STATEMENT_LABELS = {
  sweepLock: ['lock', 'unlock'],
  mirrorCheckoutLock: ['lock', 'begin', 'fence', 'commit', 'rollback', 'unlock'],
  syncRunLock: ['lock', 'unlock'],
} as const;

export type RawStatementHelper = keyof typeof RAW_STATEMENT_LABELS;
export type RawStatementStep<H extends RawStatementHelper> = (typeof RAW_STATEMENT_LABELS)[H][number];

/** The rows a `pg` result returned, or 0 for anything else. */
function rowsOf(result: unknown): number {
  const rows = (result as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? rows.length : 0;
}

/**
 * Run one statement of a raw-`pg` helper, `run`, and count it as `<helper>.<step>`. Outside a work scope, and with no
 * `db.op` lines asked for, it only runs the statement.
 */
export async function countRawStatement<H extends RawStatementHelper, T>(
  helper: H,
  step: RawStatementStep<H>,
  run: () => Promise<T>,
): Promise<T> {
  const counted = currentWorkScope() !== undefined;
  const detailed = statementLinesOn();
  if (!counted && !detailed) return run();
  const label = `${helper}.${step}`;
  const started = performance.now();
  let rows = 0;
  let failed = false;
  try {
    const result = await run();
    rows = rowsOf(result);
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const ms = performance.now() - started;
    if (counted) {
      recordDbOperation(ms, rows);
      // No model: the span is named `db <label>` and carries the label as its operation (otel.ts, addDbSpans).
      noteDbOperation(undefined, label, started, ms, failed);
    }
    if (detailed) writeDbOpLine(undefined, label, ms, rows, failed);
  }
}
