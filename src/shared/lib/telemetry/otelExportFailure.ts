/**
 * hadron-server#7490 / #7099 — the one rate-limited warning a failing OpenTelemetry export leaves, shared by the span
 * exporter (otel.ts) and the metric exporter (otelMetrics.ts).
 *
 * The warning carries the error's NAME only (a stable code, else `Error`), its `code` when that is a stable string
 * (`ECONNREFUSED`) or a number (an HTTP status), the signal, and a count of the failures since the last warning
 * (`failedExports`). Never the message, which can hold the endpoint or a header, and never an attribute. Failures the
 * interval held back are reported by the first success after it and by `shutdown()`, so a count is not lost when no
 * later failure comes (#7857). A failing logger loses the warning only; the result and a throw pass through unchanged,
 * and a throwing result callback is the caller's error, not an export failure.
 */
import { log } from '../log/index.js';
import { stableCode } from './requestLine.js';

/** The least time between two export-failure warnings of one exporter (#7490). */
export const EXPORT_FAILURE_WARNING_INTERVAL_MS = 60_000;

/** `ExportResultCode.SUCCESS` of `@opentelemetry/core`, which this package does not depend on directly. */
const EXPORT_SUCCESS = 0;

type ExportResult = { code: number; error?: unknown };

export class ExportFailureWarning {
  private lastWarnedAt = Number.NEGATIVE_INFINITY;
  private failures = 0;
  private lastError: unknown = undefined;

  /** `now` is monotonic by default: a wall-clock step backwards would mute the warnings (#7857). */
  constructor(
    private readonly message: string,
    private readonly signal: 'traces' | 'metrics',
    private readonly now: () => number = () => performance.now(),
  ) {}

  /**
   * Run one export through `exportFn`, noting its result before `resultCallback` sees it, and a throw. An error the
   * result callback threw passes through and is not counted: it was counted, or not, by the result it was given.
   */
  exportThrough<R extends ExportResult>(exportFn: (callback: (result: R) => void) => void, resultCallback: (result: R) => void): void {
    // Two plain variables: TypeScript does not narrow what a closure assigns. They are read in the catch below, so they
    // tell a callback's throw from the exporter's only when the callback ran, and threw, before `exportFn` threw: a
    // synchronous throw.
    let callbackThrew = false;
    let callbackError: unknown;
    try {
      exportFn((result) => {
        this.noteResult(result);
        try {
          resultCallback(result);
        } catch (error) {
          callbackThrew = true;
          callbackError = error;
          throw error;
        }
      });
    } catch (err) {
      if (!callbackThrew || callbackError !== err) this.note(err);
      throw err;
    }
  }

  /** Note an export's result: a failure counts; a success reports the held-back failures once the interval has passed. */
  noteResult(result: ExportResult): void {
    if (result.code !== EXPORT_SUCCESS) this.note(result.error);
    else this.reportPendingIfDue();
  }

  /** Count one failed export, and warn unless a warning was written in the last interval. */
  note(error: unknown): void {
    this.failures += 1;
    this.lastError = error;
    if (this.now() - this.lastWarnedAt < EXPORT_FAILURE_WARNING_INTERVAL_MS) return;
    this.warn();
  }

  /**
   * At shutdown: the failures the interval held back, reported whatever the clock says; nothing when none are pending.
   * Never throws (a throwing clock loses the warning only), so the caller's shutdown of the inner exporter always runs.
   */
  reportPending(): void {
    try {
      if (this.failures > 0) this.warn();
    } catch {
      // The warning is lost; shutdown goes on.
    }
  }

  /**
   * On a success: the held-back failures are reported only once the interval has passed since the last warning, so a
   * flapping exporter (fail, success, fail, success) is limited like any other. Otherwise the count stays pending for a
   * later success or for `shutdown()`.
   */
  private reportPendingIfDue(): void {
    if (this.failures > 0 && this.now() - this.lastWarnedAt >= EXPORT_FAILURE_WARNING_INTERVAL_MS) this.warn();
  }

  private warn(): void {
    const failedExports = this.failures;
    const error = this.lastError as { name?: unknown; code?: unknown } | null | undefined;
    this.failures = 0;
    this.lastError = undefined;
    this.lastWarnedAt = this.now();
    try {
      // Read inside the try: a getter on an odd error object can throw, and that loses the warning only.
      const code = typeof error?.code === 'number' && Number.isFinite(error.code) ? error.code : stableCode(error?.code);
      // requestId is null on purpose: the export timer inherits the context of whichever request armed it, and a failed export is nobody's request.
      log.warn({ event: 'telemetry.export_failed', requestId: null, signal: this.signal, error: stableCode(error?.name) ?? 'Error', ...(code === null || code === undefined ? {} : { code }), failedExports }, this.message);
    } catch {
      // A failing logger loses the warning only.
    }
  }
}
