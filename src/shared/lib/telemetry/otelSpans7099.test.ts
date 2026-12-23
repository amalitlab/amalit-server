/**
 * hadron-server#7099 (slice 3a) — the spans made from the request and job lines, their sampling, the settings that turn
 * them on, and the seam that keeps a failing exporter from changing anything. The provider is private and registers
 * nothing global; spans are read from an in-memory exporter.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpanKind, SpanStatusCode, context, metrics, propagation, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import type { Request, Response } from 'express';
import { bindRequestId } from '../requestContext.js';
import { log, redirectLogOutput } from '../log/index.js';
import { createTelemetry, EXPORT_FAILURE_WARNING_INTERVAL_MS, FailureReportingExporter, MAX_SPAN_NAME_LENGTH, REQUEST_SPAN_FIELDS, startTelemetry } from './otel.js';
import { DEFAULT_TRACE_RATIO, readOtelSettings } from './otelSettings.js';
import { requestLineFields, writeRequestLines } from './requestLine.js';
import { jobStep, runJobPass } from './jobLine.js';
import { emitJobSpans, emitRequestSpans, noteDbOperation, setSpanSink, type DbSpanLimits, shutdownSpanSink, spanSinkActive } from './spans.js';
import { addRefusedChild, nameWork, newWorkScope, noteCaller, recordDbOperation, runInChildWorkScope, runInWorkScope, setWorkOutcome, type WorkScope } from './workScope.js';

const undo: Array<() => void> = [];
/** Every provider a test made, shut down after it, so none keeps a processor alive past its test. */
const providers: Array<{ shutdown(): Promise<void> }> = [];
/** Every provider made in this file, with a spy on its shutdown, for the last test to read (a hook is seen only by a later test). */
const madeProviders: Array<{ shutdown: ReturnType<typeof vi.fn> }> = [];
const track = (provider: { shutdown(): Promise<void> }) => {
  madeProviders.push({ shutdown: vi.spyOn(provider, 'shutdown') as unknown as ReturnType<typeof vi.fn> });
  providers.push(provider);
};
afterEach(async () => {
  while (undo.length) undo.pop()!();
  await shutdownSpanSink();
  await Promise.all(providers.splice(0).map((p) => p.shutdown().catch(() => undefined)));
  vi.restoreAllMocks();
});
const quietLog = () => undo.push(redirectLogOutput(() => undefined, 'info'));

/** A metric reader collected by hand (#7099 slice 3c), so no test here reaches the default OTLP metric exporter. */
class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

function telemetryAt(ratio: number, exporter: SpanExporter = new InMemorySpanExporter(), dbSpans?: DbSpanLimits) {
  const t = createTelemetry({ ratio, exporter, processor: 'simple', dbSpans, metricReader: new TestReader() });
  providers.push(t.metrics);
  track(t.provider);
  setSpanSink(t.sink);
  return { exporter: exporter as InMemorySpanExporter, ...t };
}
const DB_DEFAULT = { minMs: 5, max: 100 };
const done = { statusCode: 200, writableFinished: true };
const attrs = (span: ReadableSpan) => span.attributes;
const ALLOWED_KEYS = [...REQUEST_SPAN_FIELDS.map((f) => `hadron.${f}`), 'hadron.db_spans_dropped'];

describe('#7099 settings', () => {
  it('off unless an endpoint is set; OTEL_SDK_DISABLED=true turns it off whatever else is set', () => {
    expect(readOtelSettings({})).toEqual({ on: false });
    expect(readOtelSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })).toEqual({ on: false });
    expect(readOtelSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example' })).toEqual({ on: true, ratio: DEFAULT_TRACE_RATIO, dbSpans: DB_DEFAULT });
    expect(DEFAULT_TRACE_RATIO).toBe(0.02);
    expect(readOtelSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', OTEL_SDK_DISABLED: 'false' })).toEqual({ on: true, ratio: 0.02, dbSpans: DB_DEFAULT });
    for (const off of ['true', 'TRUE', ' True ']) {
      expect(readOtelSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_SDK_DISABLED: off, OTEL_TRACES_SAMPLER: 'mk7099bad' })).toEqual({ on: false });
    }
  });

  it('reads the ratio and the fixed sampler', () => {
    const on = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example' };
    expect(readOtelSettings({ ...on, OTEL_TRACES_SAMPLER_ARG: '0' })).toEqual({ on: true, ratio: 0, dbSpans: DB_DEFAULT });
    expect(readOtelSettings({ ...on, OTEL_TRACES_SAMPLER_ARG: '1' })).toEqual({ on: true, ratio: 1, dbSpans: DB_DEFAULT });
    expect(readOtelSettings({ ...on, OTEL_TRACES_SAMPLER_ARG: ' 0.25 ' })).toEqual({ on: true, ratio: 0.25, dbSpans: DB_DEFAULT });
    expect(readOtelSettings({ ...on, OTEL_TRACES_SAMPLER: 'parentbased_traceidratio', OTEL_EXPORTER_OTLP_HEADERS: 'x-key=abc,other=d%20e' })).toEqual({ on: true, ratio: 0.02, dbSpans: DB_DEFAULT });
  });

  it('reads the database span limits; 0 is a value, not unset', () => {
    const on = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example' };
    expect(readOtelSettings({ ...on, AMALIT_TRACE_DB_SPAN_MIN_MS: '0', AMALIT_TRACE_DB_SPANS_MAX: '0' })).toEqual({ on: true, ratio: 0.02, dbSpans: { minMs: 0, max: 0 } });
    expect(readOtelSettings({ ...on, AMALIT_TRACE_DB_SPAN_MIN_MS: '60000', AMALIT_TRACE_DB_SPANS_MAX: '1000' })).toEqual({ on: true, ratio: 0.02, dbSpans: { minMs: 60_000, max: 1000 } });
  });

  it('#7490 a leading zero is a decimal number: 007 is 7, never octal or refused', () => {
    const on = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example' };
    expect(readOtelSettings({ ...on, AMALIT_TRACE_DB_SPAN_MIN_MS: '007', AMALIT_TRACE_DB_SPANS_MAX: '007' })).toEqual({ on: true, ratio: 0.02, dbSpans: { minMs: 7, max: 7 } });
    expect(readOtelSettings({ ...on, AMALIT_TRACE_DB_SPANS_MAX: '010' })).toMatchObject({ dbSpans: { max: 10 } });
  });

  it('a blank database span limit is the default, and with telemetry off a malformed one is not read', () => {
    const on = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example' };
    expect(readOtelSettings({ ...on, AMALIT_TRACE_DB_SPAN_MIN_MS: '', AMALIT_TRACE_DB_SPANS_MAX: '  ' })).toEqual({ on: true, ratio: 0.02, dbSpans: DB_DEFAULT });
    const malformed = { AMALIT_TRACE_DB_SPAN_MIN_MS: 'mk7099bad', AMALIT_TRACE_DB_SPANS_MAX: 'mk7099bad' };
    expect(readOtelSettings(malformed)).toEqual({ on: false });
    expect(readOtelSettings({ ...on, ...malformed, OTEL_SDK_DISABLED: 'true' })).toEqual({ on: false });
  });

  it.each([
    ['OTEL_SDK_DISABLED', { OTEL_SDK_DISABLED: 'mk7099marker' }],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', { OTEL_EXPORTER_OTLP_ENDPOINT: 'mk7099marker' }],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', { OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://mk7099marker.example' }],
    ['OTEL_EXPORTER_OTLP_HEADERS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_HEADERS: 'mk7099marker' }],
    ['OTEL_EXPORTER_OTLP_HEADERS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_HEADERS: 'x-key=' }],
    ['OTEL_TRACES_SAMPLER', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_TRACES_SAMPLER: 'always_on' }],
    // An exporter variable this server does not check refuses boot (a per-signal endpoint would win).
    ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://mk7099marker.example' }],
    ['OTEL_EXPORTER_OTLP_TRACES_HEADERS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-key=mk7099marker' }],
    // Slice 3c: the metric exporter's per-signal variables are refused the same way (Joost, LOCAL F2 at a520bcec).
    ['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://mk7099marker.example' }],
    ['OTEL_EXPORTER_OTLP_METRICS_HEADERS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-key=mk7099marker' }],
    ['OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta' }],
    ['OTEL_EXPORTER_OTLP_CERTIFICATE', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_EXPORTER_OTLP_CERTIFICATE: '/mk7099marker.pem' }],
    ['OTEL_TRACES_SAMPLER', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_TRACES_SAMPLER: 'mk7099marker' }],
    ['OTEL_TRACES_SAMPLER_ARG', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_TRACES_SAMPLER_ARG: 'mk7099marker' }],
    ['OTEL_TRACES_SAMPLER_ARG', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_TRACES_SAMPLER_ARG: '1.5' }],
    ['OTEL_TRACES_SAMPLER_ARG', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_TRACES_SAMPLER_ARG: '-0.1' }],
    ['OTEL_TRACES_SAMPLER_ARG', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', OTEL_TRACES_SAMPLER_ARG: '1e-2' }],
    ['AMALIT_TRACE_DB_SPAN_MIN_MS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', AMALIT_TRACE_DB_SPAN_MIN_MS: 'mk7099marker' }],
    ['AMALIT_TRACE_DB_SPAN_MIN_MS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', AMALIT_TRACE_DB_SPAN_MIN_MS: '60001' }],
    ['AMALIT_TRACE_DB_SPAN_MIN_MS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', AMALIT_TRACE_DB_SPAN_MIN_MS: '1.5' }],
    ['AMALIT_TRACE_DB_SPANS_MAX', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', AMALIT_TRACE_DB_SPANS_MAX: '+5' }],
    ['AMALIT_TRACE_DB_SPANS_MAX', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', AMALIT_TRACE_DB_SPANS_MAX: '-7' }],
    ['AMALIT_TRACE_DB_SPANS_MAX', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example', AMALIT_TRACE_DB_SPANS_MAX: '1001' }],
  ])('a malformed %s refuses, naming the variable and not the value', (name, env) => {
    let message = '';
    try {
      readOtelSettings(env);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(name);
    expect(message).toContain('not shown');
    for (const value of Object.values(env)) if (value !== 'https://otlp.example') expect(message).not.toContain(value);
    expect(message).not.toContain('mk7099marker');
  });
});

