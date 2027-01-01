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

  // BLIND F3 on #8233: any `hadron-server` in served or build code is a name the server reports or accepts, quoted or
  // not, so the scan matches it ANYWHERE outside a comment line. It skips only an issue reference (`hadron-server#123`,
  // `hadron-server issue 5009`, `hadron-server #242`): that names the repository, not the server. Everything else must
  // be on the allowlist, each entry with its reason; an entry that no longer matches fails too, so the list cannot rot.
  // scripts/ is not scanned: there the name is the repository's (issue references, the repo slug), never one the
  // running server reports.
  const ISSUE_REF = /hadron-server(?:#|\s+#|\s+issue\s+)\d/g;
  const SDL_FILE = /^src\/composition\/api\/graphql\/schema\/typeDefs\.ts$/;
  const ALLOWED: { where: RegExp; line: RegExp; why: string }[] = [
    { where: /^src\/modules\/auth\/auth\/jwt\.ts$/, line: /JWT_FORMER_ISSUER = 'hadron-server'/,
      why: 'the former JWT issuer, still verified for the window (#8241 drops it)' },
    { where: /^Dockerfile$/, line: /'\/tmp\/hadron-server\.port'/,
      why: 'the health probe reads the former port file for the window (#8241 drops it)' },
    // #8247 F1: one entry per current SDL description line, in the composition schema only. A real runtime string in any
    // typeDefs.ts no longer rides on a broad `hadron-server` match.
    { where: SDL_FILE, line: /Plan: hrn:node:hadronmemory\.com:hadron-server:design:decision-nodes\./,
      why: 'SDL description prose naming the memory hadron-server; the memory keeps its name' },
    { where: SDL_FILE, line: /Identity of the hadron-server this GraphQL endpoint is bound to/,
      why: 'SDL description prose; the lowercase-name prose step renames it with the SDL lockstep' },
    { where: SDL_FILE, line: /Identity of the running hadron-server \(see Query\.serverInfo\)\./,
      why: 'SDL description prose; the lowercase-name prose step renames it with the SDL lockstep' },
    // #46 slice 1: amalit_server_info moved from server.ts to selectionTools.ts, its text unchanged.
    { where: /^src\/composition\/mcp\/selectionTools\.ts$/, line: /Returns the identity of the hadron-server/,
      why: 'tool description prose (hashed by the tool golden); renamed in the prose step' },
  ];
  const allowedBy = (file: string, line: string): number => ALLOWED.findIndex((a) => a.where.test(file) && a.line.test(line));
  const repoRoot = join(srcRoot, '..');
  const scanned = (): { file: string; lines: string[] }[] => [
    ...files(srcRoot).map((file) => ({ file: relative(repoRoot, file), lines: readFileSync(file, 'utf8').split('\n') })),
    ...['Dockerfile', 'package.json'].map((file) => ({ file, lines: readFileSync(join(repoRoot, file), 'utf8').split('\n') })),
  ];
  it('no served or build file names hadron-server outside the allowlist', () => {
    const offenders: string[] = [];
    const used = new Set<number>();
    for (const { file, lines } of scanned()) {
      lines.forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*|#)/.test(line)) return;
        if (!/hadron-server/.test(line.replace(ISSUE_REF, ''))) return;
        const hit = allowedBy(file, line);
        if (hit === -1) offenders.push(`${file}:${i + 1}`);
        else used.add(hit);
      });
    }
    expect(offenders).toEqual([]);
    expect(ALLOWED.filter((_, i) => !used.has(i)).map((a) => a.why)).toEqual([]);
  });

  // #8247 F1: the typeDefs.ts entries are the SDL description lines, nothing broader.
  it('a real runtime string in a typeDefs.ts is not allowed (only the current SDL description lines are)', () => {
    for (const file of ['src/composition/api/graphql/schema/typeDefs.ts', 'src/modules/core/api/graphql/schema/typeDefs.ts']) {
      for (const line of ["const SERVICE = 'hadron-server';", "export const name = `hadron-server`;", "  serviceName: 'hadron-server',"]) {
        expect(allowedBy(file, line), `${file}: ${line}`).toBe(-1);
      }
    }
    expect(allowedBy('src/modules/core/api/graphql/schema/typeDefs.ts', '    Identity of the hadron-server this GraphQL endpoint is bound to: the')).toBe(-1);
    expect(allowedBy('src/composition/api/graphql/schema/typeDefs.ts', '    Identity of the hadron-server this GraphQL endpoint is bound to: the')).toBeGreaterThanOrEqual(0);
  });

  // #8247 F2: package.json is scanned for the old name above; this also pins the new one, so `@hadron/controller` fails.
  it('package.json names the package amalit-server', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { name?: string };
    expect(pkg.name).toBe('amalit-server');
  });

  it('the scan catches every shape BLIND F3 named', () => {
    const caught = (line: string) => /hadron-server/.test(line.replace(ISSUE_REF, ''));
    for (const line of ["const f = '/tmp/hadron-server.port';", "fetch('https://x/hadron-server');",
      'const n = `${prefix}hadron-server`;', 'log(`hadron-server listening`);']) expect(caught(line)).toBe(true);
    for (const line of ['see hadron-server#4534', '(hadron-server issue 5009)', 'Spec 034 (hadron-server #242)']) expect(caught(line)).toBe(false);
  });

  it('the Sentry init tag and the NATS client name are the shared constant', () => {
    expect(readFileSync(join(srcRoot, 'composition/instrument.ts'), 'utf8')).toMatch(/initialScope: \{ tags: \{ service: SERVICE_NAME \} \}/);
    expect(readFileSync(join(srcRoot, 'shared/lib/bus/natsBusClient.ts'), 'utf8')).toMatch(/\bname: SERVICE_NAME,/);
  });
});
