/**
 * hadron-server#7099 (slice 3c) — the OpenTelemetry metrics: every request and every job pass, and the process, exported
 * once a minute on a private meter provider.
 *
 * Loaded only through otel.ts, which instrument.ts imports only when telemetry is on. As with the spans, nothing here is
 * global: the meter provider is never set as the global one, so a library that calls `metrics.getMeter()` reaches the
 * API's no-op provider (or Sentry's), never this one.
 *
 * What is measured, from ALL requests and passes (metrics are not sampled):
 * - `hadron.request.duration` (ms, histogram) by `hadron.surface`, `hadron.name` and `hadron.outcome_class`;
 * - `hadron.request.db_ops` (histogram) by `hadron.surface` and `hadron.name`;
 * - `hadron.job.pass.duration` (ms) by `hadron.job` and `hadron.outcome_class`, and `hadron.job.step.duration` (ms) by
 *   `hadron.job`, `hadron.step` and `hadron.outcome_class`;
 * - the process, once a collection: `process.cpu.time` (s, by `cpu.mode`), `nodejs.eventloop.delay.p50|p99|max` (s, over
 *   the interval), `nodejs.eventloop.utilization` (over the interval), `process.memory.usage` (RSS, bytes) and
 *   `hadron.process.heap.used|total` (bytes).
 *
 * Every attribute value is a field of the request or job line (requestLine.ts, jobLine.ts) from their closed lists:
 * `name` is the server-resolved work name, never the client's operation name or an unregistered tool's name. The
 * outcome is reduced to its class ({@link outcomeClass}), so an outcome code is never a label. A GraphQL name lists the
 * operation's root fields, so its values are bounded by the schema, not by a fixed count: each instrument keeps at most
 * {@link METRIC_CARDINALITY_LIMIT} attribute sets, and the SDK folds the rest into one `otel.metric.overflow` set.
 */
import { performance, monitorEventLoopDelay, type EventLoopUtilization, type IntervalHistogram } from 'node:perf_hooks';
import type { Attributes, Histogram } from '@opentelemetry/api';
import {
  AggregationTemporality,
  MeterProvider,
  PeriodicExportingMetricReader,
  type InstrumentType,
  type MetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import type { Resource } from '@opentelemetry/resources';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { ExportFailureWarning } from './otelExportFailure.js';
import { SERVICE_NAME } from '../serviceName.js';

/** The instrumentation scope of every metric made here (the tracer's name too). */
export const METER_NAME = SERVICE_NAME;

/** How often the metrics are collected and exported (the issue's "every 60 s"). */
export const METRIC_EXPORT_INTERVAL_MS = 60_000;
/** How long one export may take before it is abandoned. */
export const METRIC_EXPORT_TIMEOUT_MS = 30_000;
/** The most attribute sets one instrument keeps; past it the SDK records into one overflow set. */
export const METRIC_CARDINALITY_LIMIT = 2000;

/** Bucket bounds of the durations, in milliseconds. */
export const DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000] as const;
/** Bucket bounds of a request's database operations. */
export const DB_OPS_BUCKETS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000] as const;

/** The four classes an outcome is reduced to for a label. */
export type OutcomeClass = 'ok' | 'refused' | 'server_error' | 'client_closed';

/** Node's system error codes a request or job meets (errno names); a typed refusal code never has this shape. */
const ERRNO_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRINUSE', 'EMFILE', 'ENOMEM', 'ENOSPC', 'EACCES', 'EPERM', 'ENOENT']);

/**
 * The class of a request line's outcome:
 * - `ok`;
 * - `client_closed`: the client left before the answer was complete;
 * - `server_error`: the server failed: an HTTP status of 500 or more, an outcome `HTTP_5xx`, an error with no stable
 *   code (`INTERNAL_SERVER_ERROR`, `INTERNAL_ERROR`, `ERROR`, `error`, an MCP tool error with no code `TOOL_ERROR`), a
 *   database error code such as `P2002`, or a network or system error code (`ECONNRESET`, `UND_ERR_SOCKET`);
 * - `refused`: any other outcome. Those are the stable codes of typed errors (`formatError`, a tool's own code, a
 *   JSON-RPC refusal such as `INVALID_PARAMS`), which the server chose (`FORBIDDEN`, `BAD_USER_INPUT`, `HTTP_404`). They are
 *   not listed one by one: a list would drift from the codes the modules add. An untyped failure never reaches this
 *   branch, because the paths above give it one of the server_error codes.
 *
 * A job has no refusal: see {@link jobOutcomeClass}.
 */
