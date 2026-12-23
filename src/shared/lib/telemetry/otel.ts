/**
 * hadron-server#7099 (slice 3a) — the OpenTelemetry spans of the request and job lines, on a private tracer provider.
 *
 * Loaded only by src/composition/instrument.ts, with a dynamic import, when telemetry is on (otelSettings.ts). Nothing
 * here is global: no global tracer provider, context manager or propagator is registered, and the provider is never
 * `register()`ed. Sentry keeps its own OpenTelemetry setup (instrument.ts), so a library that calls `trace.getTracer()`
 * reaches Sentry's provider, and this provider receives only the spans made below. Neither can see the other's spans.
 *
 * Spans are made after the fact, from the work scope a line was written from (spans.ts): explicit start and end times
 * and an explicit parent context, never the active context. Their names and attributes are the line's own, from the
 * line's closed list; nothing else a request carried can reach them. No span events, no `recordException`, no SQL, no
 * inbound `traceparent`, and a status description that is at most a stable outcome code.
 *
 * - A request: one root span (kind SERVER) per line, named by the line's server-resolved `name`, with the line's fields
 *   as `hadron.*` attributes (the request id is left out: a span carries no identifier).
 * - A job pass: one root span (kind INTERNAL) named by the job, with a child per step named by the step.
 * - A database operation (slice 3b): a child (kind CLIENT) of its request, pass or step, named `db <Model>.<operation>`
 *   (`db <operation>` for a raw query, which has no model), with those two names as its only attributes.
 *   `hadron.db_spans_dropped` on the root says how many of its `db_ops` got no span: too short, or over the cap.
 *
 * Metrics (slice 3c, otelMetrics.ts): every request line and job pass, sampled or not, and the process, exported once a
 * minute on a private meter provider.
 *
 * Sampling: parent-based; a root request span is kept at the trace-id ratio (`OTEL_TRACES_SAMPLER_ARG`), a root job
 * span always. Children (a pass's steps, the database spans) follow their root.
 *
 * #7100 (Scope 1): a slow request (over `AMALIT_SLOW_REQUEST_MS`) or a failed one (any outcome but `ok`) is kept at any
 * ratio, as its root span only. A request span is made after the request closed, so its outcome and duration are known
 * when the sampler decides: the sink marks such a request in the start context ({@link ALWAYS_EXPORT_KEY}), never in an
 * attribute, and the root sampler keeps it. A root kept only for that has no database spans and no events; one the ratio
 * keeps anyway keeps its database spans as before. A fast `ok` request is started exactly as before, with no mark.
 */
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, createContextKey, trace, type Attributes, type Context, type HrTime, type Link, type Span } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  ParentBasedSampler,
  SamplingDecision,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  type Sampler,
  type SamplingResult,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { performance } from 'node:perf_hooks';
import { slowRequestMs, stableCode } from './requestLine.js';
import { DEFAULT_DB_SPAN_MIN_MS, DEFAULT_DB_SPANS_MAX } from './otelSettings.js';
import { ExportFailureWarning } from './otelExportFailure.js';
import { createMetrics, METER_NAME, type Metrics, type MetricsOptions } from './otelMetrics.js';
import { setSpanSink, type DbSpanLimits, type RequestLineRecord, type SpanSink } from './spans.js';
import type { WorkScope } from './workScope.js';
import { SERVICE_NAME } from '../serviceName.js';

/** The instrumentation scope of every span made here: the metrics' scope, one name for both. */
export const TRACER_NAME = METER_NAME;

/** The request line fields a request span carries, each as `hadron.<field>`. Nothing else is copied. */
export const REQUEST_SPAN_FIELDS = ['surface', 'name', 'op_type', 'caller', 'session', 'outcome', 'status', 'duration_ms', 'db_ops', 'db_ms', 'db_rows'] as const;
/** The job line fields a pass span carries; a step span carries these with `step` and the step's own values. */
export const JOB_SPAN_FIELDS = ['job', 'outcome', 'duration_ms', 'db_ops', 'db_ms', 'db_rows'] as const;

/** The job fields set once a span records: every one but `job`, which the sampler has already read, found by name. */
const JOB_ATTRIBUTES_AFTER_SAMPLING = JOB_SPAN_FIELDS.filter((field) => field !== 'job');

