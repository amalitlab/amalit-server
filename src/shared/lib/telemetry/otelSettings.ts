/**
 * hadron-server#7099 (slice 3a) — the OpenTelemetry settings, read once at boot by src/composition/instrument.ts.
 *
 * This file imports no OpenTelemetry package: it decides whether telemetry is on before anything of it is loaded.
 * A malformed value throws an error that names the variable and never echoes the value (the pattern of
 * `AMALIT_SLOW_REQUEST_MS`, requestLine.ts), so it refuses boot.
 *
 * - `OTEL_SDK_DISABLED`: unset, empty, `false` or `true` (case ignored). `true` turns telemetry off whatever else is set.
 * - `OTEL_EXPORTER_OTLP_ENDPOINT`: unset or empty is off; otherwise an `http:` or `https:` URL.
 * - `OTEL_EXPORTER_OTLP_HEADERS`: the backend's key, as comma-separated `name=value` pairs. Read from the environment
 *   only, by the exporter itself; checked here for its shape, never logged or returned.
 * - `OTEL_TRACES_SAMPLER`: unset, empty or `parentbased_traceidratio`; the sampler is fixed, any other value refuses boot.
 * - `OTEL_TRACES_SAMPLER_ARG`: the ratio of request traces kept, a number from 0 to 1; unset or empty is 0.02.
 * - `AMALIT_TRACE_DB_SPAN_MIN_MS`: a database operation shorter than this gets no span; a whole number from 0 to 60000,
 *   default 5.
 * - `AMALIT_TRACE_DB_SPANS_MAX`: the most database spans in one trace; a whole number from 0 (none) to 1000, default 100.
 *
 * When telemetry is off (no endpoint, or disabled) the other settings are not read, so `OTEL_SDK_DISABLED=true` always
 * boots: it is the switch that makes telemetry yield.
 */

import type { DbSpanLimits } from './spans.js';

/** The default of `OTEL_TRACES_SAMPLER_ARG`. */
export const DEFAULT_TRACE_RATIO = 0.02;

/** The default of `AMALIT_TRACE_DB_SPAN_MIN_MS`. */
export const DEFAULT_DB_SPAN_MIN_MS = 5;
/** The default of `AMALIT_TRACE_DB_SPANS_MAX`. */
export const DEFAULT_DB_SPANS_MAX = 100;

export type OtelSettings = { on: false } | { on: true; ratio: number; dbSpans: DbSpanLimits };

const refuse = (name: string, rule: string): Error => new Error(`${name} must be ${rule} (the value set is not shown).`);

function readDisabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env.OTEL_SDK_DISABLED?.trim().toLowerCase();
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  throw refuse('OTEL_SDK_DISABLED', 'unset, "true" or "false"');
}

function readEndpoint(env: NodeJS.ProcessEnv): boolean {
  const raw = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refuse('OTEL_EXPORTER_OTLP_ENDPOINT', 'an http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw refuse('OTEL_EXPORTER_OTLP_ENDPOINT', 'an http or https URL');
  return true;
}

function checkHeaders(env: NodeJS.ProcessEnv): void {
  const raw = env.OTEL_EXPORTER_OTLP_HEADERS?.trim();
  if (!raw) return;
  for (const pair of raw.split(',')) {
    const at = pair.indexOf('=');
    if (at <= 0 || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(pair.slice(0, at).trim()) || !pair.slice(at + 1).trim()) {
      throw refuse('OTEL_EXPORTER_OTLP_HEADERS', 'comma-separated name=value pairs');
    }
  }
}

function checkSampler(env: NodeJS.ProcessEnv): void {
  const raw = env.OTEL_TRACES_SAMPLER?.trim();
  if (!raw || raw === 'parentbased_traceidratio') return;
  throw refuse('OTEL_TRACES_SAMPLER', 'unset or "parentbased_traceidratio"');
}

function readWhole(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(value <= max)) throw refuse(name, `a whole number from 0 to ${max}`);
  return value;
}

function readRatio(env: NodeJS.ProcessEnv): number {
  const raw = env.OTEL_TRACES_SAMPLER_ARG?.trim();
  if (!raw) return DEFAULT_TRACE_RATIO;
  const value = /^(?:0(?:\.[0-9]{1,6})?|1(?:\.0{1,6})?|\.[0-9]{1,6})$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= 0 && value <= 1)) throw refuse('OTEL_TRACES_SAMPLER_ARG', 'a number from 0 to 1');
  return value;
}

/** The settings this process starts telemetry with. Throws, without echoing a value, on a malformed one. */
/** The exporter settings this server checks; the exporter would honour any other `OTEL_EXPORTER_OTLP_*` unchecked. */
const CHECKED_EXPORTER_SETTINGS = new Set(['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS']);

/**
 * #7442 (SECURITY P3-a, BLIND P3): the OTLP exporter also reads per-signal and transport variables
 * (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `..._HEADERS`, certificates, timeout, compression). None is checked here or
 * documented, and a per-signal endpoint would silently win over the checked one, so any of them refuses boot. The
 * variable is named (an operator's own setting name, never its value).
 */
function checkNoOtherExporterSettings(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env).sort()) {
    if (name.startsWith('OTEL_EXPORTER_OTLP_') && !CHECKED_EXPORTER_SETTINGS.has(name) && env[name]?.trim()) {
      throw new Error(`${name} is not supported: only OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS configure the exporter (the value set is not shown).`);
    }
  }
}

export function readOtelSettings(env: NodeJS.ProcessEnv = process.env): OtelSettings {
  if (readDisabled(env)) return { on: false };
  if (!readEndpoint(env)) return { on: false };
  checkNoOtherExporterSettings(env);
  checkHeaders(env);
  checkSampler(env);
  return {
    on: true,
    ratio: readRatio(env),
    dbSpans: {
      minMs: readWhole(env, 'AMALIT_TRACE_DB_SPAN_MIN_MS', DEFAULT_DB_SPAN_MIN_MS, 60_000),
      max: readWhole(env, 'AMALIT_TRACE_DB_SPANS_MAX', DEFAULT_DB_SPANS_MAX, 1000),
    },
  };
}
