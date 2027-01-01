/**
 * hadron-server#7100 (Scope 5): opt-in Prisma engine tracing. The switch, its refusal without echo, and on a REAL engine
 * span: the engine reports the statement text, and no exported span carries it or any attribute outside #7099's list.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import { redirectLogOutput } from '../log/index.js';
import { runJobPass } from './jobLine.js';
import { createTelemetry } from './otel.js';
import { EngineTracingHelper, engineSpanLabel, installPrismaEngineTracing, PRISMA_TRACING_GLOBAL, readPrismaEngineTracing } from './prismaEngine.js';
import { setSpanSink, shutdownSpanSink } from './spans.js';

class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

const undo: Array<() => unknown> = [];
afterEach(async () => {
  while (undo.length) await undo.pop()!();
  await shutdownSpanSink();
  vi.restoreAllMocks();
});

describe('#7100 AMALIT_TRACE_PRISMA_ENGINE', () => {
  it('is off unless "on"; the former name is read; anything else refuses without the value', () => {
    expect(readPrismaEngineTracing({})).toBe(false);
    expect(readPrismaEngineTracing({ AMALIT_TRACE_PRISMA_ENGINE: '' })).toBe(false);
    expect(readPrismaEngineTracing({ AMALIT_TRACE_PRISMA_ENGINE: ' OFF ' })).toBe(false);
    expect(readPrismaEngineTracing({ AMALIT_TRACE_PRISMA_ENGINE: 'On' })).toBe(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(readPrismaEngineTracing({ HADRON_TRACE_PRISMA_ENGINE: 'on' })).toBe(true);
    for (const value of ['true', '1', 'yes', 'mk7100engine']) {
      expect(() => readPrismaEngineTracing({ AMALIT_TRACE_PRISMA_ENGINE: value })).toThrow(/AMALIT_TRACE_PRISMA_ENGINE must be/);
      try { readPrismaEngineTracing({ AMALIT_TRACE_PRISMA_ENGINE: value }); } catch (err) { expect((err as Error).message).not.toContain(value); }
    }
  });

  it('the helper goes where the installed client reads it: its own major version', () => {
    expect(PRISMA_TRACING_GLOBAL).toBe(`V${Prisma.prismaVersion.client.split('.')[0]}_PRISMA_INSTRUMENTATION`);
  });

  it('labels engine spans from a closed list only', () => {
    expect(engineSpanLabel('prisma:engine:db_query')).toBe('engine.db_query');
    expect(engineSpanLabel('prisma:engine:query')).toBe('engine.query');
    expect(engineSpanLabel('prisma:engine:SELECT 1')).toBe('engine.other');
    expect(engineSpanLabel('prisma:client:operation')).toBe('engine.other');
    expect(engineSpanLabel(undefined)).toBe('engine.other');
  });
});

describe('#7100 a real engine span leaves with no statement text', () => {
  it('the engine reports db.query.text; the exported spans carry only the fixed label', async () => {
    undo.push(redirectLogOutput(() => undefined, 'info'));
    const exporter = new InMemorySpanExporter();
    const telemetry = createTelemetry({ ratio: 0, exporter, processor: 'simple', dbSpans: { minMs: 0, max: 1000 }, metricReader: new TestReader() });
    setSpanSink(telemetry.sink);
    undo.push(() => telemetry.metrics.shutdown(), () => telemetry.provider.shutdown());

    // Installed before the client below starts its engine, as instrument.ts does before the server's client starts.
    undo.push(installPrismaEngineTracing());
    const reported: Array<Record<string, unknown>> = [];
    const dispatch = EngineTracingHelper.prototype.dispatchEngineSpans;
    vi.spyOn(EngineTracingHelper.prototype, 'dispatchEngineSpans').mockImplementation(function (this: EngineTracingHelper, spans: unknown) {
      reported.push(...(spans as Array<Record<string, unknown>>));
      return dispatch.call(this, spans);
    });
    const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    undo.push(() => client.$disconnect());
    const marker = 'mk7100engine';

    await runJobPass('t7100-engine', () => client.user.findMany({ where: { githubUsername: marker }, take: 1 }));

    // The engine did report the statement: the filter below is what keeps it in.
    const statements = reported.flatMap((s) => Object.entries((s.attributes ?? {}) as Record<string, unknown>))
      .filter(([k]) => k === 'db.query.text' || k === 'db.statement');
    expect(statements.length).toBeGreaterThan(0);
    expect(JSON.stringify(statements)).toMatch(/SELECT/i);

    const engine = exporter.getFinishedSpans().filter((s) => s.name.startsWith('db engine.'));
    expect(engine.length).toBeGreaterThan(0);
    expect(engine.map((s) => s.name)).toContain('db engine.db_query');
    for (const span of engine) {
      expect(span.attributes).toEqual({ 'hadron.operation': span.name.slice(3) });
      expect(span.events).toEqual([]);
      expect(span.links).toEqual([]);
    }
    const everything = JSON.stringify(exporter.getFinishedSpans().map((s) => [s.name, s.attributes, s.status, s.events]));
    expect(everything).not.toMatch(/SELECT|"users"|db\.query|db\.statement|db\.system|db\.collection|mk7100/i);
    // An engine span is not an operation: the pass (whose client is not the counting one) counted none.
    const pass = exporter.getFinishedSpans().find((s) => s.name === 't7100-engine')!;
    expect(pass.attributes['hadron.db_ops']).toBe(0);
    expect(pass.attributes['hadron.db_spans_dropped']).toBe(0);
  });
});

describe('#7100 the helper changes no result of the real client (Judy, BLIND F1 at e360cf5d)', () => {
  it('runInChildSpan is Prisma\'s own no-op: the callback, called with no arguments; its value, promise or throw passed through', async () => {
    const helper = new EngineTracingHelper();
    const seen: unknown[][] = [];
    expect(helper.runInChildSpan('serialize', (...args: unknown[]) => { seen.push(args); return 7; })).toBe(7);
    await expect(helper.runInChildSpan({ name: 'transaction' }, async () => 'later')).resolves.toBe('later');
    const boom = new Error('boom');
    expect(() => helper.runInChildSpan('connect', () => { throw boom; })).toThrow(boom);
    expect(seen).toEqual([[]]);
  });

  it('transactions (interactive and batch), raw statements and a failing statement answer alike with it on and off', async () => {
    undo.push(redirectLogOutput(() => undefined, 'info'));
    const exporter = new InMemorySpanExporter();
    const telemetry = createTelemetry({ ratio: 0, exporter, processor: 'simple', dbSpans: { minMs: 0, max: 1000 }, metricReader: new TestReader() });
    setSpanSink(telemetry.sink);
    undo.push(() => telemetry.metrics.shutdown(), () => telemetry.provider.shutdown());
    const dispatched = vi.spyOn(EngineTracingHelper.prototype, 'dispatchEngineSpans');

    const run = async () => {
      const client = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
      try {
        const out: unknown[] = [];
        await runJobPass('t7100-engine-shapes', async () => {
          out.push(await client.$transaction(async (tx) => [await tx.user.count({ where: { githubUsername: 'mk7100none' } }), await tx.$queryRaw<Array<{ n: number }>>`SELECT 2::int AS n`]));
          out.push(await client.$transaction([client.user.count({ where: { githubUsername: 'mk7100none' } }), client.$queryRaw<Array<{ n: number }>>`SELECT 3::int AS n`]));
          out.push(await client.$executeRaw`SELECT 1`);
          out.push(await client.$queryRawUnsafe('SELECT 1/0').then(() => 'no error', (e: { code?: string; constructor: { name: string } }) => [e.constructor.name, e.code]));
          out.push(await client.$transaction(async (tx) => { await tx.$queryRaw`SELECT 1`; throw new Error('rolled back'); }).then(() => 'no error', (e: Error) => e.message));
        });
        return out;
      } finally {
        await client.$disconnect();
      }
    };

    const off = await run();
    expect(dispatched).not.toHaveBeenCalled();
    undo.push(installPrismaEngineTracing());
    const on = await run();
    expect(on).toEqual(off);
    expect(off[3]).toEqual(['PrismaClientKnownRequestError', 'P2010']);
    expect(off[4]).toBe('rolled back');
    // The engine did trace these statements, and none of their text left.
    expect(dispatched).toHaveBeenCalled();
    const everything = JSON.stringify(exporter.getFinishedSpans().map((s) => [s.name, s.attributes, s.status, s.events]));
    expect(exporter.getFinishedSpans().some((s) => s.name.startsWith('db engine.'))).toBe(true);
    expect(everything).not.toMatch(/SELECT|1\/0|division|db\.query|db\.statement|mk7100/i);
  });
});