/** The attribute that marks a root span as a job pass, which the sampler always keeps. */
const JOB_ATTRIBUTE = 'hadron.job';

/** `performance.now()` milliseconds as an absolute time, so a span's times never depend on when it was made. */
function hrTimeOf(perfMs: number): HrTime {
  const epochMs = performance.timeOrigin + perfMs;
  const seconds = Math.floor(epochMs / 1000);
  return [seconds, Math.round((epochMs - seconds * 1000) * 1e6)];
}

/** The fields named in `keys`, as `hadron.*` attributes; anything not a string or a finite number is left out. */
function attributesOf(fields: Record<string, unknown>, keys: readonly string[]): Attributes {
  const attributes: Attributes = {};
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) attributes[`hadron.${key}`] = value;
  }
  return attributes;
}

/** `OK` for `ok`; otherwise `ERROR` with at most the stable code as its description, never a message. */
function setOutcome(span: Span, outcome: unknown): void {
  if (outcome === 'ok') span.setStatus({ code: SpanStatusCode.OK });
  else {
    const code = stableCode(outcome);
    span.setStatus(code === null ? { code: SpanStatusCode.ERROR } : { code: SpanStatusCode.ERROR, message: code });
  }
}

/** The longest span name made. The names come from a closed list, so this is a guard only (#7490). */
export const MAX_SPAN_NAME_LENGTH = 128;

const spanName = (value: unknown): string => {
  const name = typeof value === 'string' && value ? value : 'unresolved';
  return name.length > MAX_SPAN_NAME_LENGTH ? name.slice(0, MAX_SPAN_NAME_LENGTH) : name;
};

/** The least time between two export-failure warnings (#7490). Re-exported: the tests and the docs name it here. */
export { EXPORT_FAILURE_WARNING_INTERVAL_MS } from './otelExportFailure.js';

/**
 * Wraps the exporter so a failed export leaves one rate-limited warning (#7490, #7857, otelExportFailure.ts): the
 * error's name, a stable code or HTTP status, and a count, never the message or an attribute. Held-back failures are
 * reported by the first success after the interval and by `shutdown()`. A failing logger loses the warning only; the
 * result and a throw pass through unchanged, and a throwing result callback is not counted as a failure.
 */
export class FailureReportingExporter implements SpanExporter {
  private readonly warning: ExportFailureWarning;

  /** `now` is monotonic by default (#7857). */
  constructor(private readonly inner: SpanExporter, now?: () => number) {
    this.warning = new ExportFailureWarning('span exports failed since the last report; those spans are lost', 'traces', now);
  }

  export(spans: Parameters<SpanExporter['export']>[0], resultCallback: Parameters<SpanExporter['export']>[1]): void {
    this.warning.exportThrough((callback) => this.inner.export(spans, callback), resultCallback);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }

  shutdown(): Promise<void> {
    this.warning.reportPending();
    return this.inner.shutdown();
  }
}

/**
 * #7100: what the sink puts in a slow or failed request's start context. The root sampler sets `forced` when it keeps the
 * root only because of the mark (the ratio would have dropped it), so the sink makes no database spans under it. It lives
 * in the context, which is never exported, and holds no value of the request.
 */
export interface AlwaysExportMark {
  forced: boolean;
}

/** #7100: the context key of {@link AlwaysExportMark}. */
export const ALWAYS_EXPORT_KEY = createContextKey('amalit.telemetry.always-export');

/** #7100: whether a request line is kept at any ratio: failed (any outcome but `ok`) or over `AMALIT_SLOW_REQUEST_MS`. */
export function alwaysExported(fields: Record<string, unknown>): boolean {
  if (fields.outcome !== 'ok') return true;
  return typeof fields.duration_ms === 'number' && fields.duration_ms > slowRequestMs();
}

/**
 * The root sampler: a job pass is always kept, a request at the trace-id ratio, and (#7100) a slow or failed request,
 * marked in its start context, always. Wrapped parent-based in {@link traceSampler}, so it decides roots only.
 */
export class AmalitRootSampler implements Sampler {
  private readonly ratio: Sampler;

  constructor(ratio: number) {
    this.ratio = new TraceIdRatioBasedSampler(ratio);
  }

