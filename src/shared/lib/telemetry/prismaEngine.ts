/**
 * hadron-server#7100 (Scope 5) — opt-in tracing of the Prisma query engine, for a short diagnosis only.
 *
 * `AMALIT_TRACE_PRISMA_ENGINE` (former name `HADRON_TRACE_PRISMA_ENGINE`): unset, empty or `off` is off (the default);
 * `on` turns it on. Anything else refuses boot without echoing the value. It takes effect only with OpenTelemetry on
 * (otelSettings.ts); src/composition/instrument.ts reads it at boot and logs one line when it is on.
 *
 * What it costs: with it on, the database client asks the engine for its spans after every statement, an extra call each
 * statement waits for, whatever the sampling ratio. Measure before leaving it on (the PR of #7100 states the cost).
 *
 * How it works. Prisma 6 reads one tracing helper from `globalThis.V6_PRISMA_INSTRUMENTATION` (the unversioned
 * `PRISMA_INSTRUMENTATION` is Sentry's, and loses to this one). This module installs its own helper there, and no
 * OpenTelemetry instrumentation package:
 * - it asks the engine to record (a sampled `traceparent`), and makes no client-side spans (`runInChildSpan` only calls
 *   its callback);
 * - the engine's spans come back to {@link EngineTracingHelper.dispatchEngineSpans}, in the work scope of the statement
 *   that ran. Each becomes a database span record of that scope (spans.ts, `noteEngineSpan`), under #7099 slice 3b's
 *   rules: the minimum duration and the per-trace cap.
 *
 * **No SQL text, no exception.** The engine's spans carry the statement text (`db.query.text`) and other attributes
 * (`db.system`, `db.collection.name`, `db.operation.name`). None of them is read: a record keeps only the span's times and
 * a fixed label chosen from {@link ENGINE_SPAN_LABELS} by the span's name (`engine.db_query`), or `engine.other` for a
 * name not on the list. The span made from it (otel.ts) is named `db engine.db_query` and carries the label as its one
 * attribute, as every database span does. No span is ever made with the engine's attributes, so there is nothing to strip
 * before export.
 */
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readRenamedEnv } from '../renamedEnv.js';
import { noteEngineSpan } from './spans.js';

/**
 * `AMALIT_TRACE_PRISMA_ENGINE`: off unless `on` (case ignored). Throws, without the value, on anything but unset, empty,
 * `off` or `on`; the server reads it at boot, so a malformed value refuses boot.
 */
export function readPrismaEngineTracing(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = readRenamedEnv('TRACE_PRISMA_ENGINE', env)?.trim().toLowerCase();
  if (!raw || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new Error('AMALIT_TRACE_PRISMA_ENGINE must be unset, "off" or "on" (the value set is not shown).');
}

/** The engine span names this server labels, each to `engine.<name>`. A closed list: a label is never built from data. */
export const ENGINE_SPAN_LABELS: ReadonlySet<string> = new Set([
  'query', 'db_query', 'serialize', 'response_json_serialization', 'connection', 'connect', 'disconnect', 'build_graph',
  'interpret', 'into_doc', 'read', 'write', 'filter_read_query', 'js', 'itx_execute_single', 'itx_execute_batch',
  'itx_rollback', 'start_transaction', 'commit_transaction', 'rollback_transaction',
]);

const ENGINE_SPAN_PREFIX = 'prisma:engine:';

/** The fixed label of an engine span's name: `engine.<name>` for a name on the list, `engine.other` for any other. */
export function engineSpanLabel(name: unknown): string {
  if (typeof name === 'string' && name.startsWith(ENGINE_SPAN_PREFIX)) {
    const short = name.slice(ENGINE_SPAN_PREFIX.length);
    if (ENGINE_SPAN_LABELS.has(short)) return `engine.${short}`;
  }
  return 'engine.other';
}

/** An OpenTelemetry high-resolution time, `[seconds, nanoseconds]` since the epoch, as `performance.now()` milliseconds. */
function perfMsOf(time: unknown): number | null {
  if (!Array.isArray(time) || time.length !== 2) return null;
  const [seconds, nanos] = time as unknown[];
  if (typeof seconds !== 'number' || typeof nanos !== 'number' || !Number.isFinite(seconds) || !Number.isFinite(nanos)) return null;
  return seconds * 1000 + nanos / 1e6 - performance.timeOrigin;
}

/**
 * The helper Prisma calls. Only the members Prisma 6's client reads; `dispatchEngineSpans` reads each span's `name`,
 * `startTime` and `endTime` and nothing else.
 */
export class EngineTracingHelper {
  isEnabled(): boolean {
    return true;
  }

  /** A fresh, sampled W3C `traceparent`, so the engine records; it links to no span of this server. */
  getTraceParent(): string {
    return `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
  }

  dispatchEngineSpans(spans: unknown): void {
    if (!Array.isArray(spans)) return;
    for (const span of spans as Array<Record<string, unknown> | null>) {
      try {
        const startedAt = perfMsOf(span?.startTime);
        const endedAt = perfMsOf(span?.endTime);
        if (startedAt === null || endedAt === null || endedAt < startedAt) continue;
        noteEngineSpan(engineSpanLabel(span?.name), startedAt, endedAt - startedAt);
      } catch {
        // A malformed span is skipped; the statement's result is already on its way.
      }
    }
  }

  getActiveContext(): undefined {
    return undefined;
  }

  /** No client-side spans: the callback runs as it would with tracing off. */
  runInChildSpan<R>(_nameOrOptions: unknown, callback: (...args: unknown[]) => R): R {
    return callback();
  }
}

/** The global Prisma 6 reads its tracing helper from (its major version, `V6_`). */
export const PRISMA_TRACING_GLOBAL = 'V6_PRISMA_INSTRUMENTATION';

type PrismaTracingGlobal = Record<string, { helper: unknown } | undefined>;

/**
 * Install the helper, before the database client starts its engine (the engine reads `isEnabled()` when it is made).
 * Returns the undo, for tests.
 */
export function installPrismaEngineTracing(): () => void {
  const slot = globalThis as unknown as PrismaTracingGlobal;
  const previous = slot[PRISMA_TRACING_GLOBAL];
  slot[PRISMA_TRACING_GLOBAL] = { helper: new EngineTracingHelper() };
  return () => {
    if (previous === undefined) delete slot[PRISMA_TRACING_GLOBAL];
    else slot[PRISMA_TRACING_GLOBAL] = previous;
  };
}
