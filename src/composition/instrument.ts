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
import 'dotenv/config';
import * as Sentry from '@sentry/node';
import {
  scrubSentryEvent,
  scrubSentrySpan,
  scrubSentryTransaction,
} from '../shared/lib/sentryScrubber.js';

const dsn = process.env.SENTRY_DSN?.trim();
const environment =
  process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development';

const rateSetting = process.env.SENTRY_TRACES_SAMPLE_RATE?.trim() || '0';
const configuredRate = Number(rateSetting);
// Anything but a rate above 0 and up to 1 (so also NaN) leaves tracing off.
const tracesSampleRate =
  configuredRate > 0 && configuredRate <= 1 ? configuredRate : null;

if (dsn) {
  const client = Sentry.init({
    dsn,
    initialScope: { tags: { service: 'hadron-server' } },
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
