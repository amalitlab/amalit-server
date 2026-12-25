/**
 * hadron-server#7099 (slice 3c) — the metrics made from the request and job lines and from the process: what is counted
 * (every request, sampled or not), which labels a metric carries (the line's closed list, the outcome as a class),
 * the cardinality bound, the private provider (nothing global), the export-failure warning and the flush on shutdown.
 * Read through a reader the test collects by hand.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { metrics as metricsApi } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MetricReader,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import { redirectLogOutput } from '../log/index.js';
import { createTelemetry } from './otel.js';
import { createMetrics, FailureReportingMetricExporter, METRIC_CARDINALITY_LIMIT, METRIC_EXPORT_INTERVAL_MS, jobOutcomeClass, outcomeClass } from './otelMetrics.js';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { writeRequestLines } from './requestLine.js';
import { jobStep, runJobPass } from './jobLine.js';
import { setSpanSink, shutdownSpanSink } from './spans.js';
import { addRefusedChild, nameWork, newWorkScope, recordDbOperation, runInWorkScope, setWorkOutcome } from './workScope.js';

/** A reader the test collects by hand. */
class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

const undo: Array<() => void> = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (undo.length) undo.pop()!();
  await shutdownSpanSink();
  await Promise.all(stops.splice(0).map((s) => s().catch(() => undefined)));
  vi.restoreAllMocks();
});
const quietLog = () => undo.push(redirectLogOutput(() => undefined, 'info'));

/** Telemetry at `ratio` with a hand-collected metric reader, installed as the sink. */
function telemetryAt(ratio: number) {
  const reader = new TestReader();
  const spans = new InMemorySpanExporter();
  const t = createTelemetry({ ratio, exporter: spans, processor: 'simple', metricReader: reader });
  stops.push(() => t.provider.shutdown(), () => t.metrics.shutdown());
  setSpanSink(t.sink);
  return { ...t, reader, spans };
}

async function collected(reader: MetricReader): Promise<MetricData[]> {
  const { resourceMetrics, errors } = await reader.collect();
  expect(errors).toEqual([]);
  return resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
}
const metric = (all: MetricData[], name: string) => {
  const found = all.find((m) => m.descriptor.name === name);
  expect(found, name).toBeDefined();
  return found!;
};
type Point = { attributes: Record<string, unknown>; value: unknown };
const points = (m: MetricData) => m.dataPoints as unknown as Point[];
const histCount = (p: Point) => (p.value as { count: number }).count;
const histSum = (p: Point) => (p.value as { sum: number }).sum;

const done = { statusCode: 200, writableFinished: true };

/** A closed GraphQL request named `name`, with `ops` database operations and `outcome`. */
function request(name: string, ops = 0, outcome = 'ok', response = done) {
  const scope = newWorkScope('graphql');
  runInWorkScope(scope, () => {
    nameWork(name, 'query');
    for (let i = 0; i < ops; i++) recordDbOperation(1, 1);
    setWorkOutcome(outcome);
  });
  writeRequestLines(scope, response, 'req-7099');
}

