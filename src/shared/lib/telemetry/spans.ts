/**
 * hadron-server#7099 (slice 3a) — the seam between the lines of #7097/#7098 and the OpenTelemetry spans made from them.
 *
 * This file imports no OpenTelemetry package: it holds one nullable sink, which otel.ts installs only when telemetry is
 * on (src/composition/instrument.ts). With no sink, writing a line costs one null check here and nothing else.
 *
 * The sink is handed what the line was built from (the work scope, the line's own fields, the time it closed), never
 * anything else a request carried, so a span holds no value a line does not. A sink that throws is caught here and
 * dropped: the response, the job's result and every access decision are the same with telemetry on, off or failing.
 */
import { currentWorkScope, type DbSpanRecord, type WorkScope } from './workScope.js';

/** One request line as it was written, and the window of the work it describes (`performance.now()` milliseconds). */
export interface RequestLineRecord {
  readonly fields: Record<string, unknown>;
  readonly startedAt: number;
  readonly endedAt: number;
  /** The scopes whose database work the line counts: their operations are the span's children (slice 3b). */
  readonly dbScopes: readonly WorkScope[];
}

/** Which database operations become spans (slice 3b). */
export interface DbSpanLimits {
  /** Operations shorter than this many milliseconds get no span. */
  readonly minMs: number;
  /** The most database spans in one trace; 0 makes none. */
  readonly max: number;
}

/** What telemetry does with a finished unit of work. Implemented by otel.ts. */
export interface SpanSink {
  readonly dbSpans: DbSpanLimits;
  /** A closed request and the lines it wrote: one root span per line. */
  requestLines(records: readonly RequestLineRecord[]): void;
  /**
   * A finished job pass, its `job.pass` line's fields and the time it ended: a pass span with a child per step. `quiet`
   * (#7100): a pass without work, counted in the metrics and given no span.
   */
  jobPass(scope: WorkScope, fields: Record<string, unknown>, endedAt: number, quiet?: boolean): void;
  /** Flush what is buffered and stop; called once on shutdown. */
  shutdown(): Promise<void>;
}

let sink: SpanSink | null = null;

/** Install (or with null remove) the sink. Returns the sink it replaced. */
export function setSpanSink(next: SpanSink | null): SpanSink | null {
  const previous = sink;
  sink = next;
  return previous;
}

/** Whether a sink is installed (telemetry is on in this process). */
export function spanSinkActive(): boolean {
  return sink !== null;
}

/** The shortest held record in a scope and its descendants: the one a longer operation replaces (#7490). */
function shortestHeld(scope: WorkScope, best: { owner: DbSpanRecord[]; index: number; ms: number } | null = null): { owner: DbSpanRecord[]; index: number; ms: number } | null {
  const held = scope.dbSpans;
  if (held) {
    for (let i = 0; i < held.length; i++) if (best === null || held[i].ms < best.ms) best = { owner: held, index: i, ms: held[i].ms };
  }
  for (const child of scope.children) best = shortestHeld(child, best);
  return best;
}

/**
 * Keep one finished database operation of the current scope for a span. Whether its trace is sampled is known only when
 * the root span is made, so every request keeps its candidates; the minimum duration and the cap bound what is held.
 * The cap is a total per root scope (#7490): a trace never makes more than `max` spans, so an MCP batch of N calls holds
 * no more than `max` records between them, which also bounds each scope. A full root keeps its longest: a longer
 * operation takes the place of the shortest held anywhere in the request; an equal one does not. Never throws: it runs
 * while the operation's own result or error is on its way to the caller.
 */
export function noteDbOperation(model: string | undefined, operation: string, startedAt: number, ms: number, failed: boolean): void {
  if (sink === null) return;
  try {
    keepDbSpan({ model: model ?? null, operation, startedAt, ms, failed });
  } catch {
    // The operation has run; a failing sink loses its span only.
  }
}

/**
 * #7100: keep one span the database engine reported (prismaEngine.ts) under the same rules as an operation: the minimum
 * duration and the per-trace cap. `label` is a fixed label (`engine.db_query`), never the engine's own attributes.
 * Never throws.
 */
export function noteEngineSpan(label: string, startedAt: number, ms: number): void {
  if (sink === null) return;
  try {
    keepDbSpan({ model: null, operation: label, startedAt, ms, failed: false, engine: true });
  } catch {
    // A failing sink loses the span only.
  }
}

/**
 * Keep `record` in the current scope if it is long enough, under the cap per root scope (#7490): a full root keeps its
 * longest, a longer record taking the place of the shortest held anywhere in the request; an equal one does not.
 */
function keepDbSpan(record: DbSpanRecord): void {
  const { minMs, max } = sink!.dbSpans;
  if (record.ms < minMs || max === 0) return;
  const scope = currentWorkScope();
  if (!scope) return;
  let root = scope;
  while (root.parent) root = root.parent;
  if (root.dbSpansHeld < max) {
    (scope.dbSpans ??= []).push(record);
    root.dbSpansHeld++;
    return;
  }
  const shortest = shortestHeld(root);
  if (shortest === null || record.ms <= shortest.ms) return;
  if (shortest.owner === scope.dbSpans) {
    shortest.owner[shortest.index] = record;
    return;
  }
  shortest.owner.splice(shortest.index, 1);
  (scope.dbSpans ??= []).push(record);
}

/** Hand a closed request's lines to the sink. Never throws. */
export function emitRequestSpans(records: readonly RequestLineRecord[]): void {
  if (sink === null) return;
  try {
    sink.requestLines(records);
  } catch {
    // Telemetry observes a request that has already been answered; a failing sink loses its spans only.
  }
}

/** Hand a finished job pass to the sink; a quiet one (#7100) to its metrics only. Never throws. */
export function emitJobSpans(scope: WorkScope, fields: Record<string, unknown>, endedAt: number, quiet = false): void {
  if (sink === null) return;
  try {
    sink.jobPass(scope, fields, endedAt, quiet);
  } catch {
    // A failing sink loses the pass's spans only; the pass has run and its result stands.
  }
}

/** How long the server's shutdown waits for buffered spans to leave (#7442). */
export const SPAN_FLUSH_LIMIT_MS = 2000;

/**
 * Flush and stop the sink, if any, and remove it. Never throws, and never waits longer than `limitMs`: an unreachable
 * collector (the exporter's own timeout is about 10 s) must not eat the shutdown deadline that Prisma's disconnect and
 * the drain's exit code rely on (index.ts). Spans not out by then are lost.
 */
export async function shutdownSpanSink(limitMs = SPAN_FLUSH_LIMIT_MS): Promise<void> {
  const current = sink;
  sink = null;
  if (current === null) return;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
    timer.unref();
  });
  try {
    await Promise.race([Promise.resolve().then(() => current.shutdown()).catch(() => undefined), limit]);
  } finally {
    clearTimeout(timer);
  }
}
