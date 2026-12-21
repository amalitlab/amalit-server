/**
 * amalit-server#7099 (slice 3a) — the OpenTelemetry spans of the request and job lines, on a private tracer provider.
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
 *
 * Sampling: parent-based; a root request span is kept at the trace-id ratio (`OTEL_TRACES_SAMPLER_ARG`), a root job
 * span always. Children (a pass's steps here, the database spans of slice 3b) follow their root.
 */
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Context, type HrTime, type Link, type Span } from '@opentelemetry/api';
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
import { stableCode } from './requestLine.js';
import { setSpanSink, type RequestLineRecord, type SpanSink } from './spans.js';
import type { WorkScope } from './workScope.js';

/** The instrumentation scope of every span made here. */
export const TRACER_NAME = 'hadron-server';

/** The request line fields a request span carries, each as `hadron.<field>`. Nothing else is copied. */
export const REQUEST_SPAN_FIELDS = ['surface', 'name', 'op_type', 'caller', 'session', 'outcome', 'status', 'duration_ms', 'db_ops', 'db_ms', 'db_rows'] as const;
/** The job line fields a pass span carries; a step span carries these with `step` and the step's own values. */
export const JOB_SPAN_FIELDS = ['job', 'outcome', 'duration_ms', 'db_ops', 'db_ms', 'db_rows'] as const;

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

const spanName = (value: unknown): string => (typeof value === 'string' && value ? value : 'unresolved');

/**
 * The root sampler: a job pass is always kept, a request at the trace-id ratio. Wrapped parent-based in
 * {@link traceSampler}, so it decides roots only.
 */
export class AmalitRootSampler implements Sampler {
  private readonly ratio: Sampler;

  constructor(ratio: number) {
    this.ratio = new TraceIdRatioBasedSampler(ratio);
  }

  shouldSample(context: Context, traceId: string, name: string, kind: SpanKind, attributes: Attributes, links: Link[]): SamplingResult {
    if (typeof attributes[JOB_ATTRIBUTE] === 'string') return { decision: SamplingDecision.RECORD_AND_SAMPLED };
    return this.ratio.shouldSample(context, traceId, name, kind, attributes, links);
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
}

export interface TelemetryOptions {
  /** The ratio of request traces kept, 0 to 1. */
  ratio: number;
  /** Where spans go; the OTLP proto exporter (which reads its endpoint and headers from the environment) when omitted. */
  exporter?: SpanExporter;
  /** `simple` exports each span as it ends (tests); `batch` (the default) buffers and exports in the background. */
  processor?: 'batch' | 'simple';
}

/** Build a private provider and the sink that makes spans on it. Registers nothing, anywhere. */
export function createTelemetry(options: TelemetryOptions): Telemetry {
  const exporter = options.exporter ?? new OTLPTraceExporter();
  const processor: SpanProcessor = options.processor === 'simple' ? new SimpleSpanProcessor(exporter) : new BatchSpanProcessor(exporter);
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'hadron-server', 'service.version': process.env.SENTRY_RELEASE || 'unknown' }),
    sampler: traceSampler(options.ratio),
    spanProcessors: [processor],
  });
  const tracer = provider.getTracer(TRACER_NAME);

  const sink: SpanSink = {
    requestLines(records: readonly RequestLineRecord[]) {
      for (const { fields, startedAt, endedAt } of records) {
        const span = tracer.startSpan(spanName(fields.name), {
          kind: SpanKind.SERVER,
          startTime: hrTimeOf(startedAt),
          attributes: attributesOf(fields, REQUEST_SPAN_FIELDS),
        }, ROOT_CONTEXT);
        if (span.isRecording()) setOutcome(span, fields.outcome);
        span.end(hrTimeOf(endedAt));
      }
    },
    jobPass(scope: WorkScope, fields: Record<string, unknown>, endedAt: number) {
      const pass = tracer.startSpan(spanName(fields.job), {
        kind: SpanKind.INTERNAL,
        startTime: hrTimeOf(scope.startedAt),
        attributes: attributesOf(fields, JOB_SPAN_FIELDS),
      }, ROOT_CONTEXT);
      setOutcome(pass, fields.outcome);
      const parent = trace.setSpan(ROOT_CONTEXT, pass);
      const steps = Array.isArray(fields.steps) ? (fields.steps as Array<Record<string, unknown>>) : [];
      steps.forEach((step, i) => {
        const work = scope.children[i];
        const startedAt = work?.startedAt ?? scope.startedAt;
        const span = tracer.startSpan(spanName(step.step), {
          kind: SpanKind.INTERNAL,
          startTime: hrTimeOf(startedAt),
          attributes: attributesOf({ ...step, job: fields.job }, ['job', 'step', ...JOB_SPAN_FIELDS.slice(1)]),
        }, parent);
        setOutcome(span, step.outcome);
        span.end(hrTimeOf(startedAt + (work?.durationMs ?? endedAt - startedAt)));
      });
      pass.end(hrTimeOf(endedAt));
    },
    async shutdown() {
      await provider.shutdown();
    },
  };
  return { sink, provider };
}

/** Start telemetry for this process: build it and install its sink. Called once, by instrument.ts. */
export function startTelemetry(options: TelemetryOptions): Telemetry {
  const telemetry = createTelemetry(options);
  setSpanSink(telemetry.sink);
  return telemetry;
}
