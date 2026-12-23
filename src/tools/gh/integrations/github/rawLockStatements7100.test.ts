/**
 * hadron-server#7100 (Scope 3): the statements of the three advisory-lock helpers that open their own `pg` client count
 * in the enclosing scope's `db_ops`, and when sampled are database spans named by a fixed label only: never their SQL,
 * a lock key or a memory id. Run against the test database, as the helpers' own tests are.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { generateId } from '../../../../shared/lib/id.js';
import { redirectLogOutput } from '../../../../shared/lib/log/index.js';
import { sweepLockKey, withSweepLock } from '../../../../shared/lib/sweepLock.js';
import { runJobPass } from '../../../../shared/lib/telemetry/jobLine.js';
import { createTelemetry } from '../../../../shared/lib/telemetry/otel.js';
import { setSpanSink, shutdownSpanSink } from '../../../../shared/lib/telemetry/spans.js';
import { mirrorCheckoutLockKey, withMirrorCheckoutLock } from './mirrorCheckoutLock.js';
import { acquireSyncRunLock, syncRunLockKey } from './syncRunLock.js';

class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

const undo: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (undo.length) await undo.pop()!();
  await shutdownSpanSink();
});

/** Telemetry that keeps every database operation (no minimum), and the `job.pass` lines written. */
function observe() {
  const exporter = new InMemorySpanExporter();
  const telemetry = createTelemetry({ ratio: 0, exporter, processor: 'simple', dbSpans: { minMs: 0, max: 100 }, metricReader: new TestReader() });
  setSpanSink(telemetry.sink);
  undo.push(() => telemetry.metrics.shutdown(), () => telemetry.provider.shutdown());
  const lines: Array<Record<string, unknown>> = [];
  undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
  return { exporter, lines };
}

/** The database spans of a pass, and every string a span carries: its name, its attributes and its status. */
function dbSpans(exporter: InMemorySpanExporter): ReadableSpan[] {
  return exporter.getFinishedSpans().filter((s) => s.name.startsWith('db '));
}
function everyString(spans: readonly ReadableSpan[]): string[] {
  return spans.flatMap((s) => [s.name, s.status.message ?? '', ...Object.keys(s.attributes), ...Object.values(s.attributes).map(String)]);
}

describe('#7100 raw pg lock statements are counted and labelled', () => {
  it('withSweepLock: sweepLock.lock and sweepLock.unlock, in db_ops, with no key', async () => {
    const { exporter, lines } = observe();
    const name = `t7100-${generateId()}`;
    const result = await runJobPass('t7100-sweep', () => withSweepLock(name, async () => 'done'));
    expect(result).toEqual({ ran: true, value: 'done' });
    const line = lines.find((l) => l.event === 'job.pass')!;
    expect(line.db_ops).toBe(2);
    const spans = dbSpans(exporter);
    expect(spans.map((s) => s.name)).toEqual(['db sweepLock.lock', 'db sweepLock.unlock']);
    for (const span of spans) expect(span.attributes).toEqual({ 'hadron.operation': span.name.slice(3) });
    const strings = everyString(spans).join('\n');
    expect(strings).not.toContain(sweepLockKey(name));
    expect(strings).not.toContain(name);
    expect(strings).not.toMatch(/advisory|select/i);
  });

  it('withMirrorCheckoutLock with the encryption fence: every statement by its label, with no key or memory id', async () => {
    const { exporter, lines } = observe();
    const memoryId = generateId();
    await runJobPass('t7100-mirror', () => withMirrorCheckoutLock(memoryId, async () => undefined, { fenceEncryption: true }));
    const line = lines.find((l) => l.event === 'job.pass')!;
    expect(line.db_ops).toBe(5);
    const spans = dbSpans(exporter);
    expect(spans.map((s) => s.name)).toEqual([
      'db mirrorCheckoutLock.lock', 'db mirrorCheckoutLock.begin', 'db mirrorCheckoutLock.fence',
      'db mirrorCheckoutLock.commit', 'db mirrorCheckoutLock.unlock',
    ]);
    for (const span of spans) expect(Object.keys(span.attributes)).toEqual(['hadron.operation']);
    const strings = everyString(spans).join('\n');
    expect(strings).not.toContain(memoryId);
    expect(strings).not.toContain(mirrorCheckoutLockKey(memoryId));
    expect(strings).not.toMatch(/advisory|memories|select/i);
  });

  it('acquireSyncRunLock: syncRunLock.lock and syncRunLock.unlock, with no memory id', async () => {
    const { exporter, lines } = observe();
    const memoryId = generateId();
    await runJobPass('t7100-sync', async () => {
      const release = await acquireSyncRunLock(memoryId);
      await release();
    });
    expect(lines.find((l) => l.event === 'job.pass')!.db_ops).toBe(2);
    const spans = dbSpans(exporter);
    expect(spans.map((s) => s.name)).toEqual(['db syncRunLock.lock', 'db syncRunLock.unlock']);
    const strings = everyString(spans).join('\n');
    expect(strings).not.toContain(memoryId);
    expect(strings).not.toContain(syncRunLockKey(memoryId));
  });

  it('outside a scope, with no detail lines, a statement is only run: nothing counted, no span', async () => {
    const { exporter } = observe();
    expect(await withSweepLock(`t7100-${generateId()}`, async () => 1)).toEqual({ ran: true, value: 1 });
    expect(dbSpans(exporter)).toHaveLength(0);
  });
});
