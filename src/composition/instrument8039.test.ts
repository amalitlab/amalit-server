/**
 * hadron-server#8039 (F5) — instrument.ts's engine-tracing boot rules (#7100): with telemetry on, AMALIT_TRACE_PRISMA_ENGINE
 * and Sentry tracing together refuse boot before anything starts; each of the refusal's three conditions alone lets boot
 * through; the two engine lines (installed, and no effect with telemetry off) are written; and the Sentry DSN and rate,
 * read before the refusal since #7100, still reach Sentry.init.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PRISMA_TRACING_GLOBAL } from '../shared/lib/telemetry/prismaEngine.js';

const KEYS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_SDK_DISABLED', 'OTEL_TRACES_SAMPLER', 'OTEL_TRACES_SAMPLER_ARG',
  'SENTRY_DSN', 'SENTRY_TRACES_SAMPLE_RATE', 'NODE_ENV', 'AMALIT_TRACE_PRISMA_ENGINE', 'HADRON_TRACE_PRISMA_ENGINE',
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const slot = globalThis as Record<string, unknown>;
const slotBefore = slot[PRISMA_TRACING_GLOBAL];

afterEach(async () => {
  const spans = await import('../shared/lib/telemetry/spans.js');
  await spans.shutdownSpanSink();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  // An installed engine helper must not reach the Prisma clients of later files in this worker.
  if (slotBefore === undefined) delete slot[PRISMA_TRACING_GLOBAL];
  else slot[PRISMA_TRACING_GLOBAL] = slotBefore;
  vi.restoreAllMocks();
  vi.resetModules();
});

const ENDPOINT = 'http://127.0.0.1:9';
const DSN = 'https://public@sentry.example/1';
const ENGINE_ON_LINE = '[telemetry] Prisma engine tracing on (AMALIT_TRACE_PRISMA_ENGINE): every statement waits for its engine spans; for a short diagnosis only';
const ENGINE_NO_EFFECT_LINE = '[telemetry] AMALIT_TRACE_PRISMA_ENGINE=on has no effect: OpenTelemetry is off';

/** Import instrument.ts afresh with this environment (Sentry mocked); report what it did. */
async function boot(env: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  delete slot[PRISMA_TRACING_GLOBAL];
  process.env.NODE_ENV = 'production';
  Object.assign(process.env, env);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const init = vi.fn();
  vi.doMock('@sentry/node', () => ({ init }));
  let otelLoaded = false;
  vi.doMock('../shared/lib/telemetry/otel.js', async (importOriginal) => {
    otelLoaded = true;
    return importOriginal();
  });
  let failure: Error | null = null;
  await import('./instrument.js').catch((err: Error) => { failure = err; });
  const lines = [...log.mock.calls, ...error.mock.calls].map((args) => args.map(String).join(' '));
  return { failure: failure as Error | null, init, lines, otelLoaded, installed: slot[PRISMA_TRACING_GLOBAL] !== undefined };
}

describe('#8039 F5: engine tracing and Sentry tracing at boot', () => {
  it('telemetry on, engine tracing on and Sentry tracing on: boot is refused before telemetry or Sentry starts', async () => {
    const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, AMALIT_TRACE_PRISMA_ENGINE: 'on', SENTRY_DSN: DSN, SENTRY_TRACES_SAMPLE_RATE: '0.5' });
    expect(r.failure?.message).toBe('AMALIT_TRACE_PRISMA_ENGINE=on and Sentry tracing (SENTRY_TRACES_SAMPLE_RATE) cannot both be on: both trace Prisma through its one helper.');
    expect(r.otelLoaded).toBe(false);
    expect(r.init).not.toHaveBeenCalled();
    expect(r.installed).toBe(false);
  });

  it('with Sentry tracing off (no rate): boot goes on, the engine helper is installed and its line written', async () => {
    const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, AMALIT_TRACE_PRISMA_ENGINE: 'on', SENTRY_DSN: DSN });
    expect(r.failure).toBeNull();
    expect(r.installed).toBe(true);
    expect(r.lines).toContain(ENGINE_ON_LINE);
    expect(r.init).toHaveBeenCalledOnce();
    expect(r.init.mock.calls[0][0]).toMatchObject({ dsn: DSN, tracesSampleRate: null });
  });

  it('with no Sentry DSN: a rate alone is no Sentry tracing, so boot goes on with the engine helper', async () => {
    const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, AMALIT_TRACE_PRISMA_ENGINE: 'on', SENTRY_TRACES_SAMPLE_RATE: '0.5' });
    expect(r.failure).toBeNull();
    expect(r.installed).toBe(true);
    expect(r.lines).toContain(ENGINE_ON_LINE);
    expect(r.init).not.toHaveBeenCalled();
  });

  it('with telemetry off: no refusal, no helper, the no-effect line, and Sentry gets its DSN and rate', async () => {
    const r = await boot({ AMALIT_TRACE_PRISMA_ENGINE: 'on', SENTRY_DSN: DSN, SENTRY_TRACES_SAMPLE_RATE: '0.5' });
    expect(r.failure).toBeNull();
    expect(r.otelLoaded).toBe(false);
    expect(r.installed).toBe(false);
    expect(r.lines).toContain(ENGINE_NO_EFFECT_LINE);
    expect(r.lines).not.toContain(ENGINE_ON_LINE);
    expect(r.init).toHaveBeenCalledOnce();
    expect(r.init.mock.calls[0][0]).toMatchObject({ dsn: DSN, tracesSampleRate: 0.5 });
  });

  it('with engine tracing off: neither engine line, no helper, and Sentry tracing starts as before', async () => {
    const r = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, SENTRY_DSN: DSN, SENTRY_TRACES_SAMPLE_RATE: '0.5' });
    expect(r.failure).toBeNull();
    expect(r.installed).toBe(false);
    expect(r.lines).not.toContain(ENGINE_ON_LINE);
    expect(r.lines).not.toContain(ENGINE_NO_EFFECT_LINE);
    expect(r.init.mock.calls[0][0]).toMatchObject({ dsn: DSN, tracesSampleRate: 0.5 });
  });
});
