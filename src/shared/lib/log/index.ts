/**
 * hadron-server#7097 / #7104 — the server's one logger: pino, writing one JSON line per event to stdout, in-process
 * (no worker-thread transport, no pretty printer). The project lead chose pino on #7104 (Holger, 2026-12-17).
 *
 * Every line carries `time` (ISO), `level` (as a label), `service` and `release`, and the `event` the caller names. A
 * line written inside a request also carries the server-minted `requestId` (requestContext.ts) unless the caller set
 * it; nothing a client chose is ever added here. `pid` and `hostname` are left out on purpose.
 *
 * `LOG_LEVEL` picks the level (`fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`): `info` by default, and
 * `silent` by default under vitest, where a test that reads lines turns them on itself ({@link redirectLogOutput}).
 * Case is ignored. Any other value falls back to `info` and writes one `log.level_invalid` warning, without the
 * value: a variable that an environment already carries for another purpose must not stop boot, and a typo must not
 * silently log nothing.
 *
 * Redaction is key-based: the keys in {@link REDACTED_KEYS}, at the top level and one level down, are replaced. It does
 * not clean an interpolated string, so a caller's own field list stays the main control (the request line of
 * `src/shared/lib/telemetry/requestLine.ts` has a closed one).
 *
 * The other `console` calls of the server are NOT converted here (#7104, migration outline: per module, as they are
 * touched).
 */
import { pino, type DestinationStream, type Level, type Logger } from 'pino';
import { currentRequestId } from '../requestContext.js';
import { SERVICE_NAME } from '../serviceName.js';

const LEVELS: ReadonlySet<string> = new Set<Level | 'silent'>(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

/**
 * The level `LOG_LEVEL` names (case ignored), the default (`silent` under vitest, else `info`) when it is unset or
 * empty, and `info` with `invalid: true` for anything else.
 */
export function readLogLevel(env: NodeJS.ProcessEnv = process.env): { level: Level | 'silent'; invalid: boolean } {
  const raw = env.LOG_LEVEL?.trim().toLowerCase();
  if (!raw) return { level: env.VITEST ? 'silent' : 'info', invalid: false };
  if (!LEVELS.has(raw)) return { level: 'info', invalid: true };
  return { level: raw as Level | 'silent', invalid: false };
}

const configuredLevel = readLogLevel();

/** Keys whose values never reach a line, whoever logs them (#7104, redaction start list). */
export const REDACTED_KEYS: readonly string[] = [
  'authorization', 'cookie', 'set-cookie', 'token', 'accessToken', 'refreshToken', 'password', 'secret', 'apiKey',
  'rawKey', 'email', 'mailboxEmail', 'subject', 'content', 'body', 'variables', 'arguments', 'query', 'url',
];

/** pino paths for {@link REDACTED_KEYS}: each key at the top level and one level down (`a.key`, `a["set-cookie"]`). */
function redactPaths(): string[] {
  return REDACTED_KEYS.flatMap((key) => {
    const at = /^[A-Za-z_$][\w$]*$/.test(key) ? key : `["${key}"]`;
    return [at, at.startsWith('[') ? `*${at}` : `*.${at}`];
  });
}

/**
 * An error as a line may carry it: its name, its code, and its stack frames. The first line of a stack repeats the
 * message, which can hold anything the code that threw put in it, so it is dropped with the message.
 */
function serializeError(value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  const code = (value as { code?: unknown }).code;
  const frames = typeof value.stack === 'string' ? value.stack.split('\n').filter((line) => /^\s+at /.test(line)).join('\n') : undefined;
  return {
    name: value.name,
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    ...(frames ? { stack: frames } : {}),
  };
}

/** Where lines go: stdout through pino's own asynchronous writer, unless {@link redirectLogOutput} says otherwise. */
let output: DestinationStream | null = null;
const stdout = (): DestinationStream => (output ??= pino.destination({ dest: 1, sync: false }));
let redirected: DestinationStream | null = null;
const destination: DestinationStream = { write: (line: string) => { (redirected ?? stdout()).write(line); } };

/** The root logger. Areas take a child (`log.child({ area: 'db' })`); nothing builds a second root. */
export const log: Logger = pino(
  {
    level: configuredLevel.level,
    base: { service: SERVICE_NAME, release: process.env.SENTRY_RELEASE || 'unknown' },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: redactPaths(), censor: '[redacted]' },
    serializers: { err: serializeError, error: serializeError },
    // pino uses an error's message as the line's message when the call gives none; the message can hold anything the
    // code that threw put in it, so such a line gets the error's name instead.
    hooks: {
      logMethod(args, method) {
        const [first, second] = args as unknown[];
        if (typeof second !== 'string') {
          if (first instanceof Error) return method.call(this, { err: first }, first.name);
          const err = (first as { err?: unknown } | null)?.err;
          if (err instanceof Error && (first as { msg?: unknown }).msg === undefined) return method.call(this, first as object, err.name);
        }
        return method.apply(this, args);
      },
    },
    mixin: () => {
      const requestId = currentRequestId();
      return requestId ? { requestId } : {};
    },
  },
  destination,
);

if (configuredLevel.invalid) {
  log.warn({ event: 'log.level_invalid' }, 'LOG_LEVEL is not one of fatal, error, warn, info, debug, trace or silent; logging at info');
}

/**
 * Send every line to `sink` instead of stdout (tests and diagnostics), at `level` if given. Returns the undo, which
 * restores the previous sink and level.
 */
export function redirectLogOutput(sink: (line: string) => void, level?: Level | 'silent'): () => void {
  const previousSink = redirected;
  const previousLevel = log.level;
  redirected = { write: sink };
  if (level) log.level = level;
  return () => {
    redirected = previousSink;
    log.level = previousLevel;
  };
}
