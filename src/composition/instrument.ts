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
// Off means the option is ABSENT, not 0 (epic #7095). The SDK reads any rate, 0
// included, as tracing being on: it then instruments every Prisma query,
// Express layer and GraphQL operation and samples none of them, which costs CPU
// on every request and yields nothing.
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

const configuredRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE?.trim() || 0);
// Anything but a rate above 0 and up to 1 (so also NaN) leaves tracing off.
const tracesSampleRate =
  configuredRate > 0 && configuredRate <= 1 ? configuredRate : undefined;

if (dsn) {
  Sentry.init({
    dsn,
    initialScope: { tags: { service: 'hadron-server' } },
    environment,
    release: process.env.SENTRY_RELEASE || undefined,
    ...(tracesSampleRate === undefined ? {} : { tracesSampleRate }),
    // scrubSentrySpan consumes the static SpanJSON shape. Pin this explicitly
    // so an SDK default change cannot move spans onto the streamed path and
    // bypass the sanitizer.
    traceLifecycle: 'static',
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryTransaction,
    beforeSendSpan: scrubSentrySpan,
  });
  console.log(`[sentry] initialized (environment=${environment}, traces=${tracesSampleRate ?? 'off'})`);
} else if (process.env.NODE_ENV !== 'test') {
  // Informative for a real boot with no DSN configured; stays silent under
  // vitest so the test/CI logs aren't flooded on every server boot.
  console.log('[sentry] SENTRY_DSN not set — error reporting disabled');
}
