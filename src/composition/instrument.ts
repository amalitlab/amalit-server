// Sentry initialization.
//
// This module MUST be imported before any other application module (it is the
// first import in index.ts) so the SDK installs its instrumentation before
// Express/HTTP are evaluated.
//
// Config is injected by Doppler at process start (SENTRY_DSN). When the DSN is
// absent — local dev, tests, CI — Sentry.init() is skipped and every Sentry.*
// call becomes a no-op, so nothing is sent and boot logs stay quiet.
//
// One shared Sentry project fronts every hadron service; the `service` tag is
// how the services are told apart in the issue stream. Errors are reported by
// default; tracing is opt-in (SENTRY_TRACES_SAMPLE_RATE) because spans multiply
// event volume against the free-tier quota and, under ESM, need the
// `--import ./dist/instrument.js` loader flag to instrument correctly.
//
// Off means an explicit null, neither 0 nor a missing option (epic #7095). The
// SDK reads any rate, 0 included, as tracing being on: it then instruments
// every Prisma query, Express layer and GraphQL operation and samples none of
// them, which costs CPU on every request and yields nothing. And when the
// option is missing it reads SENTRY_TRACES_SAMPLE_RATE itself, so a value
// rejected below would come back in.
//
// #7099: OpenTelemetry (traces, and since slice 3c metrics) starts first, and only when OTEL_EXPORTER_OTLP_ENDPOINT is set and OTEL_SDK_DISABLED is not
// `true`; otherwise none of it is imported. It registers nothing global (otel.ts): Sentry below keeps its own setup,
// unchanged, and neither receives the other's spans. A malformed setting refuses boot without echoing its value; a
// failure to start leaves telemetry off with the reason logged, and Sentry starts as always.
//
// #7100: AMALIT_TRACE_PRISMA_ENGINE=on (off by default, for a short diagnosis) adds the Prisma engine's own spans, with
// no statement text (prismaEngine.ts). It is the one global telemetry sets, and only when switched on: Prisma's own
// tracing helper slot. It needs telemetry on, logs one line when on, and with telemetry on refuses boot together with
// Sentry tracing, since both would trace Prisma through that one slot (with telemetry off it has no effect, so nothing clashes).
import 'dotenv/config';
import * as Sentry from '@sentry/node';
import {
  scrubSentryEvent,
  scrubSentrySpan,
  scrubSentryTransaction,
} from '../shared/lib/sentryScrubber.js';
import { readOtelSettings } from '../shared/lib/telemetry/otelSettings.js';
import { installPrismaEngineTracing, readPrismaEngineTracing } from '../shared/lib/telemetry/prismaEngine.js';
import { SERVICE_NAME } from '../shared/lib/serviceName.js';

const dsn = process.env.SENTRY_DSN?.trim();
const environment =
  process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development';

const rateSetting = process.env.SENTRY_TRACES_SAMPLE_RATE?.trim() || '0';
const configuredRate = Number(rateSetting);
// Anything but a rate above 0 and up to 1 (so also NaN) leaves tracing off.
const tracesSampleRate =
  configuredRate > 0 && configuredRate <= 1 ? configuredRate : null;

const otel = readOtelSettings();
// #7100: opt-in engine tracing. Read even with telemetry off, so a malformed value always refuses boot (never echoed).
const engineTracing = readPrismaEngineTracing();
// Prisma takes one tracing helper. Sentry's, installed when its tracing is on, would silently lose its database spans to
// this one, so the two are never on together: refuse boot rather than pick one.
if (engineTracing && otel.on && dsn && tracesSampleRate !== null) {
  throw new Error('AMALIT_TRACE_PRISMA_ENGINE=on and Sentry tracing (SENTRY_TRACES_SAMPLE_RATE) cannot both be on: both trace Prisma through its one helper.');
}
if (otel.on) {
  // Engine tracing feeds telemetry's spans: when telemetry could not start, it is not installed, so no statement waits
  // for engine spans that nothing would export.
  let started = false;
  try {
    const { startTelemetry } = await import('../shared/lib/telemetry/otel.js');
    startTelemetry({ ratio: otel.ratio, dbSpans: otel.dbSpans });
    started = true;
    // Never the endpoint or the headers.
    console.log(`[telemetry] OpenTelemetry traces on (request ratio=${otel.ratio}, job passes always); metrics every 60 s`);
  } catch (err) {
    // Telemetry yields: the server and Sentry start without it. Only the error's name, never its message.
    console.error(`[telemetry] OpenTelemetry could not start and stays off (${err instanceof Error ? err.name : 'error'})`);
  }
  if (engineTracing && started) {
    // Its own try (BLIND F4): telemetry is on whether or not this install works. Before the database client starts its
    // engine, which reads the helper when it is made.
    try {
      installPrismaEngineTracing();
      console.log('[telemetry] Prisma engine tracing on (AMALIT_TRACE_PRISMA_ENGINE): every statement waits for its engine spans; for a short diagnosis only');
    } catch (err) {
      console.error(`[telemetry] Prisma engine tracing could not be installed and stays off (${err instanceof Error ? err.name : 'error'})`);
    }
  }
} else {
  if (process.env.NODE_ENV !== 'test') console.log('[telemetry] OpenTelemetry traces and metrics off');
  if (engineTracing) console.log('[telemetry] AMALIT_TRACE_PRISMA_ENGINE=on has no effect: OpenTelemetry is off');
}

if (dsn) {
  const client = Sentry.init({
    dsn,
    initialScope: { tags: { service: SERVICE_NAME } },
    environment,
    release: process.env.SENTRY_RELEASE || undefined,
    // The SDK's type leaves null out, but its own checks are `!= null`; instrument.test.ts pins that through the real init.
    tracesSampleRate: tracesSampleRate as number | undefined,
    // scrubSentrySpan consumes the static SpanJSON shape. Pin this explicitly
    // so an SDK default change cannot move spans onto the streamed path and
    // bypass the sanitizer.
    traceLifecycle: 'static',
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryTransaction,
    beforeSendSpan: scrubSentrySpan,
  });
  // Read back from the client, so the line says what the SDK does and not what we asked for. The value is never echoed.
  const traces = client?.getOptions().tracesSampleRate ?? 'off';
  const ignored = tracesSampleRate === null && configuredRate !== 0
    ? '; SENTRY_TRACES_SAMPLE_RATE ignored: not a rate above 0 and up to 1'
    : '';
  console.log(`[sentry] initialized (environment=${environment}, traces=${traces}${ignored})`);
} else if (process.env.NODE_ENV !== 'test') {
  // Informative for a real boot with no DSN configured; stays silent under
  // vitest so the test/CI logs aren't flooded on every server boot.
  console.log('[sentry] SENTRY_DSN not set — error reporting disabled');
}