describe('#7099 request spans', () => {
  it('a GraphQL request is one root SERVER span, named and attributed exactly as its line, without the request id', () => {
    const { exporter } = telemetryAt(1);
    quietLog();
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => { nameWork('query me', 'query'); noteCaller('user_key', 'none'); setWorkOutcome('ok'); });
    scope.dbOps = 2; scope.dbMs = 1.25; scope.dbRows = 3;
    writeRequestLines(scope, done, 'mk7099requestid');
    const [span, ...rest] = exporter.getFinishedSpans();
    expect(rest).toEqual([]);
    expect(span.name).toBe('query me');
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.parentSpanContext).toBeUndefined();
    expect(span.status).toEqual({ code: SpanStatusCode.OK });
    expect(span.events).toEqual([]);
    expect(span.links).toEqual([]);
    expect(span.instrumentationScope.name).toBe('amalit-server');
    expect(Object.keys(attrs(span)).every((k) => ALLOWED_KEYS.includes(k))).toBe(true);
    const [line] = requestLineFields(scope, done, 'x');
    expect(attrs(span)).toEqual({
      'hadron.surface': 'graphql', 'hadron.name': 'query me', 'hadron.op_type': 'query', 'hadron.caller': 'user_key', 'hadron.session': 'none',
      'hadron.outcome': 'ok', 'hadron.status': 200, 'hadron.duration_ms': expect.any(Number), 'hadron.db_ops': 2, 'hadron.db_ms': line.db_ms, 'hadron.db_rows': 3,
      'hadron.db_spans_dropped': 2,
    });
    expect(JSON.stringify(span.attributes)).not.toContain('mk7099requestid');
    // Its times are the scope's: it started when the scope opened.
    const startMs = span.startTime[0] * 1000 + span.startTime[1] / 1e6;
    expect(Math.abs(startMs - (performance.timeOrigin + scope.startedAt))).toBeLessThan(1);
  });

  it('an MCP request with two tool calls is two root spans, one per call; an unknown tool keeps its line name', async () => {
    const { exporter } = telemetryAt(1);
    quietLog();
    const batch = newWorkScope('mcp');
    await runInWorkScope(batch, async () => {
      noteCaller('app_key', 'bound');
      await Promise.all([
        runInChildWorkScope(async () => { nameWork('amalit_whoami', 'tools/call'); setWorkOutcome('ok'); }),
        runInChildWorkScope(async () => { nameWork('tools/call (unknown tool)', 'tools/call'); setWorkOutcome('INVALID_PARAMS'); }),
      ]);
    });
    writeRequestLines(batch, done, 'r');
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name).sort()).toEqual(['amalit_whoami', 'tools/call (unknown tool)']);
    expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(2);
    for (const s of spans) expect(s.parentSpanContext).toBeUndefined();
    const unknown = spans.find((s) => s.name === 'tools/call (unknown tool)')!;
    expect(unknown.status).toEqual({ code: SpanStatusCode.ERROR, message: 'INVALID_PARAMS' });
    expect(unknown.attributes['hadron.outcome']).toBe('INVALID_PARAMS');
  });

  it('a request with one refused call is one span, with the request duration', () => {
    const { exporter } = telemetryAt(1);
    quietLog();
    const scope = newWorkScope('mcp');
    addRefusedChild(scope, 'tools/call (refused)', 'tools/call', 'INVALID_PARAMS');
    writeRequestLines(scope, done, null);
    expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(['tools/call (refused)']);
  });

  it('an error status carries only a stable code, never a message, and no event', () => {
    const { exporter } = telemetryAt(1);
    emitRequestSpans([
      { fields: { name: 'a', outcome: 'FORBIDDEN', status: 403 }, startedAt: performance.now() - 5, endedAt: performance.now(), dbScopes: [] },
      { fields: { name: 'b', outcome: 'a message, with spaces', status: 500 }, startedAt: performance.now() - 5, endedAt: performance.now(), dbScopes: [] },
      { fields: { name: 'c', outcome: 'HTTP_500', status: 500, requestId: 'mk7099rid', variables: 'mk7099var' }, startedAt: performance.now() - 5, endedAt: performance.now(), dbScopes: [] },
    ]);
    const byName = Object.fromEntries(exporter.getFinishedSpans().map((s) => [s.name, s]));
    expect(byName.a.status).toEqual({ code: SpanStatusCode.ERROR, message: 'FORBIDDEN' });
    expect(byName.b.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(byName.c.status).toEqual({ code: SpanStatusCode.ERROR, message: 'HTTP_500' });
    for (const s of exporter.getFinishedSpans()) expect(s.events).toEqual([]);
    expect(JSON.stringify(exporter.getFinishedSpans().map((s) => [s.name, s.attributes, s.status]))).not.toContain('mk7099');
  });

  it('ratio 0 keeps no request span; ratio 1 keeps every one', () => {
    quietLog();
    const run = (ratio: number) => {
      const { exporter } = telemetryAt(ratio);
      for (let i = 0; i < 50; i++) writeRequestLines(newWorkScope('graphql'), done, null);
      return exporter.getFinishedSpans().length;
    };
    expect(run(0)).toBe(0);
    expect(run(1)).toBe(50);
  });
});