  shouldSample(context: Context, traceId: string, name: string, kind: SpanKind, attributes: Attributes, links: Link[]): SamplingResult {
    if (typeof attributes[JOB_ATTRIBUTE] === 'string') return { decision: SamplingDecision.RECORD_AND_SAMPLED };
    const byRatio = this.ratio.shouldSample(context, traceId, name, kind, attributes, links);
    if (byRatio.decision === SamplingDecision.RECORD_AND_SAMPLED) return byRatio;
    const mark = context.getValue(ALWAYS_EXPORT_KEY) as AlwaysExportMark | undefined;
    if (mark === undefined) return byRatio;
    mark.forced = true;
    return { decision: SamplingDecision.RECORD_AND_SAMPLED };
  }

  toString(): string {
    return `AmalitRootSampler{job=always, request=${this.ratio.toString()}}`;
  }
}

/** The sampler of the provider: parent-based, with {@link AmalitRootSampler} at the root. */
export function traceSampler(ratio: number): Sampler {
  return new ParentBasedSampler({ root: new AmalitRootSampler(ratio) });
}

export interface Telemetry {
  readonly sink: SpanSink;
  readonly provider: BasicTracerProvider;
  /** Slice 3c: the metrics, on their own private meter provider (otelMetrics.ts). */
  readonly metrics: Metrics;
}

export interface TelemetryOptions {
  /** Which database operations become spans; the settings' defaults when omitted. */
  dbSpans?: DbSpanLimits;
  /** The ratio of request traces kept, 0 to 1. */
  ratio: number;
  /** Where spans go; the OTLP proto exporter (which reads its endpoint and headers from the environment) when omitted. */
  exporter?: SpanExporter;
  /** `simple` exports each span as it ends (tests); `batch` (the default) buffers and exports in the background. */
  processor?: 'batch' | 'simple';
  /** Where metrics go; the OTLP proto exporter when omitted (otelMetrics.ts). */
  metricExporter?: MetricsOptions['exporter'];
  /** A metric reader to use instead of the periodic one (tests collect by hand). */
  metricReader?: MetricsOptions['reader'];
}