describe('#7099 3c request metrics', () => {
  it('every request counts, sampled or not: duration by surface, name and outcome class; db_ops by surface and name', async () => {
    quietLog();
    const t = telemetryAt(0); // no request trace is kept by the ratio
    request('query findNodes', 3);
    request('query findNodes', 1);
    request('mutation createNode', 0, 'FORBIDDEN');
    // #7100: a failed request is kept at any ratio, as its root only; the two fast ok ones are not.
    expect(t.spans.getFinishedSpans().map((s) => s.name)).toEqual(['mutation createNode']);

    const all = await collected(t.reader);
    const duration = metric(all, 'hadron.request.duration');
    expect(duration.descriptor.unit).toBe('ms');
    expect(duration.dataPointType).toBe(DataPointType.HISTOGRAM);
    const byKey = new Map(points(duration).map((p) => [JSON.stringify(p.attributes), p]));
    expect([...byKey.keys()].sort()).toEqual([
      JSON.stringify({ 'hadron.surface': 'graphql', 'hadron.name': 'mutation createNode', 'hadron.outcome_class': 'refused' }),
      JSON.stringify({ 'hadron.surface': 'graphql', 'hadron.name': 'query findNodes', 'hadron.outcome_class': 'ok' }),
    ].sort());
    expect(histCount(byKey.get(JSON.stringify({ 'hadron.surface': 'graphql', 'hadron.name': 'query findNodes', 'hadron.outcome_class': 'ok' }))!)).toBe(2);

    const dbOps = metric(all, 'hadron.request.db_ops');
    const findNodes = points(dbOps).find((p) => p.attributes['hadron.name'] === 'query findNodes')!;
    expect(findNodes.attributes).toEqual({ 'hadron.surface': 'graphql', 'hadron.name': 'query findNodes' });
    expect(histCount(findNodes)).toBe(2);
    expect(histSum(findNodes)).toBe(4);
  });

  it('a request nobody named is `unresolved`; a refused MCP call keeps its server-made name; no outcome code is a label', async () => {
    quietLog();
    const t = telemetryAt(1);
    writeRequestLines(newWorkScope('mcp'), { statusCode: 400, writableFinished: true }, null);
    const mcp = newWorkScope('mcp');
    addRefusedChild(mcp, 'tools/call (unknown tool)', 'tools/call', 'INVALID_PARAMS');
    writeRequestLines(mcp, done, null);

    const duration = metric(await collected(t.reader), 'hadron.request.duration');
    const labels = points(duration).map((p) => p.attributes);
    expect(labels).toContainEqual({ 'hadron.surface': 'mcp', 'hadron.name': 'unresolved', 'hadron.outcome_class': 'refused' });
    expect(labels).toContainEqual({ 'hadron.surface': 'mcp', 'hadron.name': 'tools/call (unknown tool)', 'hadron.outcome_class': 'refused' });
    const seen = JSON.stringify(labels);
    expect(seen).not.toContain('INVALID_PARAMS');
    expect(seen).not.toContain('HTTP_400');
  });

  it('the outcome class', () => {
    expect(outcomeClass('ok', 200)).toBe('ok');
    expect(outcomeClass('ok', 502)).toBe('server_error');
    expect(outcomeClass('CLIENT_CLOSED', 200)).toBe('client_closed');
    expect(outcomeClass('FORBIDDEN', 200)).toBe('refused');
    expect(outcomeClass('BAD_USER_INPUT')).toBe('refused');
    expect(outcomeClass('HTTP_404', 404)).toBe('refused');
    expect(outcomeClass('HTTP_503', 503)).toBe('server_error');
    expect(outcomeClass('HTTP_500')).toBe('server_error');
    expect(outcomeClass('INTERNAL_SERVER_ERROR', 200)).toBe('server_error');
    expect(outcomeClass('ERROR')).toBe('server_error');
    expect(outcomeClass('error')).toBe('server_error');
    expect(outcomeClass('P2002')).toBe('server_error');
    expect(outcomeClass(undefined)).toBe('server_error');
    // Untyped failures are server errors, never refusals (Judy, BLIND P2 at a520bcec).
    for (const code of ['INTERNAL_ERROR', 'TOOL_ERROR', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']) {
      expect(outcomeClass(code, 200), code).toBe('server_error');
    }
    // Typed codes the server chose stay refusals, also those that start with E.
    for (const code of ['NOT_FOUND', 'INVALID_PARAMS', 'SESSION_SUPERSEDED', 'EXPIRED', 'EMAIL_TAKEN', 'rate_limited']) {
      expect(outcomeClass(code, 200), code).toBe('refused');
    }
  });

  it('a job has no refusal: any outcome but ok is a server error', () => {
    expect(jobOutcomeClass('ok')).toBe('ok');
    for (const code of ['FORBIDDEN', 'NOT_FOUND', 'error', 'P2034', 'ECONNRESET', undefined]) expect(jobOutcomeClass(code), String(code)).toBe('server_error');
  });

  it('each instrument keeps at most the cardinality limit of attribute sets; the rest fold into the overflow set', async () => {
    quietLog();
    const t = telemetryAt(0);
    for (let i = 0; i < METRIC_CARDINALITY_LIMIT + 50; i++) request(`query field${i}`);
    const duration = metric(await collected(t.reader), 'hadron.request.duration');
    expect(points(duration).length).toBeLessThanOrEqual(METRIC_CARDINALITY_LIMIT);
    const overflow = points(duration).filter((p) => p.attributes['otel.metric.overflow'] === true);
    expect(overflow).toHaveLength(1);
    expect(overflow[0].attributes).toEqual({ 'otel.metric.overflow': true });
  });
});

describe('#7099 3c the cardinality view', () => {
  it('the limit is the provider\'s own view, not the SDK default: a small limit folds the rest into overflow (Joost, LOCAL F1)', async () => {
    const reader = new TestReader();
    const m = createMetrics({ resource: resourceFromAttributes({}), reader, cardinalityLimit: 10 });
    stops.push(() => m.shutdown());
    for (let i = 0; i < 25; i++) m.recorder.request({ surface: 'graphql', name: `query field${i}`, outcome: 'ok', status: 200, duration_ms: 1, db_ops: 0 });
    const duration = metric(await collected(reader), 'hadron.request.duration');
    expect(points(duration)).toHaveLength(10);
    expect(points(duration).filter((p) => p.attributes['otel.metric.overflow'] === true)).toHaveLength(1);
  });
});

describe('#7099 3c job metrics', () => {
  it('a pass and each step: duration by job (and step) and outcome class', async () => {
    quietLog();
    const t = telemetryAt(0);
    await runJobPass('mk-job', async () => {
      await jobStep('first', async () => undefined);
      await jobStep('second', async () => { throw Object.assign(new Error('mk7099jobmessage'), { code: 'P2034' }); }).catch(() => undefined);
      // A typed code is a refusal on a request, but a job has no refusal.
      await jobStep('third', async () => { throw Object.assign(new Error('mk7099jobmessage'), { code: 'NOT_FOUND' }); }).catch(() => undefined);
    });
    const all = await collected(t.reader);
    const pass = metric(all, 'hadron.job.pass.duration');
    expect(points(pass).map((p) => p.attributes)).toEqual([{ 'hadron.job': 'mk-job', 'hadron.outcome_class': 'ok' }]);
    const steps = metric(all, 'hadron.job.step.duration');
    expect(points(steps).map((p) => p.attributes)).toEqual(expect.arrayContaining([
      { 'hadron.job': 'mk-job', 'hadron.step': 'first', 'hadron.outcome_class': 'ok' },
      { 'hadron.job': 'mk-job', 'hadron.step': 'second', 'hadron.outcome_class': 'server_error' },
      { 'hadron.job': 'mk-job', 'hadron.step': 'third', 'hadron.outcome_class': 'server_error' },
    ]));
    expect(points(steps)).toHaveLength(3);
    expect(JSON.stringify(all)).not.toContain('mk7099jobmessage');
  });

  it('a pass whose body throws a typed code is a server error, not a refusal (#7939)', async () => {
    quietLog();
    const t = telemetryAt(0);
    // `runJobPass` rethrows the body's error: catch it before the metric is read.
    await expect(runJobPass('mk-job', async () => {
      throw Object.assign(new Error('mk7939jobmessage'), { code: 'NOT_FOUND' });
    })).rejects.toThrow('mk7939jobmessage');
    const all = await collected(t.reader);
    const pass = metric(all, 'hadron.job.pass.duration');
    expect(points(pass).map((p) => p.attributes)).toEqual([{ 'hadron.job': 'mk-job', 'hadron.outcome_class': 'server_error' }]);
    expect(JSON.stringify(all)).not.toContain('mk7939jobmessage');
  });
});

describe('#7099 3c process metrics', () => {
  it('CPU by mode, event-loop delay and utilisation, memory; no other attribute', async () => {
    const t = telemetryAt(0);
    const all = await collected(t.reader);
    const cpu = metric(all, 'process.cpu.time');
    expect(cpu.descriptor.unit).toBe('s');
    expect(points(cpu).map((p) => p.attributes).sort((a, b) => String(a['cpu.mode']).localeCompare(String(b['cpu.mode'])))).toEqual([{ 'cpu.mode': 'system' }, { 'cpu.mode': 'user' }]);
    for (const name of ['nodejs.eventloop.delay.p50', 'nodejs.eventloop.delay.p99', 'nodejs.eventloop.delay.max', 'nodejs.eventloop.utilization', 'process.memory.usage', 'hadron.process.heap.used', 'hadron.process.heap.total']) {
      const m = metric(all, name);
      expect(points(m), name).toHaveLength(1);
      expect(points(m)[0].attributes, name).toEqual({});
      expect(typeof points(m)[0].value, name).toBe('number');
    }
    expect(points(metric(all, 'process.memory.usage'))[0].value as number).toBeGreaterThan(0);
  });
});

describe('#7099 3c nothing global', () => {
  it('the meter provider is private: the global API provider is not ours and records nothing into our reader', async () => {
    quietLog();
    // The API sets a global provider once per process, so start from none: what holds after telemetry starts is ours to judge.
    metricsApi.disable();
    undo.push(() => metricsApi.disable());
    const noop = metricsApi.getMeterProvider();
    const t = telemetryAt(1);
    expect(metricsApi.getMeterProvider()).not.toBe(t.metrics.provider);
    expect(metricsApi.getMeterProvider()).toBe(noop);
    metricsApi.getMeter('mk7099lib').createCounter('mk7099.counter').add(1);
    request('query findNodes');
    const all = await collected(t.reader);
    expect(all.map((m) => m.descriptor.name)).not.toContain('mk7099.counter');
  });
});

describe('#7099 3c export', () => {
  it('the default reader exports every 60 s (Judy, BLIND P3 at a520bcec)', async () => {
    expect(METRIC_EXPORT_INTERVAL_MS).toBe(60_000);
    quietLog();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    undo.push(() => vi.useRealTimers());
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const t = createTelemetry({ ratio: 0, exporter: new InMemorySpanExporter(), processor: 'simple', metricExporter: exporter });
    stops.push(() => t.provider.shutdown(), () => t.metrics.shutdown());
    setSpanSink(t.sink);
    request('query findNodes');
    await vi.advanceTimersByTimeAsync(59_000);
    expect(exporter.getMetrics()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(exporter.getMetrics()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(exporter.getMetrics()).toHaveLength(2);
  });

  it('the server shutdown flushes what is held', async () => {
    quietLog();
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const t = createTelemetry({ ratio: 0, exporter: new InMemorySpanExporter(), processor: 'simple', metricExporter: exporter });
    stops.push(() => t.provider.shutdown());
    setSpanSink(t.sink);
    request('query findNodes');
    expect(exporter.getMetrics()).toEqual([]); // nothing before the minute
    await shutdownSpanSink();
    const names = exporter.getMetrics().flatMap((rm: ResourceMetrics) => rm.scopeMetrics.flatMap((s) => s.metrics.map((m) => m.descriptor.name)));
    expect(names).toContain('hadron.request.duration');
  });

  it('a failed metric export leaves one rate-limited warning with the error name only; shutdown reports what the interval held back (#7857)', async () => {
    const lines: string[] = [];
    undo.push(redirectLogOutput((line) => lines.push(line), 'info'));
    let now = 1_000_000;
    const failing: PushMetricExporter = {
      export: (_m, cb) => cb({ code: 1, error: Object.assign(new Error('mk7099 https://otlp.example secret-header'), { name: 'ConnectTimeoutError' }) }),
      forceFlush: async () => undefined,
      shutdown: async () => undefined,
    };
    const wrapped = new FailureReportingMetricExporter(failing, () => now);
    const results: number[] = [];
    const empty = { resource: undefined, scopeMetrics: [] } as unknown as ResourceMetrics;
    wrapped.export(empty, (r) => results.push(r.code));
    wrapped.export(empty, (r) => results.push(r.code));
    now += 61_000;
    wrapped.export(empty, (r) => results.push(r.code));
    expect(results).toEqual([1, 1, 1]);
    const warnings = lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'telemetry.export_failed');
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({ level: 'warn', signal: 'metrics', error: 'ConnectTimeoutError', failedExports: 1 });
    expect(warnings[1]).toMatchObject({ signal: 'metrics', failedExports: 2 });
    // Inside the interval the next failure is held back; shutdown reports it whatever the clock says.
    wrapped.export(empty, (r) => results.push(r.code));
    expect(lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'telemetry.export_failed')).toHaveLength(2);
    await wrapped.shutdown();
    const after = lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'telemetry.export_failed');
    expect(after).toHaveLength(3);
    expect(after[2]).toMatchObject({ signal: 'metrics', failedExports: 1 });
    expect(lines.join('')).not.toContain('mk7099');
    expect(lines.join('')).not.toContain('otlp.example');
  });

  it('shutdown reaches the wrapped metric exporter even when reporting the held-back failures throws (#7939, Judy, BLIND F1 at f40f8ebc)', async () => {
    undo.push(redirectLogOutput(() => undefined, 'info'));
    let clockThrows = false;
    const inner = {
      export: (_m: unknown, cb: (r: { code: number; error?: unknown }) => void) => cb({ code: 1, error: new Error('x') }),
      forceFlush: async () => undefined,
      shutdown: vi.fn(async () => undefined),
    } as unknown as PushMetricExporter;
    const exporter = new FailureReportingMetricExporter(inner, () => { if (clockThrows) throw new Error('clock'); return 0; });
    const empty = { resource: undefined, scopeMetrics: [] } as unknown as ResourceMetrics;
    exporter.export(empty, () => undefined); // warned
    exporter.export(empty, () => undefined); // held back: one failure pending
    clockThrows = true;
    await expect(exporter.shutdown()).resolves.toBeUndefined();
    expect(inner.shutdown).toHaveBeenCalledTimes(1);
  });

  it('the failure wrapper forwards the inner exporter\'s aggregation choice only when it has one', () => {
    const base: PushMetricExporter = { export: (_m, cb) => cb({ code: 0 }), forceFlush: async () => undefined, shutdown: async () => undefined };
    expect(new FailureReportingMetricExporter(base).selectAggregation).toBeUndefined();
    const choice = { type: 0 } as unknown as ReturnType<NonNullable<PushMetricExporter['selectAggregation']>>;
    const withChoice: PushMetricExporter = { ...base, selectAggregation: () => choice };
    expect(new FailureReportingMetricExporter(withChoice).selectAggregation?.(0 as never)).toBe(choice);
  });

  it('a recorder that throws loses the metrics only: the request span is still made', async () => {
    quietLog();
    const t = telemetryAt(1);
    vi.spyOn(t.metrics.recorder, 'request').mockImplementation(() => { throw new Error('mk7099recorder'); });
    request('query findNodes');
    expect(t.spans.getFinishedSpans().map((s) => s.name)).toEqual(['query findNodes']);
  });
});

