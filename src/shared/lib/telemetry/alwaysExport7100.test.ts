/**
 * hadron-server#7100 (Scope 1, by the sampler route of the gate amendment): a slow or failed request is exported at any
 * ratio, as its root span only; a root the ratio keeps anyway keeps its database spans; a fast `ok` request is started as
 * before, with no mark and no attributes when unsampled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SamplingDecision, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { ALWAYS_EXPORT_KEY, AmalitRootSampler, alwaysExported, createTelemetry, REQUEST_SPAN_FIELDS, type AlwaysExportMark } from './otel.js';
import { DEFAULT_SLOW_REQUEST_MS } from './requestLine.js';
import { emitRequestSpans, setSpanSink, shutdownSpanSink, type RequestLineRecord } from './spans.js';
import { newWorkScope } from './workScope.js';

class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

const providers: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  await shutdownSpanSink();
  await Promise.all(providers.splice(0).map((p) => p.shutdown().catch(() => undefined)));
  vi.restoreAllMocks();
});

function telemetryAt(ratio: number) {
  const exporter = new InMemorySpanExporter();
  const t = createTelemetry({ ratio, exporter, processor: 'simple', dbSpans: { minMs: 0, max: 100 }, metricReader: new TestReader() });
  providers.push(t.provider, t.metrics);
  setSpanSink(t.sink);
  return exporter;
}

const ALLOWED_KEYS = [...REQUEST_SPAN_FIELDS.map((f) => `hadron.${f}`), 'hadron.db_spans_dropped'];
const SLOW_MS = DEFAULT_SLOW_REQUEST_MS + 500;

/** One closed request, named `name`, with two database operations kept for spans. */
function request(name: string, outcome: string, durationMs: number): RequestLineRecord {
  const scope = newWorkScope('graphql');
  const startedAt = performance.now() - durationMs;
  scope.dbSpans = [
    { model: 'User', operation: 'findUnique', startedAt, ms: 3, failed: false },
    { model: 'Node', operation: 'findMany', startedAt: startedAt + 4, ms: 2, failed: outcome !== 'ok' },
  ];
  return {
    fields: {
      event: 'request', surface: 'graphql', name, op_type: 'query', caller: 'user_key', session: 'none', outcome,
      status: 200, duration_ms: durationMs, db_ops: 2, db_ms: 5, db_rows: 1, requestId: 'req-7100',
    },
    startedAt,
    endedAt: startedAt + durationMs,
    dbScopes: [scope],
  };
}

const roots = (exporter: InMemorySpanExporter) => exporter.getFinishedSpans().filter((s) => !s.parentSpanContext);
const childrenOf = (exporter: InMemorySpanExporter, root: ReadableSpan) =>
  exporter.getFinishedSpans().filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId);

/** A root kept only because it was slow or failed: the root alone, #7099's closed attributes, no events. */
function expectRootOnly(exporter: InMemorySpanExporter, root: ReadableSpan) {
  expect(childrenOf(exporter, root)).toEqual([]);
  expect(root.events).toEqual([]);
  expect(root.parentSpanContext).toBeUndefined();
  expect(root.kind).toBe(SpanKind.SERVER);
  for (const key of Object.keys(root.attributes)) expect(ALLOWED_KEYS).toContain(key);
  expect(root.attributes['hadron.db_spans_dropped']).toBe(2);
}