/** Build a private provider and the sink that makes spans on it. Registers nothing, anywhere. */
export function createTelemetry(options: TelemetryOptions): Telemetry {
  const exporter = new FailureReportingExporter(options.exporter ?? new OTLPTraceExporter());
  const processor: SpanProcessor = options.processor === 'simple' ? new SimpleSpanProcessor(exporter) : new BatchSpanProcessor(exporter);
  const resource = resourceFromAttributes({ 'service.name': SERVICE_NAME, 'service.version': process.env.SENTRY_RELEASE || 'unknown' });
  const provider = new BasicTracerProvider({
    resource,
    sampler: traceSampler(options.ratio),
    spanProcessors: [processor],
  });
  const tracer = provider.getTracer(TRACER_NAME);
  const metrics = createMetrics({ resource, exporter: options.metricExporter, reader: options.metricReader });

  const dbSpans = options.dbSpans ?? { minMs: DEFAULT_DB_SPAN_MIN_MS, max: DEFAULT_DB_SPANS_MAX };

  /**
   * The database spans of one trace: each scope's kept operations (its longest `max`) under that scope's span, the longest
   * `max` in all, made in start order. Sets the root's count of the operations that got none. Called only for a recorded root.
   */
  const addDbSpans = (root: Span, dbOps: unknown, sources: ReadonlyArray<{ scope: WorkScope; parent: Span }>): void => {
    const kept = sources.flatMap(({ scope, parent }) => (scope.dbSpans ?? []).map((op) => ({ op, parent })));
    if (kept.length > dbSpans.max) kept.sort((a, b) => b.op.ms - a.op.ms);
    const made = kept.slice(0, dbSpans.max).sort((a, b) => a.op.startedAt - b.op.startedAt);
    for (const { op, parent } of made) {
      const name = op.model === null ? op.operation : `${op.model}.${op.operation}`;
      const span = tracer.startSpan(`db ${name}`, {
        kind: SpanKind.CLIENT,
        startTime: hrTimeOf(op.startedAt),
        attributes: attributesOf({ model: op.model, operation: op.operation }, ['model', 'operation']),
      }, trace.setSpan(ROOT_CONTEXT, parent));
      span.setStatus({ code: op.failed ? SpanStatusCode.ERROR : SpanStatusCode.OK });
      span.end(hrTimeOf(op.startedAt + op.ms));
    }
    // #7100: an engine span is not one of the root's `db_ops`, so it does not count against them.
    if (typeof dbOps === 'number') root.setAttribute('hadron.db_spans_dropped', dbOps - made.filter(({ op }) => !op.engine).length);
  };

  const sink: SpanSink = {
    dbSpans,
    requestLines(records: readonly RequestLineRecord[]) {
      // Slice 3c: every line counts in the metrics, sampled or not. A failing recorder loses the metrics only.
      for (const { fields } of records) {
        try {
          metrics.recorder.request(fields);
        } catch {
          // The spans below still go.
        }
      }
      for (const { fields, startedAt, endedAt, dbScopes } of records) {
        // The sampler decides a request on its trace id alone, so the attributes are made only for a span that records.
        // #7100: a slow or failed request carries a mark in its start context, which the sampler reads; a fast `ok` one
        // starts from the root context as before.
        const mark: AlwaysExportMark | null = alwaysExported(fields) ? { forced: false } : null;
        const context = mark === null ? ROOT_CONTEXT : ROOT_CONTEXT.setValue(ALWAYS_EXPORT_KEY, mark);
        const span = tracer.startSpan(spanName(fields.name), { kind: SpanKind.SERVER, startTime: hrTimeOf(startedAt) }, context);
        if (span.isRecording()) {
          span.setAttributes(attributesOf(fields, REQUEST_SPAN_FIELDS));
          setOutcome(span, fields.outcome);
          // #7100: a root kept only because it was slow or failed is the root alone: no database spans under it.
          if (mark?.forced) {
            if (typeof fields.db_ops === 'number') span.setAttribute('hadron.db_spans_dropped', fields.db_ops);
          } else addDbSpans(span, fields.db_ops, dbScopes.map((scope) => ({ scope, parent: span })));
        }
        span.end(hrTimeOf(endedAt));
      }
    },
    jobPass(scope: WorkScope, fields: Record<string, unknown>, endedAt: number, quiet = false) {
      try {
        metrics.recorder.jobPass(fields);
      } catch {
        // A failing recorder loses the pass's metrics only; its spans below still go.
      }
      // #7100: a pass without work is counted above and makes no span.
      if (quiet) return;
      const pass = tracer.startSpan(spanName(fields.job), {
        kind: SpanKind.INTERNAL,
        startTime: hrTimeOf(scope.startedAt),
        attributes: attributesOf(fields, ['job']), // the sampler reads the job attribute; the rest is set once it records
      }, ROOT_CONTEXT);
      if (pass.isRecording()) pass.setAttributes(attributesOf(fields, JOB_ATTRIBUTES_AFTER_SAMPLING));
      setOutcome(pass, fields.outcome);
      const parent = trace.setSpan(ROOT_CONTEXT, pass);
      const steps = Array.isArray(fields.steps) ? (fields.steps as Array<Record<string, unknown>>) : [];
      const sources = [{ scope, parent: pass }];
      const ends: Array<() => void> = [];
      steps.forEach((step, i) => {
        const work = scope.children[i];
        const startedAt = work?.startedAt ?? scope.startedAt;
        const span = tracer.startSpan(spanName(step.step), {
          kind: SpanKind.INTERNAL,
          startTime: hrTimeOf(startedAt),
        }, parent);
        if (span.isRecording()) {
          span.setAttributes(attributesOf({ ...step, job: fields.job }, ['job', 'step', ...JOB_ATTRIBUTES_AFTER_SAMPLING]));
          setOutcome(span, step.outcome);
        }
        if (work) sources.push({ scope: work, parent: span });
        ends.push(() => span.end(hrTimeOf(startedAt + (work?.durationMs ?? endedAt - startedAt))));
      });
      // Before the steps end, so no database span is made under an ended parent.
      if (pass.isRecording()) addDbSpans(pass, fields.db_ops, sources);
      for (const end of ends) end();
      pass.end(hrTimeOf(endedAt));
    },
    async shutdown() {
      // Both flush what they hold; one failing does not keep the other from flushing.
      await Promise.allSettled([provider.shutdown(), metrics.shutdown()]);
    },
  };
  return { sink, provider, metrics };
}

/** Start telemetry for this process: build it and install its sink. Called once, by instrument.ts. */
export function startTelemetry(options: TelemetryOptions): Telemetry {
  const telemetry = createTelemetry(options);
  setSpanSink(telemetry.sink);
  return telemetry;
}
