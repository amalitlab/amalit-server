/**
 * hadron-server#7099 (slice 3a) — the OpenTelemetry bootstrap in instrument.ts: nothing of it is imported unless an
 * endpoint is set and the SDK is not disabled; a malformed setting refuses boot without echoing its value; the boot
 * line says on or off and the ratio, never the endpoint or the headers; and a failure to start leaves Sentry as it was.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const KEYS = ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_SDK_DISABLED', 'OTEL_TRACES_SAMPLER', 'OTEL_TRACES_SAMPLER_ARG', 'SENTRY_DSN', 'NODE_ENV', 'AMALIT_TRACE_PRISMA_ENGINE'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(async () => {
  const spans = await import('../shared/lib/telemetry/spans.js');
  await spans.shutdownSpanSink();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  vi.resetModules();
});

/** Import instrument.ts afresh with this environment; report whether the OTel module was loaded and what was logged. */
async function boot(env: Partial<Record<(typeof KEYS)[number], string>>, otelFactory?: () => unknown) {
  for (const k of KEYS) delete process.env[k];
  process.env.NODE_ENV = 'production';
  Object.assign(process.env, env);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const init = vi.fn();
  vi.doMock('@sentry/node', () => ({ init }));
  let loaded = false;
  vi.doMock('../shared/lib/telemetry/otel.js', async (importOriginal) => {
    loaded = true;
    if (otelFactory) return otelFactory();
    return importOriginal();
  });
  let failure: Error | null = null;
  await import('./instrument.js').catch((err: Error) => { failure = err; });
  const spans = await import('../shared/lib/telemetry/spans.js');
  const lines = [...log.mock.calls, ...error.mock.calls].map((args) => args.map(String).join(' '));
  return { loaded, active: spans.spanSinkActive(), lines, failure: failure as Error | null, init };
}

describe('#7099 the bootstrap', () => {
  it('with no endpoint, the OpenTelemetry module is never imported and no sink is installed', async () => {
    const r = await boot({ SENTRY_DSN: 'https://public@sentry.example/1' });
    expect(r.failure).toBeNull();
    expect(r.loaded).toBe(false);
    expect(r.active).toBe(false);
    expect(r.lines).toContain('[telemetry] OpenTelemetry traces and metrics off');
    expect(r.init).toHaveBeenCalledOnce();
  });

  it('with OTEL_SDK_DISABLED=true, an endpoint set changes nothing', async () => {
    const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9', OTEL_SDK_DISABLED: 'True' });
    expect(r.loaded).toBe(false);
    expect(r.active).toBe(false);
  });

  it('with an endpoint, it starts before Sentry and logs the ratio, never the endpoint or the headers', async () => {
    const r = await boot({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://mk7099endpoint.invalid:4318', OTEL_EXPORTER_OTLP_HEADERS: 'x-key=mk7099headerkey',
      OTEL_TRACES_SAMPLER_ARG: '0.5', SENTRY_DSN: 'https://public@sentry.example/1',
    });
    expect(r.failure).toBeNull();
    expect(r.loaded).toBe(true);
    expect(r.active).toBe(true);
    expect(r.lines).toContain('[telemetry] OpenTelemetry traces on (request ratio=0.5, job passes always); metrics every 60 s');
    expect(r.lines.join('\n')).not.toMatch(/mk7099endpoint|mk7099headerkey/);
    expect(r.init).toHaveBeenCalledOnce();
  });

  it.each([
    ['OTEL_SDK_DISABLED', { OTEL_SDK_DISABLED: 'mk7099marker' }],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', { OTEL_EXPORTER_OTLP_ENDPOINT: 'mk7099marker' }],
    ['OTEL_EXPORTER_OTLP_HEADERS', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9', OTEL_EXPORTER_OTLP_HEADERS: 'mk7099marker' }],
    ['OTEL_TRACES_SAMPLER', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9', OTEL_TRACES_SAMPLER: 'mk7099marker' }],
    ['OTEL_TRACES_SAMPLER_ARG', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9', OTEL_TRACES_SAMPLER_ARG: 'mk7099marker' }],
  ])('a malformed %s refuses boot, naming it without its value, and nothing starts', async (name, env) => {
    const r = await boot(env);
    expect(r.failure?.message).toContain(name);
    expect(r.failure?.message).not.toContain('mk7099marker');
    expect(r.lines.join('\n')).not.toContain('mk7099marker');
    expect(r.loaded).toBe(false);
    expect(r.init).not.toHaveBeenCalled();
  });

  it('when OpenTelemetry cannot start, telemetry stays off with the reason and Sentry starts as always', async () => {
    const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9', SENTRY_DSN: 'https://public@sentry.example/1' }, () => ({
      startTelemetry: () => { throw new TypeError('mk7099 start failure'); },
    }));
    expect(r.failure).toBeNull();
    expect(r.loaded).toBe(true);
    expect(r.active).toBe(false);
    expect(r.lines).toContain('[telemetry] OpenTelemetry could not start and stays off (TypeError)');
    expect(r.lines.join('\n')).not.toContain('mk7099');
    expect(r.init).toHaveBeenCalledOnce();
  });

  it('#7100 (Judy, BLIND N1 at c79cd032): when OpenTelemetry cannot start, engine tracing is not installed either', async () => {
    const { PRISMA_TRACING_GLOBAL } = await import('../shared/lib/telemetry/prismaEngine.js');
    const slot = globalThis as Record<string, unknown>;
    const before = slot[PRISMA_TRACING_GLOBAL];
    delete slot[PRISMA_TRACING_GLOBAL];
    try {
      const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9', AMALIT_TRACE_PRISMA_ENGINE: 'on' }, () => ({
        startTelemetry: () => { throw new TypeError('mk7100 start failure'); },
      }));
      expect(r.failure).toBeNull();
      expect(r.lines).toContain('[telemetry] OpenTelemetry could not start and stays off (TypeError)');
      expect(slot[PRISMA_TRACING_GLOBAL]).toBeUndefined();
      expect(r.lines.join('\n')).not.toContain('Prisma engine tracing on');
    } finally {
      if (before === undefined) delete slot[PRISMA_TRACING_GLOBAL];
      else slot[PRISMA_TRACING_GLOBAL] = before;
    }
  });
});