export function outcomeClass(outcome: unknown, status?: unknown): OutcomeClass {
  if (outcome === 'ok') return typeof status === 'number' && status >= 500 ? 'server_error' : 'ok';
  if (outcome === 'CLIENT_CLOSED') return 'client_closed';
  if (typeof status === 'number' && status >= 500) return 'server_error';
  if (typeof outcome !== 'string') return 'server_error';
  if (/^HTTP_5[0-9]{2}$/.test(outcome) || /^P[0-9]{4}$/.test(outcome)) return 'server_error';
  if (['INTERNAL_SERVER_ERROR', 'INTERNAL_ERROR', 'ERROR', 'error', 'TOOL_ERROR'].includes(outcome)) return 'server_error';
  if (ERRNO_CODES.has(outcome) || /^UND_ERR(_[A-Z]+)+$/.test(outcome)) return 'server_error';
  return 'refused';
}

/**
 * The class of a job pass's or step's outcome: `ok`; `lock_held` (#7100) for a pass another instance ran, which is
 * neither done here nor failed; else `server_error`. Nobody asks a job, so nothing it ends with is a refusal.
 */
export function jobOutcomeClass(outcome: unknown): 'ok' | 'lock_held' | 'server_error' {
  if (outcome === 'ok') return 'ok';
  return outcome === 'lock_held' ? 'lock_held' : 'server_error';
}

/** A field as a label value: a non-empty string, else `unresolved`. */
const label = (value: unknown): string => (typeof value === 'string' && value ? value : 'unresolved');
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/** Wraps the metric exporter so a failed export leaves one rate-limited warning, as the span exporter does (#7490). */
export class FailureReportingMetricExporter implements PushMetricExporter {
  private readonly warning: ExportFailureWarning;
  /** The inner exporter's, when it has one; absent otherwise, so the SDK's default aggregation applies. */
  readonly selectAggregation?: PushMetricExporter['selectAggregation'];

  /** `now` is monotonic by default (#7857). */
  constructor(private readonly inner: PushMetricExporter, now?: () => number) {
    this.warning = new ExportFailureWarning('metric exports failed since the last report; those metrics are lost', 'metrics', now);
    if (inner.selectAggregation) this.selectAggregation = inner.selectAggregation.bind(inner);
  }