describe('#7490 span work before the sampler', () => {
  /** A fields object that records every key read. */
  const watched = (fields: Record<string, unknown>) => {
    const read = new Set<string>();
    const proxy = new Proxy(fields, { get: (target, key) => { if (typeof key === 'string') read.add(key); return target[key as string]; } });
    return { proxy, read };
  };
  const line = { name: 'query me', outcome: 'ok', status: 200, surface: 'graphql', duration_ms: 3 };

  it('a request the sampler drops reads only its name and the metrics\' fields: no span attribute or outcome work is done for it', () => {
    const { exporter } = telemetryAt(0);
    const { proxy, read } = watched(line);
    emitRequestSpans([{ fields: proxy, startedAt: performance.now() - 5, endedAt: performance.now(), dbScopes: [] }]);
    expect(exporter.getFinishedSpans()).toEqual([]);
    // Slice 3c: every request counts in the metrics (otelMetrics.ts), sampled or not, so their fields are read; the span
    // reads its name only. None of the other span attributes is read for a dropped request.
    expect([...read].sort()).toEqual(['db_ops', 'duration_ms', 'name', 'outcome', 'status', 'surface']);
    for (const spanOnly of ['op_type', 'caller', 'session', 'db_ms', 'db_rows']) expect(read.has(spanOnly), spanOnly).toBe(false);
  });

  it('a request the sampler keeps still reads every field it carries', () => {
    const { exporter } = telemetryAt(1);
    const { proxy, read } = watched(line);
    emitRequestSpans([{ fields: proxy, startedAt: performance.now() - 5, endedAt: performance.now(), dbScopes: [] }]);
    for (const field of REQUEST_SPAN_FIELDS) expect(read.has(field), field).toBe(true);
    expect(exporter.getFinishedSpans()[0].attributes).toMatchObject({ 'hadron.surface': 'graphql', 'hadron.status': 200, 'hadron.outcome': 'ok' });
    expect(exporter.getFinishedSpans()[0].status).toEqual({ code: SpanStatusCode.OK });
  });

  it('a span name is capped at MAX_SPAN_NAME_LENGTH, a shorter one is kept whole', () => {
    const { exporter } = telemetryAt(1);
    const long = 'n'.repeat(MAX_SPAN_NAME_LENGTH * 4);
    const exact = 'e'.repeat(MAX_SPAN_NAME_LENGTH);
    emitRequestSpans([
      { fields: { name: long }, startedAt: 0, endedAt: 1, dbScopes: [] },
      { fields: { name: exact }, startedAt: 0, endedAt: 1, dbScopes: [] },
    ]);
    const names = exporter.getFinishedSpans().map((s) => s.name);
    expect(names).toEqual([long.slice(0, MAX_SPAN_NAME_LENGTH), exact]);
  });

  it('a job pass and its steps keep their attributes at ratio 0', () => {
    const { exporter } = telemetryAt(0);
    emitJobSpans(newWorkScope('job'), { job: 'j7490', outcome: 'ok', duration_ms: 2, steps: [{ step: 's1', outcome: 'ok', duration_ms: 1 }] }, performance.now());
    const [step, pass] = exporter.getFinishedSpans();
    expect(pass.attributes).toMatchObject({ 'hadron.job': 'j7490', 'hadron.outcome': 'ok', 'hadron.duration_ms': 2 });
    expect(step.attributes).toMatchObject({ 'hadron.job': 'j7490', 'hadron.step': 's1', 'hadron.outcome': 'ok' });
  });

  it('a fractional ratio keeps about that share of many request traces', () => {
    quietLog();
    const { exporter } = telemetryAt(0.25);
    // Random trace ids made by the SDK; 4000 traces at 0.25 keep 1000 ± 5 standard deviations (≈ 137), so this is not flaky.
    const total = 4000;
    for (let i = 0; i < total; i++) writeRequestLines(newWorkScope('graphql'), done, null); // the sampler reads the span's own random trace id, not the request id
    const kept = exporter.getFinishedSpans().length;
    expect(kept).toBeGreaterThan(total * 0.25 - 140);
    expect(kept).toBeLessThan(total * 0.25 + 140);
  });
});

