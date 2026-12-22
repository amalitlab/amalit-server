/**
 * hadron-server#7490 / #7099 — the one rate-limited warning a failing OpenTelemetry export leaves, shared by the span
 * exporter (otel.ts) and the metric exporter (otelMetrics.ts).
 *
 * The warning carries the error's NAME only (a stable code, else `Error`), the signal, and a count of the failures since
 * the last warning. Never the message, which can hold the endpoint or a header, and never an attribute. A failing
 * logger loses the warning only.
 */
import { log } from '../log/index.js';
import { stableCode } from './requestLine.js';

/** The least time between two export-failure warnings of one exporter (#7490). */
export const EXPORT_FAILURE_WARNING_INTERVAL_MS = 60_000;

/** `ExportResultCode.SUCCESS` of `@opentelemetry/core`, which this package does not depend on directly. */
const EXPORT_SUCCESS = 0;

export class ExportFailureWarning {
  private lastWarnedAt = Number.NEGATIVE_INFINITY;
  private failures = 0;

  constructor(
    private readonly message: string,
    private readonly signal: 'traces' | 'metrics',
    private readonly now: () => number = Date.now,
  ) {}

  /** Note an export's result: a failure counts, a success does nothing. */
  noteResult(result: { code: number; error?: unknown }): void {
    if (result.code !== EXPORT_SUCCESS) this.note(result.error);
  }

  /** Count one failed export, and warn unless a warning was written in the last interval. */
  note(error: unknown): void {
    this.failures += 1;
    const at = this.now();
    if (at - this.lastWarnedAt < EXPORT_FAILURE_WARNING_INTERVAL_MS) return;
    this.lastWarnedAt = at;
    const failed = this.failures;
    this.failures = 0;
    try {
      // requestId is null on purpose: the export timer inherits the context of whichever request armed it, and a failed export is nobody's request.
      log.warn({ event: 'telemetry.export_failed', requestId: null, signal: this.signal, error: stableCode((error as { name?: unknown } | null | undefined)?.name) ?? 'Error', failed }, this.message);
    } catch {
      // A failing logger loses the warning only.
    }
  }
}