  export(metrics: ResourceMetrics, resultCallback: Parameters<PushMetricExporter['export']>[1]): void {
    this.warning.exportThrough((callback) => this.inner.export(metrics, callback), resultCallback);
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  selectAggregationTemporality(instrumentType: InstrumentType): AggregationTemporality {
    return this.inner.selectAggregationTemporality?.(instrumentType) ?? AggregationTemporality.CUMULATIVE;
  }

  shutdown(): Promise<void> {
    this.warning.reportPending();
    return this.inner.shutdown();
  }
}

/** Records the metrics of one request line or job pass. Implemented by {@link createMetrics}. */
export interface MetricsRecorder {
  /** One request line's fields (requestLine.ts). */
  request(fields: Record<string, unknown>): void;
  /** One `job.pass` line's fields (jobLine.ts), with its steps. */
  jobPass(fields: Record<string, unknown>): void;
}

export interface Metrics {
  readonly recorder: MetricsRecorder;
  readonly provider: MeterProvider;
  /** Stops the process observation and shuts the provider down (its reader flushes first). */
  shutdown(): Promise<void>;
}

export interface MetricsOptions {
  resource: Resource;
  /** Where metrics go; the OTLP proto exporter (endpoint and headers from the environment) when omitted. */
  exporter?: PushMetricExporter;
  /** A reader to use instead of the periodic one (tests collect by hand). */
  reader?: MetricReader;
  /** The collection interval; {@link METRIC_EXPORT_INTERVAL_MS} when omitted. */
  intervalMs?: number;
  /** The most attribute sets per instrument; {@link METRIC_CARDINALITY_LIMIT} when omitted (tests set a small one). */
  cardinalityLimit?: number;
}

/** The process's numbers, observed once per collection. Own baselines, so the `process.minute` line is not touched. */
function observeProcess(provider: MeterProvider): () => void {
  const meter = provider.getMeter(METER_NAME);
  const cpu = meter.createObservableCounter('process.cpu.time', { unit: 's', description: 'CPU time of the process' });
  const delayP50 = meter.createObservableGauge('nodejs.eventloop.delay.p50', { unit: 's', description: 'Event-loop delay, median over the interval' });
  const delayP99 = meter.createObservableGauge('nodejs.eventloop.delay.p99', { unit: 's', description: 'Event-loop delay, 99th percentile over the interval' });
  const delayMax = meter.createObservableGauge('nodejs.eventloop.delay.max', { unit: 's', description: 'Event-loop delay, largest over the interval' });
  const utilization = meter.createObservableGauge('nodejs.eventloop.utilization', { unit: '1', description: 'Event-loop utilisation over the interval' });
  const rss = meter.createObservableGauge('process.memory.usage', { unit: 'By', description: 'Resident set size' });
  const heapUsed = meter.createObservableGauge('hadron.process.heap.used', { unit: 'By', description: 'V8 heap used' });
  const heapTotal = meter.createObservableGauge('hadron.process.heap.total', { unit: 'By', description: 'V8 heap total' });

  const histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let lastElu: EventLoopUtilization = performance.eventLoopUtilization();
  const seconds = (ns: number) => (Number.isFinite(ns) ? ns / 1e9 : 0);

  meter.addBatchObservableCallback((result) => {
    const usage = process.cpuUsage();
    result.observe(cpu, usage.user / 1e6, { 'cpu.mode': 'user' });
    result.observe(cpu, usage.system / 1e6, { 'cpu.mode': 'system' });
    result.observe(delayP50, seconds(histogram.percentile(50)));
    result.observe(delayP99, seconds(histogram.percentile(99)));
    result.observe(delayMax, seconds(histogram.max));
    histogram.reset();
    const eluNow = performance.eventLoopUtilization();
    result.observe(utilization, performance.eventLoopUtilization(eluNow, lastElu).utilization);
    lastElu = eluNow;
    const memory = process.memoryUsage();
    result.observe(rss, memory.rss);
    result.observe(heapUsed, memory.heapUsed);
    result.observe(heapTotal, memory.heapTotal);
  }, [cpu, delayP50, delayP99, delayMax, utilization, rss, heapUsed, heapTotal]);

  return () => histogram.disable();
}

/** Build a private meter provider and the recorder that writes to it. Registers nothing, anywhere. */
export function createMetrics(options: MetricsOptions): Metrics {
  const reader = options.reader ?? new PeriodicExportingMetricReader({
    exporter: new FailureReportingMetricExporter(options.exporter ?? new OTLPMetricExporter()),
    exportIntervalMillis: options.intervalMs ?? METRIC_EXPORT_INTERVAL_MS,
    exportTimeoutMillis: Math.min(METRIC_EXPORT_TIMEOUT_MS, options.intervalMs ?? METRIC_EXPORT_INTERVAL_MS),
  });
  // The limit is a view on the provider, not an option of the reader, so it holds for any reader.
  const provider = new MeterProvider({
    resource: options.resource,
    readers: [reader],
    views: [{ instrumentName: '*', aggregationCardinalityLimit: options.cardinalityLimit ?? METRIC_CARDINALITY_LIMIT }],
  });
  const meter = provider.getMeter(METER_NAME);
  const durationAdvice = { advice: { explicitBucketBoundaries: [...DURATION_BUCKETS_MS] } };

  const requestDuration: Histogram = meter.createHistogram('hadron.request.duration', { unit: 'ms', description: 'Duration of a GraphQL request or MCP tool call', ...durationAdvice });
  const requestDbOps: Histogram = meter.createHistogram('hadron.request.db_ops', { unit: '{operation}', description: 'Database operations of a request', advice: { explicitBucketBoundaries: [...DB_OPS_BUCKETS] } });
  const passDuration: Histogram = meter.createHistogram('hadron.job.pass.duration', { unit: 'ms', description: 'Duration of a job pass', ...durationAdvice });
  const stepDuration: Histogram = meter.createHistogram('hadron.job.step.duration', { unit: 'ms', description: 'Duration of a step of a job pass', ...durationAdvice });
  const stopProcess = observeProcess(provider);

  const recorder: MetricsRecorder = {
    request(fields) {
      const named: Attributes = { 'hadron.surface': label(fields.surface), 'hadron.name': label(fields.name) };
      const ms = finite(fields.duration_ms);
      if (ms !== null) requestDuration.record(ms, { ...named, 'hadron.outcome_class': outcomeClass(fields.outcome, fields.status) });
      const ops = finite(fields.db_ops);
      if (ops !== null) requestDbOps.record(ops, named);
    },
    jobPass(fields) {
      const job = label(fields.job);
      const ms = finite(fields.duration_ms);
      if (ms !== null) passDuration.record(ms, { 'hadron.job': job, 'hadron.outcome_class': jobOutcomeClass(fields.outcome) });
      const steps = Array.isArray(fields.steps) ? (fields.steps as Array<Record<string, unknown>>) : [];
      for (const step of steps) {
        const stepMs = finite(step?.duration_ms);
        if (stepMs !== null) stepDuration.record(stepMs, { 'hadron.job': job, 'hadron.step': label(step.step), 'hadron.outcome_class': jobOutcomeClass(step.outcome) });
      }
    },
  };

  return {
    recorder,
    provider,
    async shutdown() {
      stopProcess();
      await provider.shutdown();
    },
  };
}