describe('#7490 an export failure leaves a warning with the error name only', () => {
  const failing = (error: unknown): SpanExporter => ({
    export: (_spans, cb) => cb({ code: 1, error: error as Error }),
    shutdown: async () => undefined,
  });
  const spansOf = () => [{ name: 'x' }] as unknown as Parameters<SpanExporter['export']>[0];
  const capture = () => {
    const lines: string[] = [];
    undo.push(redirectLogOutput((line) => lines.push(line), 'info'));
    return lines;
  };

  it('a failed result and a throwing exporter each leave one line: the error name, never the message', () => {
    const lines = capture();
    const secret = new Error('POST https://mk7490endpoint.example/v1/traces x-key=mk7490header failed');
    secret.name = 'ConnectTimeoutError';
    const result = vi.fn();
    new FailureReportingExporter(failing(secret), () => 0).export(spansOf(), result);
    expect(result).toHaveBeenCalledWith({ code: 1, error: secret });
    const thrown = new FailureReportingExporter({ export: () => { throw secret; }, shutdown: async () => undefined }, () => 0);
    expect(() => thrown.export(spansOf(), result)).toThrow(secret);
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]);
    expect(first).toMatchObject({ event: 'telemetry.export_failed', level: 'warn', error: 'ConnectTimeoutError', failedExports: 1 });
    for (const line of lines) {
      expect(line).not.toContain('mk7490');
      expect(line).not.toContain('https://');
    }
  });

  it('an error whose name is not a stable code, or no error at all, is named Error', () => {
    const lines = capture();
    const odd = Object.assign(new Error('m'), { name: 'a name, with mk7490 spaces' });
    new FailureReportingExporter(failing(odd), () => 0).export(spansOf(), () => undefined);
    new FailureReportingExporter(failing(undefined), () => 0).export(spansOf(), () => undefined);
    expect(lines.map((l) => JSON.parse(l).error)).toEqual(['Error', 'Error']);
    expect(lines.join('')).not.toContain('mk7490');
  });

  it('a success leaves no line; failures inside the interval make one line, counted in the next', () => {
    const lines = capture();
    let now = 1_000_000;
    let ok = true;
    const exporter = new FailureReportingExporter({ export: (_s, cb) => cb(ok ? { code: 0 } : { code: 1, error: new Error('x') }), shutdown: async () => undefined }, () => now);
    exporter.export(spansOf(), () => undefined);
    expect(lines).toHaveLength(0);
    ok = false;
    exporter.export(spansOf(), () => undefined);
    exporter.export(spansOf(), () => undefined);
    now += EXPORT_FAILURE_WARNING_INTERVAL_MS - 1;
    exporter.export(spansOf(), () => undefined);
    expect(lines).toHaveLength(1);
    now += 1;
    exporter.export(spansOf(), () => undefined);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).failedExports).toBe(1);
    expect(JSON.parse(lines[1]).failedExports).toBe(3);
  });

  it('a logger that throws loses the warning only', () => {
    vi.spyOn(log, 'warn').mockImplementation(() => { throw new Error('logger down'); });
    const result = vi.fn();
    expect(() => new FailureReportingExporter(failing(new Error('x')), () => 0).export(spansOf(), result)).not.toThrow();
    expect(result).toHaveBeenCalledTimes(1);
  });

  it('the warning of a batch carries no request id, even when it is written inside a request context', () => {
    const lines = capture();
    const exporter = new FailureReportingExporter(failing(new Error('x')), () => 0);
    bindRequestId({} as Request, { locals: { requestId: 'mk7490requestid' } } as unknown as Response, () => exporter.export(spansOf(), () => undefined));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).requestId).toBeNull();
    expect(lines[0]).not.toContain('mk7490requestid');
  });

  it('#7857 failures the interval held back are reported by the first success after them, once', () => {
    const lines = capture();
    let now = 1_000_000;
    let ok = false;
    const exporter = new FailureReportingExporter({ export: (_s, cb) => cb(ok ? { code: 0 } : { code: 1, error: new Error('x') }), shutdown: async () => undefined }, () => now);
    for (let i = 0; i < 3; i++) exporter.export(spansOf(), () => undefined);
    expect(lines.map((l) => JSON.parse(l).failedExports)).toEqual([1]);
    ok = true;
    exporter.export(spansOf(), () => undefined);
    expect(lines.map((l) => JSON.parse(l).failedExports)).toEqual([1]); // inside the interval: kept pending
    now += EXPORT_FAILURE_WARNING_INTERVAL_MS;
    exporter.export(spansOf(), () => undefined);
    exporter.export(spansOf(), () => undefined);
    expect(lines.map((l) => JSON.parse(l).failedExports)).toEqual([1, 2]);
  });

  it('#7857 a flapping exporter (fail, success, fail, success) is rate limited like any other', () => {
    const lines = capture();
    let now = 1_000_000;
    let ok = false;
    const exporter = new FailureReportingExporter({ export: (_s, cb) => cb(ok ? { code: 0 } : { code: 1, error: new Error('x') }), shutdown: async () => undefined }, () => now);
    for (let i = 0; i < 10; i++) {
      ok = false;
      exporter.export(spansOf(), () => undefined);
      ok = true;
      exporter.export(spansOf(), () => undefined);
      now += 1000;
    }
    expect(lines).toHaveLength(1);
    now += EXPORT_FAILURE_WARNING_INTERVAL_MS;
    exporter.export(spansOf(), () => undefined);
    expect(lines.map((l) => JSON.parse(l).failedExports)).toEqual([1, 9]);
  });

  it('#7857 an error whose code getter throws loses the warning only', () => {
    const lines = capture();
    const odd = Object.defineProperty(new Error('x'), 'code', { get() { throw new Error('getter'); } });
    expect(() => new FailureReportingExporter(failing(odd), () => 0).export(spansOf(), () => undefined)).not.toThrow();
    expect(lines).toHaveLength(0);
  });

  it('#7857 failures the interval held back are reported by shutdown, and shutdown still reaches the exporter', async () => {
    const lines = capture();
    const inner = { export: (_s: unknown, cb: (r: { code: number; error: Error }) => void) => cb({ code: 1, error: new Error('x') }), shutdown: vi.fn(async () => undefined) } as unknown as SpanExporter;
    const exporter = new FailureReportingExporter(inner, () => 5);
    for (let i = 0; i < 4; i++) exporter.export(spansOf(), () => undefined);
    await exporter.shutdown();
    await exporter.shutdown();
    expect(lines.map((l) => JSON.parse(l).failedExports)).toEqual([1, 3]);
    expect(inner.shutdown).toHaveBeenCalledTimes(2);
  });

  it('#7857 the default clock is monotonic: a wall-clock step backwards does not mute the warning', () => {
    const lines = capture();
    const wall = vi.spyOn(Date, 'now');
    wall.mockReturnValue(10_000_000);
    const exporter = new FailureReportingExporter(failing(new Error('x')));
    exporter.export(spansOf(), () => undefined);
    // The wall clock steps back an hour while a full interval passes on the monotonic clock.
    wall.mockReturnValue(10_000_000 - 3_600_000);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + EXPORT_FAILURE_WARNING_INTERVAL_MS);
    exporter.export(spansOf(), () => undefined);
    expect(lines).toHaveLength(2);
  });

  it('#7857 the warning names a stable code or an HTTP status, so a refused connection and a bad key differ; never a message', () => {
    const lines = capture();
    const refused = Object.assign(new Error('connect ECONNREFUSED mk7857host:4318'), { name: 'Error', code: 'ECONNREFUSED' });
    const unauthorized = Object.assign(new Error('Unauthorized x-key=mk7857key'), { name: 'OTLPExporterError', code: 401 });
    const odd = Object.assign(new Error('m'), { code: 'has spaces mk7857' });
    for (const error of [refused, unauthorized, odd]) new FailureReportingExporter(failing(error), () => 0).export(spansOf(), () => undefined);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).toMatchObject({ error: 'Error', code: 'ECONNREFUSED' });
    expect(parsed[1]).toMatchObject({ error: 'OTLPExporterError', code: 401 });
    expect(parsed[2]).not.toHaveProperty('code');
    expect(lines.join('')).not.toContain('mk7857');
  });

  it('#7857 a throwing result callback is not counted as an export failure, and its error passes through', () => {
    const lines = capture();
    const boom = new Error('callback down');
    const exporter = new FailureReportingExporter({ export: (_s, cb) => cb({ code: 0 }), shutdown: async () => undefined }, () => 0);
    expect(() => exporter.export(spansOf(), () => { throw boom; })).toThrow(boom);
    expect(lines).toHaveLength(0);
    // A callback that throws on a failed result: that failure is counted once, by its result, not again for the throw.
    const failed = new FailureReportingExporter(failing(new Error('x')), () => 0);
    expect(() => failed.export(spansOf(), () => { throw boom; })).toThrow(boom);
    expect(lines.map((l) => JSON.parse(l).failedExports)).toEqual([1]);
  });

  it('#7857 the default BatchSpanProcessor exports through the wrapper on flush and shuts the exporter down, and a failing export is reported', async () => {
    const lines = capture();
    const exports: unknown[] = [];
    const inner: SpanExporter = {
      export: (spans, cb) => { exports.push(spans); cb({ code: 1, error: Object.assign(new Error('mk7857'), { code: 'ECONNREFUSED' }) }); },
      forceFlush: vi.fn(async () => undefined),
      shutdown: vi.fn(async () => undefined),
    };
    // processor omitted: the batch default. A test reader, so no default OTLP metric pipeline is built (Judy, BLIND F1 at 4d63e4b4).
    const t = createTelemetry({ ratio: 1, exporter: inner, metricReader: new TestReader() });
    track(t.provider);
    track(t.metrics);
    setSpanSink(t.sink);
    writeRequestLines(newWorkScope('graphql'), done, null);
    expect(exports).toHaveLength(0); // buffered, not exported on span end
    // The SDK's batch processor rejects its flush with the export's own errors; the wrapper passed that result through unchanged.
    await expect(t.provider.forceFlush()).rejects.toMatchObject([{ code: 'ECONNREFUSED' }]);
    expect(exports).toHaveLength(1);
    expect(lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'telemetry.export_failed')).toMatchObject([{ code: 'ECONNREFUSED', failedExports: 1 }]);
    expect(lines.join('')).not.toContain('mk7857');
    await t.provider.shutdown();
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });

  it('shutdown reaches the wrapped exporter even when reporting the held-back failures throws (Judy, BLIND F6 at 4d63e4b4)', async () => {
    capture();
    let clockThrows = false;
    const inner = { export: (_s: unknown, cb: (r: { code: number; error?: unknown }) => void) => cb({ code: 1, error: new Error('x') }), shutdown: vi.fn(async () => undefined) } as unknown as SpanExporter;
    const exporter = new FailureReportingExporter(inner, () => { if (clockThrows) throw new Error('clock'); return 0; });
    exporter.export(spansOf(), () => undefined); // warned
    exporter.export(spansOf(), () => undefined); // held back: one failure pending
    clockThrows = true;
    await expect(exporter.shutdown()).resolves.toBeUndefined();
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });

  it('#7857 forceFlush reaches the wrapped exporter, and an exporter without one resolves', async () => {
    const withFlush = { export: () => undefined, forceFlush: vi.fn(async () => undefined), shutdown: async () => undefined } as unknown as SpanExporter;
    await new FailureReportingExporter(withFlush, () => 0).forceFlush();
    expect(withFlush.forceFlush).toHaveBeenCalledTimes(1);
    await expect(new FailureReportingExporter({ export: () => undefined, shutdown: async () => undefined } as unknown as SpanExporter, () => 0).forceFlush()).resolves.toBeUndefined();
  });

  it('createTelemetry wraps its exporter: a failing one leaves the line through a real request span', () => {
    const lines = capture();
    telemetryAt(1, failing(Object.assign(new Error('mk7490'), { name: 'AggregateError' })));
    writeRequestLines(newWorkScope('graphql'), done, null);
    expect(lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'telemetry.export_failed')).toHaveLength(1);
    expect(lines.join('')).not.toContain('mk7490');
  });
});