describe('#7100 gate amendment: a pass without work is counted, not written (Judy, BLIND F2 at e360cf5d)', () => {
  const passCounts = async (reader: MetricReader, job: string) => Object.fromEntries(points(metric(await collected(reader), 'hadron.job.pass.duration'))
    .filter((p) => p.attributes['hadron.job'] === job).map((p) => [p.attributes['hadron.outcome_class'], histCount(p)]));

  it('an empty pass writes no line and no span but is counted; a pass with work, a failing pass and a failed step write both', async () => {
    const t = telemetryAt(0);
    const lines: Array<Record<string, unknown>> = [];
    undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
    const didWork = (n: number) => n > 0;
    await runJobPass('mk-quiet', () => 0, { didWork });
    expect(lines).toEqual([]);
    expect(t.spans.getFinishedSpans()).toEqual([]);
    await runJobPass('mk-quiet', () => 3, { didWork });
    await expect(runJobPass('mk-quiet', () => { throw Object.assign(new Error('x'), { code: 'P2028' }); }, { didWork })).rejects.toThrow('x');
    await runJobPass('mk-quiet', async () => { await jobStep('leg', () => { throw new Error('leg'); }).catch(() => undefined); return 0; }, { didWork });
    expect(lines.map((l) => [l.event, l.outcome, l.failed_steps])).toEqual([['job.pass', 'ok', 0], ['job.pass', 'P2028', 0], ['job.pass', 'ok', 1]]);
    expect(t.spans.getFinishedSpans().filter((s) => s.name === 'mk-quiet')).toHaveLength(3);
    // All four passes are counted, the quiet one with them.
    expect(await passCounts(t.reader, 'mk-quiet')).toEqual({ ok: 3, server_error: 1 });
  });

  it('a pass whose lock another instance holds is lock_held, never ok: counted in its own class, written only if it did work', async () => {
    const t = telemetryAt(0);
    const lines: Array<Record<string, unknown>> = [];
    undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
    const options = { didWork: (r: { ran: boolean }) => r.ran, lockHeld: (r: { ran: boolean }) => !r.ran };
    await runJobPass('mk-lock', () => ({ ran: false }), options);
    expect(lines).toEqual([]);
    // Written anyway when the loop says it did work: the outcome is still lock_held.
    await runJobPass('mk-lock', () => ({ ran: false }), { lockHeld: options.lockHeld });
    await runJobPass('mk-lock', () => ({ ran: true }), options);
    expect(lines.map((l) => l.outcome)).toEqual(['lock_held', 'ok']);
    expect(t.spans.getFinishedSpans().filter((s) => s.name === 'mk-lock')).toHaveLength(2);
    expect(await passCounts(t.reader, 'mk-lock')).toEqual({ lock_held: 2, ok: 1 });
    expect(jobOutcomeClass('lock_held')).toBe('lock_held');
  });

  it('a predicate that throws leaves the pass written; a pass with no options is always written', async () => {
    telemetryAt(0);
    const lines: Array<Record<string, unknown>> = [];
    undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
    await expect(runJobPass('mk-judge', () => 1, { didWork: () => { throw new Error('judge'); } })).resolves.toBe(1);
    await runJobPass('mk-judge', () => 0);
    expect(lines.map((l) => l.job)).toEqual(['mk-judge', 'mk-judge']);
  });
});