describe('#7100 slow and failed requests are exported at any ratio', () => {
  it('at ratio 0: the slow and the failed request leave as roots only; the fast ok one does not leave', () => {
    const exporter = telemetryAt(0);
    emitRequestSpans([request('query slow', 'ok', SLOW_MS), request('query failed', 'NOT_FOUND', 5), request('query fast', 'ok', 5)]);
    const kept = roots(exporter);
    expect(kept.map((s) => s.name).sort()).toEqual(['query failed', 'query slow']);
    const slow = kept.find((s) => s.name === 'query slow')!;
    const failed = kept.find((s) => s.name === 'query failed')!;
    expect(slow.status).toEqual({ code: SpanStatusCode.OK });
    expect(failed.status).toEqual({ code: SpanStatusCode.ERROR, message: 'NOT_FOUND' });
    expectRootOnly(exporter, slow);
    expectRootOnly(exporter, failed);
    expect(exporter.getFinishedSpans()).toHaveLength(2);
    // The sampled flag is set: the backend receives an ordinary sampled span.
    for (const s of kept) expect(s.spanContext().traceFlags & 1).toBe(1);
  });

  it('at ratio 0.02: every slow and every failed request leaves; a root the ratio did not keep has no children', () => {
    const exporter = telemetryAt(0.02);
    const records = Array.from({ length: 200 }, (_, i) => request(`query r${i}`, i % 2 ? 'FORBIDDEN' : 'ok', i % 2 ? 5 : SLOW_MS));
    emitRequestSpans(records);
    const kept = roots(exporter);
    expect(kept).toHaveLength(200);
    // A root with children is one the ratio kept on its own (about 2 %); every other is the root alone.
    const withChildren = kept.filter((r) => childrenOf(exporter, r).length > 0);
    // Probabilistic (#8039, F9): trace ids are random, so how many of 200 roots the 2 % ratio keeps is Binomial(200, 0.02),
    // mean 4. 30 or more has a probability of about 1.6e-17; the bound only guards against the ratio keeping every root.
    expect(withChildren.length).toBeLessThan(30);
    for (const root of kept.filter((r) => !withChildren.includes(r))) expectRootOnly(exporter, root);
    for (const root of withChildren) expect(childrenOf(exporter, root)).toHaveLength(2);
  });

  it('at ratio 1: every request leaves with its database spans, as before', () => {
    const exporter = telemetryAt(1);
    emitRequestSpans([request('query slow', 'ok', SLOW_MS), request('query failed', 'NOT_FOUND', 5), request('query fast', 'ok', 5)]);
    const kept = roots(exporter);
    expect(kept).toHaveLength(3);
    for (const root of kept) {
      expect(childrenOf(exporter, root).map((s) => s.name).sort()).toEqual(['db Node.findMany', 'db User.findUnique']);
      expect(root.attributes['hadron.db_spans_dropped']).toBe(0);
    }
  });

  it('a fast ok request reaches the sampler with no mark and records nothing when unsampled; a failed one carries the mark', () => {
    // #8039 (F9): watch what the sampler is asked, not how the sink builds the context.
    const exporter = telemetryAt(0);
    const shouldSample = vi.spyOn(AmalitRootSampler.prototype, 'shouldSample');
    emitRequestSpans([request('query fast', 'ok', 5)]);
    expect(shouldSample).toHaveBeenCalledOnce();
    expect(shouldSample.mock.calls[0][0].getValue(ALWAYS_EXPORT_KEY)).toBeUndefined();
    expect(shouldSample.mock.results[0].value).toMatchObject({ decision: SamplingDecision.NOT_RECORD });
    expect(exporter.getFinishedSpans()).toEqual([]);
    emitRequestSpans([request('query failed', 'NOT_FOUND', 5)]);
    expect(shouldSample).toHaveBeenCalledTimes(2);
    expect(shouldSample.mock.calls[1][0].getValue(ALWAYS_EXPORT_KEY)).toEqual({ forced: true });
    expect(roots(exporter).map((s) => s.name)).toEqual(['query failed']);
  });

  it('the threshold is the request line\'s: over AMALIT_SLOW_REQUEST_MS, not at it; any outcome but ok is failed', () => {
    expect(alwaysExported({ outcome: 'ok', duration_ms: DEFAULT_SLOW_REQUEST_MS })).toBe(false);
    expect(alwaysExported({ outcome: 'ok', duration_ms: DEFAULT_SLOW_REQUEST_MS + 0.1 })).toBe(true);
    expect(alwaysExported({ outcome: 'CLIENT_CLOSED', duration_ms: 1 })).toBe(true);
    expect(alwaysExported({ outcome: 'ok', duration_ms: 1 })).toBe(false);
  });
});

describe('#7100 the root sampler', () => {
  // The ratio sampler XORs the id's four 32-bit words: this one accumulates to 0xffffffff, dropped by any ratio below 1.
  const traceId = `${'f'.repeat(8)}${'0'.repeat(24)}`;
  const decide = (ratio: number, mark?: AlwaysExportMark) => {
    const context = mark ? ROOT_CONTEXT.setValue(ALWAYS_EXPORT_KEY, mark) : ROOT_CONTEXT;
    return new AmalitRootSampler(ratio).shouldSample(context, traceId, 'q', SpanKind.SERVER, {}, []).decision;
  };

  it('keeps a marked root the ratio drops, and says so in the mark; adds no attribute', () => {
    const mark = { forced: false };
    const result = new AmalitRootSampler(0).shouldSample(ROOT_CONTEXT.setValue(ALWAYS_EXPORT_KEY, mark), traceId, 'q', SpanKind.SERVER, {}, []);
    expect(result).toEqual({ decision: SamplingDecision.RECORD_AND_SAMPLED });
    expect(mark.forced).toBe(true);
  });

  it('leaves the mark unforced when the ratio keeps the root anyway, and drops an unmarked root as before', () => {
    const mark = { forced: false };
    expect(decide(1, mark)).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(mark.forced).toBe(false);
    expect(decide(0)).toBe(SamplingDecision.NOT_RECORD);
    expect(decide(0.02)).toBe(SamplingDecision.NOT_RECORD);
  });
});