describe('#7099 job spans', () => {
  it('a pass is a root span named by the job with a child per step, kept at ratio 0', async () => {
    const { exporter } = telemetryAt(0);
    quietLog();
    await runJobPass('mk-job', async () => {
      await jobStep('first', async () => undefined);
      await jobStep('second', async () => { throw Object.assign(new Error('mk7099 step message'), { code: 'P2002' }); }).catch(() => undefined);
    });
    const spans = exporter.getFinishedSpans();
    const pass = spans.find((s) => s.name === 'mk-job')!;
    expect(pass).toBeDefined();
    expect(pass.kind).toBe(SpanKind.INTERNAL);
    expect(pass.parentSpanContext).toBeUndefined();
    expect(pass.attributes).toEqual({ 'hadron.job': 'mk-job', 'hadron.outcome': 'ok', 'hadron.duration_ms': expect.any(Number), 'hadron.db_ops': 0, 'hadron.db_ms': 0, 'hadron.db_rows': 0, 'hadron.db_spans_dropped': 0 });
    expect(pass.status).toEqual({ code: SpanStatusCode.OK });
    const steps = spans.filter((s) => s !== pass);
    expect(steps.map((s) => s.name)).toEqual(['first', 'second']);
    for (const step of steps) {
      expect(step.parentSpanContext?.spanId).toBe(pass.spanContext().spanId);
      expect(step.spanContext().traceId).toBe(pass.spanContext().traceId);
      expect(Object.keys(step.attributes).sort()).toEqual(['hadron.db_ms', 'hadron.db_ops', 'hadron.db_rows', 'hadron.duration_ms', 'hadron.job', 'hadron.outcome', 'hadron.step']);
    }
    expect(steps[1].status).toEqual({ code: SpanStatusCode.ERROR, message: 'P2002' });
    expect(JSON.stringify(spans.map((s) => [s.name, s.attributes, s.status, s.events]))).not.toContain('mk7099');
  });
});

