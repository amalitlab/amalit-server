/**
 * amalit-server#8230 (rename step 6, gate items 3 and 5): the names the running server reports are `amalit-server`:
 * the log `service` field, the OpenTelemetry `service.name` and instrumentation scope (tracer and meter), the Sentry
 * `service` tag and the scrubber check that keeps it, the NATS client name and the default port file. They come from one
 * constant, `SERVICE_NAME` (`serviceName.ts`), so the Sentry tag and the scrubber that keeps it cannot drift apart
 * (the gate's "change together"). Nothing but the names changes.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ErrorEvent } from '@sentry/node';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import { log, redirectLogOutput } from './log/index.js';
import { scrubSentryEvent } from './sentryScrubber.js';
import { DEFAULT_PORT_FILE } from './portFile.js';
import { createTelemetry, TRACER_NAME } from './telemetry/otel.js';
import { METER_NAME } from './telemetry/otelMetrics.js';
import { setSpanSink, shutdownSpanSink } from './telemetry/spans.js';
import { writeRequestLines } from './telemetry/requestLine.js';
import { nameWork, newWorkScope, runInWorkScope, setWorkOutcome } from './telemetry/workScope.js';

const undo: Array<() => void> = [];
const providers: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  while (undo.length) undo.pop()!();
  await shutdownSpanSink();
  await Promise.all(providers.splice(0).map((p) => p.shutdown().catch(() => undefined)));
});

class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

describe('#8230 the names the server reports', () => {
  it('a log line carries service amalit-server', () => {
    const lines: Record<string, unknown>[] = [];
    undo.push(redirectLogOutput((line) => lines.push(JSON.parse(line) as Record<string, unknown>), 'info'));
    log.info({ event: 'probe8230' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ service: 'amalit-server', event: 'probe8230' });
  });

  it('a span carries service.name amalit-server and the instrumentation scope amalit-server', () => {
    const exporter = new InMemorySpanExporter();
    const t = createTelemetry({ ratio: 1, exporter, processor: 'simple', metricReader: new TestReader() });
    providers.push(t.provider, t.metrics);
    setSpanSink(t.sink);
    undo.push(redirectLogOutput(() => undefined, 'info'));
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => { nameWork('query me', 'query'); setWorkOutcome('ok'); });
    writeRequestLines(scope, { statusCode: 200, writableFinished: true }, 'rid8230');
    const [span] = exporter.getFinishedSpans();
    expect(span.resource.attributes['service.name']).toBe('amalit-server');
    expect(span.instrumentationScope.name).toBe('amalit-server');
    expect(TRACER_NAME).toBe('amalit-server');
    expect(METER_NAME).toBe('amalit-server');
  });

  it('the Sentry scrubber keeps the service tag amalit-server and drops every other tag', () => {
    const out = scrubSentryEvent({ type: undefined, tags: { service: 'amalit-server', graphql_operation: 'secret' } } as ErrorEvent);
    expect(out.tags).toEqual({ service: 'amalit-server' });
  });

  it('the Sentry scrubber does not keep a service tag the server does not set (the former name included)', () => {
    for (const service of ['hadron-server', 'amalit-portal', 'attacker']) {
      const out = scrubSentryEvent({ type: undefined, tags: { service } } as ErrorEvent);
      expect(out.tags, service).toBeUndefined();
    }
  });

  it('the default port file is /tmp/amalit-server.port', () => {
    expect(DEFAULT_PORT_FILE).toBe('/tmp/amalit-server.port');
  });
});

describe('#8230 the former name is not reported anywhere', () => {
  const srcRoot = fileURLToPath(new URL('../..', import.meta.url));
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : files(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });

  // A quoted `hadron-server` in served code is a name the server reports (or accepts). The JWT issuer is the one kept on
  // purpose: verification accepts both names for the window, and signing follows QXV. Anything else names the new
  // constant (`SERVICE_NAME`) or is a comment, which the rename of comments handles in its own step.
  it('no source file outside jwt.ts quotes hadron-server', () => {
    const offenders: string[] = [];
    for (const file of files(srcRoot)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        if (/['"`]hadron-server(?:['"`]|[-.][\w./-]*['"`$])/.test(line)) offenders.push(`${relative(srcRoot, file)}:${i + 1}`);
      });
    }
    expect(offenders.filter((o) => !o.startsWith('modules/auth/auth/jwt.ts:'))).toEqual([]);
  });

  it('the Sentry init tag and the NATS client name are the shared constant', () => {
    expect(readFileSync(join(srcRoot, 'composition/instrument.ts'), 'utf8')).toMatch(/initialScope: \{ tags: \{ service: SERVICE_NAME \} \}/);
    expect(readFileSync(join(srcRoot, 'shared/lib/bus/natsBusClient.ts'), 'utf8')).toMatch(/\bname: SERVICE_NAME,/);
  });
});