describe('#7099 database spans (3b)', () => {
  /** What the database client does for one counted operation (client.ts). */
  const op = (model: string | undefined, operation: string, ms: number, failed = false, startedAt = performance.now()) => {
    recordDbOperation(ms, 1);
    noteDbOperation(model, operation, startedAt, ms, failed);
  };
  const split = (spans: ReadableSpan[]) => ({ db: spans.filter((s) => s.name.startsWith('db ')), rest: spans.filter((s) => !s.name.startsWith('db ')) });
  const msOf = (t: [number, number]) => t[0] * 1000 + t[1] / 1e6;

  it('is an explicit child of the request span, with the model and operation only and its own times', () => {
    const { exporter } = telemetryAt(1);
    quietLog();
    const scope = newWorkScope('graphql');
    const startedAt = performance.now();
    runInWorkScope(scope, () => { nameWork('query me', 'query'); op('Node', 'findMany', 12, false, startedAt); op(undefined, '$queryRaw', 7, true, startedAt + 20); });
    writeRequestLines(scope, done, null);
    const { db, rest: [root] } = split(exporter.getFinishedSpans());
    expect(db.map((s) => s.name)).toEqual(['db Node.findMany', 'db $queryRaw']);
    for (const s of db) {
      expect(s.kind).toBe(SpanKind.CLIENT);
      expect(s.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      expect(s.spanContext().traceId).toBe(root.spanContext().traceId);
      expect(s.events).toEqual([]);
    }
    expect(db[0].attributes).toEqual({ 'hadron.model': 'Node', 'hadron.operation': 'findMany' });
    expect(db[1].attributes).toEqual({ 'hadron.operation': '$queryRaw' });
    expect(db[0].status).toEqual({ code: SpanStatusCode.OK });
    expect(db[1].status).toEqual({ code: SpanStatusCode.ERROR });
    expect(Math.abs(msOf(db[0].startTime) - (performance.timeOrigin + startedAt))).toBeLessThan(1);
    expect(msOf(db[0].endTime) - msOf(db[0].startTime)).toBeCloseTo(12, 1);
    expect(root.attributes).toMatchObject({ 'hadron.db_ops': 2, 'hadron.db_spans_dropped': 0 });
  });

  it('drops an operation under the minimum, keeps one at it, and counts the dropped on the root', () => {
    const { exporter } = telemetryAt(1);
    quietLog();
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => { op('Node', 'count', 4.9); op('Node', 'findFirst', 5); });
    writeRequestLines(scope, done, null);
    const { db, rest: [root] } = split(exporter.getFinishedSpans());
    expect(db.map((s) => s.name)).toEqual(['db Node.findFirst']);
    expect(root.attributes).toMatchObject({ 'hadron.db_ops': 2, 'hadron.db_spans_dropped': 1 });
  });

  it('a scope holds, and a trace makes, at most the cap; 0 makes none; the totals stay whole', () => {
    quietLog();
    const run = (max: number) => {
      const { exporter } = telemetryAt(1, undefined, { minMs: 0, max });
      const scope = newWorkScope('graphql');
      runInWorkScope(scope, () => { for (let i = 0; i < 5; i++) op('Node', 'findMany', 1); });
      writeRequestLines(scope, done, null);
      const { db, rest: [root] } = split(exporter.getFinishedSpans());
      return { held: scope.dbSpans?.length ?? 0, made: db.length, ops: root.attributes['hadron.db_ops'], dropped: root.attributes['hadron.db_spans_dropped'] };
    };
    expect(run(3)).toEqual({ held: 3, made: 3, ops: 5, dropped: 2 });
    expect(run(0)).toEqual({ held: 0, made: 0, ops: 5, dropped: 5 });
  });

  it('an unsampled request makes none; with telemetry off nothing is held', () => {
    const { exporter } = telemetryAt(0);
    quietLog();
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => op('Node', 'findMany', 50));
    writeRequestLines(scope, done, null);
    expect(exporter.getFinishedSpans()).toEqual([]);
    setSpanSink(null);
    const off = newWorkScope('graphql');
    runInWorkScope(off, () => op('Node', 'findMany', 50));
    expect(off.dbSpans).toBeNull();
    expect(off.dbOps).toBe(1);
  });

  it('two tool calls keep their operations apart; the request\'s own go with the first call (#8003), or with a single call', async () => {
    const { exporter } = telemetryAt(1);
    quietLog();
    const call = (name: string, model: string) => runInChildWorkScope(async () => { nameWork(name, 'tools/call'); op(model, 'findMany', 9); });
    const batch = newWorkScope('mcp');
    await runInWorkScope(batch, async () => { op('UserApiKey', 'findFirst', 9); await Promise.all([call('a', 'Node'), call('b', 'Edge')]); });
    writeRequestLines(batch, done, null);
    const two = split(exporter.getFinishedSpans());
    const parentOf = (name: string) => two.rest.find((r) => r.spanContext().spanId === two.db.find((s) => s.name === name)?.parentSpanContext?.spanId)?.name;
    expect([parentOf('db UserApiKey.findFirst'), parentOf('db Node.findMany'), parentOf('db Edge.findMany'), two.db.length]).toEqual(['a', 'a', 'b', 3]);
    expect(two.rest.map((r) => [r.name, r.attributes['hadron.db_ops'], r.attributes['hadron.db_spans_dropped']]).sort()).toEqual([['a', 2, 0], ['b', 1, 0]]);

    exporter.reset();
    const single = newWorkScope('mcp');
    await runInWorkScope(single, async () => { op('UserApiKey', 'findFirst', 9); await call('a', 'Node'); });
    writeRequestLines(single, done, null);
    const one = split(exporter.getFinishedSpans());
    expect(one.db.map((s) => s.name)).toEqual(['db UserApiKey.findFirst', 'db Node.findMany']);
    expect(one.rest[0].attributes).toMatchObject({ 'hadron.db_ops': 2, 'hadron.db_spans_dropped': 0 });
  });

  describe('#7490 the cap is a total per root scope', () => {
    const calls = async (names: string[], each: (name: string) => void) =>
      Promise.all(names.map((name) => runInChildWorkScope(async () => { nameWork(name, 'tools/call'); each(name); })));
    const heldIn = (root: WorkScope): number => (root.dbSpans?.length ?? 0) + root.children.reduce((sum, c) => sum + heldIn(c), 0);

    it('a batch of N calls holds at most the cap between them, not the cap per call', async () => {
      const { exporter } = telemetryAt(1, undefined, { minMs: 0, max: 4 });
      quietLog();
      const batch = newWorkScope('mcp');
      await runInWorkScope(batch, () => calls(['a', 'b', 'c', 'd', 'e'], () => { for (let i = 0; i < 3; i++) op('Node', 'findMany', 1); }));
      expect(heldIn(batch)).toBe(4);
      expect(batch.dbSpansHeld).toBe(4);
      writeRequestLines(batch, done, null);
      const { db, rest } = split(exporter.getFinishedSpans());
      expect(db).toHaveLength(4);
      expect(rest.reduce((sum, r) => sum + (r.attributes['hadron.db_spans_dropped'] as number), 0)).toBe(15 - 4);
    });

    it('#8003 a batch makes exactly the cap when the request\'s own operation is among the longest: the first call\'s line carries it', async () => {
      const { exporter } = telemetryAt(1, undefined, { minMs: 0, max: 2 });
      quietLog();
      const batch = newWorkScope('mcp');
      await runInWorkScope(batch, async () => {
        op('UserApiKey', 'findFirst', 50, false, 10); // the request's own, before the calls: the longest of all
        await runInChildWorkScope(async () => { nameWork('a', 'tools/call'); op('Node', 'findMany', 1, false, 20); op('Node', 'count', 1, false, 21); });
        await runInChildWorkScope(async () => { nameWork('b', 'tools/call'); op('Edge', 'findMany', 30, false, 30); op('Edge', 'count', 1, false, 31); });
      });
      writeRequestLines(batch, done, null);
      const { db, rest } = split(exporter.getFinishedSpans());
      const parentOf = (name: string) => rest.find((r) => r.spanContext().spanId === db.find((s) => s.name === name)?.parentSpanContext?.spanId)?.name;
      expect(db.map((s) => s.name).sort()).toEqual(['db Edge.findMany', 'db UserApiKey.findFirst']);
      expect([parentOf('db UserApiKey.findFirst'), parentOf('db Edge.findMany')]).toEqual(['a', 'b']);
      const madeUnder = (root: ReadableSpan) => db.filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId).length;
      for (const root of rest) expect(root.attributes['hadron.db_spans_dropped']).toBe((root.attributes['hadron.db_ops'] as number) - madeUnder(root));
      // The request's own operation is counted once, on the first call's line: the lines' totals are the request's.
      expect(rest.map((r) => [r.name, r.attributes['hadron.db_ops']]).sort()).toEqual([['a', 3], ['b', 2]]);
    });

    it('#8003 every held record of a batch is made when the cap is not reached: the root still holds records and the first line emits them', async () => {
      const { exporter } = telemetryAt(1, undefined, { minMs: 0, max: 100 });
      quietLog();
      const batch = newWorkScope('mcp');
      await runInWorkScope(batch, async () => {
        op('UserApiKey', 'findFirst', 3);
        await calls(['a', 'b', 'c'], () => op('Node', 'findMany', 1));
        op('McpSession', 'update', 2); // the request's own, after the calls
      });
      writeRequestLines(batch, done, null);
      const { db, rest } = split(exporter.getFinishedSpans());
      expect(db).toHaveLength(batch.dbSpansHeld);
      expect(db).toHaveLength(5);
      expect(rest.reduce((sum, r) => sum + (r.attributes['hadron.db_ops'] as number), 0)).toBe(batch.dbOps);
      expect(rest.reduce((sum, r) => sum + (r.attributes['hadron.db_spans_dropped'] as number), 0)).toBe(0);
    });

    it('a longer operation in one call takes the place of the shortest held by another', async () => {
      telemetryAt(1, undefined, { minMs: 0, max: 2 });
      quietLog();
      const batch = newWorkScope('mcp');
      await runInWorkScope(batch, async () => {
        await runInChildWorkScope(async () => { op('Node', 'findMany', 3); op('Node', 'count', 7); });
        await runInChildWorkScope(async () => { op('Edge', 'findMany', 9); });
      });
      const [first, second] = batch.children;
      expect(first.dbSpans!.map((r) => r.ms)).toEqual([7]);
      expect(second.dbSpans!.map((r) => r.ms)).toEqual([9]);
      expect(batch.dbSpansHeld).toBe(2);
    });

    it('an operation no longer than the shortest held changes nothing, whichever scope holds it', async () => {
      telemetryAt(1, undefined, { minMs: 0, max: 2 });
      quietLog();
      const batch = newWorkScope('mcp');
      await runInWorkScope(batch, async () => {
        await runInChildWorkScope(async () => { op('Node', 'findMany', 5, false, 100); op('Node', 'count', 8, false, 200); });
        await runInChildWorkScope(async () => { op('Edge', 'findMany', 5, false, 300); op('Edge', 'count', 4, false, 400); });
      });
      const [first, second] = batch.children;
      expect(first.dbSpans!.map((r) => r.startedAt)).toEqual([100, 200]);
      expect(second.dbSpans).toBeNull();
    });

    it('two roots do not share the cap', async () => {
      telemetryAt(1, undefined, { minMs: 0, max: 2 });
      quietLog();
      const one = newWorkScope('mcp');
      const two = newWorkScope('mcp');
      await runInWorkScope(one, () => calls(['a'], () => { op('Node', 'findMany', 1); op('Node', 'count', 1); op('Node', 'update', 1); }));
      await runInWorkScope(two, () => calls(['b'], () => { op('Edge', 'findMany', 1); op('Edge', 'count', 1); }));
      expect([one.dbSpansHeld, two.dbSpansHeld]).toEqual([2, 2]);
    });

    it('the root of a job pass counts its steps too: its longest operations across steps are the ones kept', async () => {
      const { exporter } = telemetryAt(0, undefined, { minMs: 0, max: 2 });
      quietLog();
      await runJobPass('mk-job', async () => {
        await jobStep('first', async () => { op('Node', 'findMany', 4); op('Node', 'count', 6); });
        await jobStep('second', async () => { op('Edge', 'findMany', 9); });
      });
      expect(split(exporter.getFinishedSpans()).db.map((s) => s.name).sort()).toEqual(['db Edge.findMany', 'db Node.count']);
    });
  });

  it('a tie with a full scope\'s shortest does not evict: the one already held stays', () => {
    telemetryAt(1, undefined, { minMs: 5, max: 2 });
    quietLog();
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => {
      op('Node', 'count', 8, false, 100);
      op('Node', 'findMany', 6, false, 200);
      op('Edge', 'findMany', 6, false, 300); // equal to the shortest held: not longer, so it is not kept
    });
    expect(scope.dbSpans!.map((r) => r.startedAt).sort()).toEqual([100, 200]);
  });

  it('a job\'s operation is a child of its step, or of the pass outside one; the cap is the whole trace\'s', async () => {
    const { exporter } = telemetryAt(0, undefined, { minMs: 5, max: 3 });
    quietLog();
    await runJobPass('mk-job', async () => {
      op('Agent', 'findMany', 6);
      await jobStep('first', async () => { op('Node', 'findMany', 6); });
      await jobStep('second', async () => { op('Edge', 'findMany', 6); op('Edge', 'count', 6); });
    });
    const { db, rest } = split(exporter.getFinishedSpans());
    const parentOf = (s: ReadableSpan) => rest.find((r) => r.spanContext().spanId === s.parentSpanContext?.spanId)?.name;
    expect(db.map((s) => [s.name, parentOf(s)])).toEqual([['db Agent.findMany', 'mk-job'], ['db Node.findMany', 'first'], ['db Edge.findMany', 'second']]);
    expect(rest.find((s) => s.name === 'mk-job')!.attributes).toMatchObject({ 'hadron.db_ops': 4, 'hadron.db_spans_dropped': 1 });
  });

  it('a full scope keeps its longest operations, whenever they finish, and makes them in start order', () => {
    const { exporter } = telemetryAt(1, undefined, { minMs: 5, max: 2 });
    quietLog();
    const scope = newWorkScope('graphql');
    const t = performance.now();
    runInWorkScope(scope, () => {
      op('Node', 'count', 8, false, t);
      op('Node', 'findMany', 6, false, t + 10);
      op('Edge', 'findMany', 2000, false, t + 20); // the slow one, last: it takes the place of the 6 ms one
      op('Edge', 'count', 7, false, t + 30); // shorter than both held
    });
    expect(scope.dbSpans).toHaveLength(2);
    writeRequestLines(scope, done, null);
    const { db, rest: [root] } = split(exporter.getFinishedSpans());
    expect(db.map((s) => s.name)).toEqual(['db Node.count', 'db Edge.findMany']);
    expect(root.attributes).toMatchObject({ 'hadron.db_ops': 4, 'hadron.db_spans_dropped': 2 });
  });

  it('over the cap, a trace makes the longest of what its scopes hold, in start order', async () => {
    const { exporter } = telemetryAt(0, undefined, { minMs: 5, max: 2 });
    quietLog();
    const t = performance.now();
    await runJobPass('mk-job', async () => {
      op('Agent', 'findMany', 6, false, t);
      await jobStep('first', async () => { op('Node', 'findMany', 9, false, t + 20); op('Edge', 'findMany', 7, false, t + 10); });
    });
    expect(split(exporter.getFinishedSpans()).db.map((s) => s.name)).toEqual(['db Edge.findMany', 'db Node.findMany']);
  });

  it('a job\'s database spans are made before their step ends', async () => {
    const { exporter } = telemetryAt(0);
    quietLog();
    await runJobPass('mk-job', async () => { await jobStep('first', async () => { op('Node', 'findMany', 6); }); });
    // The simple processor exports in the order the spans end.
    expect(exporter.getFinishedSpans().map((s) => s.name)).toEqual(['db Node.findMany', 'first', 'mk-job']);
  });

  it('a sink that fails while an operation is noted changes nothing for the operation', () => {
    const noop = { requestLines: () => undefined, jobPass: () => undefined, shutdown: async () => undefined };
    setSpanSink({ ...noop, get dbSpans(): DbSpanLimits { throw new Error('sink down'); } });
    expect(() => runInWorkScope(newWorkScope('graphql'), () => op('Node', 'findMany', 50))).not.toThrow();
  });
});

describe('#7099 nothing global, and a failing exporter changes nothing', () => {
  it('starting telemetry registers no global tracer provider, context manager or propagator', async () => {
    const provider = trace.getTracerProvider();
    const active = context.active();
    const fields = propagation.fields();
    // No global registration of any kind, pinned at the API's own setters.
    const setters = [
      vi.spyOn(trace, 'setGlobalTracerProvider'),
      vi.spyOn(context, 'setGlobalContextManager'),
      vi.spyOn(propagation, 'setGlobalPropagator'),
      vi.spyOn(metrics, 'setGlobalMeterProvider'),
    ];
    const { provider: ours, metrics: ourMetrics } = startTelemetry({ ratio: 1, exporter: new InMemorySpanExporter(), processor: 'simple', metricReader: new TestReader() });
    track(ours);
    providers.push(ourMetrics);
    for (const setter of setters) {
      expect(setter).not.toHaveBeenCalled();
      setter.mockRestore();
    }
    expect(spanSinkActive()).toBe(true);
    expect(trace.getTracerProvider()).toBe(provider);
    expect(trace.getTracerProvider()).not.toBe(ours);
    expect(context.active()).toBe(active);
    expect(propagation.fields()).toEqual(fields);
    // A library's span reaches the global provider, never ours.
    const exporter = new InMemorySpanExporter();
    const own = createTelemetry({ ratio: 1, exporter, processor: 'simple', metricReader: new TestReader() });
    track(own.provider);
    providers.push(own.metrics);
    setSpanSink(own.sink);
    trace.getTracer('some-library').startSpan('library span').end();
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it('with no sink, nothing is made and nothing throws', () => {
    expect(spanSinkActive()).toBe(false);
    expect(() => emitRequestSpans([{ fields: {}, startedAt: 0, endedAt: 1, dbScopes: [] }])).not.toThrow();
  });

  it('an exporter or a sink that throws loses the spans only: a pass returns and throws as before', async () => {
    quietLog();
    const throwing: SpanExporter = { export: () => { throw new Error('exporter down'); }, shutdown: async () => undefined };
    telemetryAt(1, throwing);
    expect(() => writeRequestLines(newWorkScope('graphql'), done, null)).not.toThrow();
    // #7490: database spans are among the exports the throwing exporter was handed, and still nothing escapes.
    const exported: string[] = [];
    const recording: SpanExporter = { export: (spans) => { exported.push(...spans.map((s) => s.name)); throw new Error('exporter down'); }, shutdown: async () => undefined };
    telemetryAt(1, recording, { minMs: 0, max: 10 });
    const withDb = newWorkScope('graphql');
    runInWorkScope(withDb, () => { nameWork('query me', 'query'); recordDbOperation(3, 1); noteDbOperation('Node', 'findMany', performance.now(), 3, false); });
    expect(() => writeRequestLines(withDb, done, null)).not.toThrow();
    expect(exported).toContain('db Node.findMany');
    expect(exported).toContain('query me');
    telemetryAt(1, throwing);
    await expect(runJobPass('j', async () => 42)).resolves.toBe(42);
    const err = new Error('the pass failed');
    await expect(runJobPass('j', async () => { throw err; })).rejects.toBe(err);

    setSpanSink({
      dbSpans: DB_DEFAULT,
      requestLines: () => { throw new Error('sink down'); },
      jobPass: () => { throw new Error('sink down'); },
      shutdown: async () => { throw new Error('sink down'); },
    });
    expect(() => writeRequestLines(newWorkScope('graphql'), done, null)).not.toThrow();
    expect(() => emitJobSpans(newWorkScope('job'), {}, 0)).not.toThrow();
    await expect(runJobPass('j', async () => 'same')).resolves.toBe('same');
    await expect(runJobPass('j', async () => { throw err; })).rejects.toBe(err);
    await expect(shutdownSpanSink()).resolves.toBeUndefined();
    expect(spanSinkActive()).toBe(false);
  });
});

describe('#7442 the shutdown flush is bounded', () => {
  it('a sink whose shutdown never settles holds shutdown only up to the limit, and the sink is gone', async () => {
    setSpanSink({ dbSpans: DB_DEFAULT, requestLines: () => undefined, jobPass: () => undefined, shutdown: () => new Promise<void>(() => undefined) });
    const started = Date.now();
    await shutdownSpanSink(100);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(90);
    expect(waited).toBeLessThan(1500);
    expect(spanSinkActive()).toBe(false);
  });

  it('a sink whose shutdown throws or rejects does not throw', async () => {
    setSpanSink({ dbSpans: DB_DEFAULT, requestLines: () => undefined, jobPass: () => undefined, shutdown: () => { throw new Error('down'); } });
    await expect(shutdownSpanSink(100)).resolves.toBeUndefined();
    setSpanSink({ dbSpans: DB_DEFAULT, requestLines: () => undefined, jobPass: () => undefined, shutdown: () => Promise.reject(new Error('down')) });
    await expect(shutdownSpanSink(100)).resolves.toBeUndefined();
  });
});

describe('#7490 test hygiene, read by the last test of the file', () => {
  it('every provider an earlier test made was shut down by the afterEach hook', () => {
    // Order dependence: this reads the providers made by the tests above it, so it must stay the last test of the file.
    expect(madeProviders.length).toBeGreaterThan(0);
    for (const made of madeProviders) expect(made.shutdown).toHaveBeenCalled();
  });
});
