/**
 * #5842 (MCP scale T3; rulings QBH A, QBI A, QBJ A, Holger 2026-12-05) — the bounds on requests in flight on
 * sessionless `/mcp`: one for the process and one for each principal.
 *
 * Both are counted in this process's memory, so N instances admit N times each number (QBJ A). Bounded-resource
 * policy, not authorization.
 *
 * A request is counted from the handler taking it to its response closing. A client that disconnects therefore frees
 * its slot at once. A request not yet dispatched is then dropped, while work already dispatched goes on to its end: the
 * bounds limit requests being answered, not work still running for callers that left.
 */
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { mcpLog } from './mcp-log.js';
import { mcpPrincipalKey, releaseOnceOnResponseEnd, type ResponseLike } from './transportBounds.js';

export const MAX_INFLIGHT_PER_PROCESS_ENV = 'MCP_MAX_INFLIGHT_PER_PROCESS';
export const MAX_INFLIGHT_PER_PRINCIPAL_ENV = 'MCP_MAX_INFLIGHT_PER_PRINCIPAL';
export const DEFAULT_MAX_INFLIGHT_PER_PROCESS = 200;
export const DEFAULT_MAX_INFLIGHT_PER_PRINCIPAL = 50;
export const MAX_INFLIGHT_CEILING = 100_000;

/** The refusal's own typed code (QBI A: never `RATE_LIMITED`). */
export const MCP_IN_FLIGHT_LIMIT_CODE = 'MCP_IN_FLIGHT_LIMIT';
/** `Retry-After` on the refusal, in seconds. One constant, so it says nothing about either load. */
export const IN_FLIGHT_RETRY_AFTER_SECONDS = 5;
/** One text for both bounds and every caller: it names no principal and no count, and not which bound was met. */
export const IN_FLIGHT_REFUSAL_MESSAGE = 'Too many requests in flight. Retry later.';

const warned = new Set<string>();

/** At most one refusal line per bound per this long, so an overload does not also flood the log. */
export const IN_FLIGHT_REFUSAL_LOG_INTERVAL_MS = 10_000;
export type InFlightBound = 'process' | 'principal';
const refusals: Record<InFlightBound, { loggedAt: number; unlogged: number }> = {
  process: { loggedAt: 0, unlogged: 0 },
  principal: { loggedAt: 0, unlogged: 0 },
};

/**
 * The operator's signal for a 429, which the caller's answer deliberately does not carry: the bound that was met, its
 * value, and how many requests were refused on it since the last line. No principal. Per process, like the bounds.
 * Refusals after the last line of a burst are reported with the next one.
 */
export function noteInFlightRefusal(bound: InFlightBound): void {
  const state = refusals[bound];
  state.unlogged += 1;
  const now = Date.now();
  if (now - state.loggedAt < IN_FLIGHT_REFUSAL_LOG_INTERVAL_MS) return;
  mcpLog('warn', 'mcp_in_flight_limit', {
    bound,
    limit: bound === 'process' ? maxInFlightPerProcess() : maxInFlightPerPrincipal(),
    refused: state.unlogged,
  });
  state.loggedAt = now;
  state.unlogged = 0;
}

export function resetInFlightRefusalLogForTests(): void {
  for (const state of Object.values(refusals)) Object.assign(state, { loggedAt: 0, unlogged: 0 });
}

/**
 * A plain positive integer up to {@link MAX_INFLIGHT_CEILING}; unset yields the default silently, and anything else
 * set (empty, zero, signed, fractional, exponent, hex, out of range) yields it with ONE warn line per process that
 * does not carry the value. No value switches a bound off.
 */
function inFlightEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (n >= 1 && n <= MAX_INFLIGHT_CEILING) return n;
  if (!warned.has(name)) {
    warned.add(name);
    mcpLog('warn', 'mcp_inflight_bound_env_invalid', { variable: name, fallback });
  }
  return fallback;
}

export function maxInFlightPerProcess(): number {
  return inFlightEnv(MAX_INFLIGHT_PER_PROCESS_ENV, DEFAULT_MAX_INFLIGHT_PER_PROCESS);
}

export function maxInFlightPerPrincipal(): number {
  return inFlightEnv(MAX_INFLIGHT_PER_PRINCIPAL_ENV, DEFAULT_MAX_INFLIGHT_PER_PRINCIPAL);
}

/**
 * The principal a request is counted under: the same precedence as `sameMcpPrincipal` (user, App key, App, client id).
 * A context with none of them shares ONE `anon` bucket, so it is bounded too; no credential path produces one today.
 * (The sessionful cap's `mcpPrincipalKey` gives such a caller a bucket of its own, which would bound nothing here.)
 */
export function inFlightPrincipalKey(auth: AuthContext): string {
  const key = mcpPrincipalKey(auth);
  if (!key.startsWith('anon:')) return key;
  return auth.clientId ? `client:${auth.clientId}` : 'anon';
}

let inProcess = 0;
const byPrincipal = new Map<string, number>();

/** The slots one admitted request holds. */
export interface InFlightSlot {
  /** Counts the request under its principal; false when that principal is at its bound. */
  claimPrincipal(key: string): boolean;
  /**
   * True once the client is gone and the slot with it. Work not yet started must then not start: it would be counted
   * against neither bound.
   */
  abandoned(): boolean;
  /**
   * Called when the handler is done. `close` and `finish` do not replay, so a response that had already ended when the
   * slot was taken would otherwise never release it.
   */
  releaseIfEnded(): void;
}

/** Takes a process slot for the request answered by `res`; null when the process is at its bound. */
export function admitInFlight(res: ResponseLike & { destroyed?: boolean; writableEnded?: boolean }): InFlightSlot | null {
  if (inProcess >= maxInFlightPerProcess()) return null;
  inProcess += 1;
  let released = false;
  let principal: string | null = null;
  const release = releaseOnceOnResponseEnd(res, () => {
    released = true;
    inProcess -= 1;
    if (principal === null) return;
    const left = (byPrincipal.get(principal) ?? 1) - 1;
    if (left <= 0) byPrincipal.delete(principal);
    else byPrincipal.set(principal, left);
  });
  return {
    claimPrincipal(key) {
      // The client left while the credential was being checked: the release has run and will not run again, so
      // counting now would hold the principal's slot for ever.
      if (released) return true;
      const held = byPrincipal.get(key) ?? 0;
      if (held >= maxInFlightPerPrincipal()) return false;
      byPrincipal.set(key, held + 1);
      principal = key;
      return true;
    },
    abandoned() {
      return released || res.destroyed === true || res.writableEnded === true;
    },
    releaseIfEnded() {
      if (res.destroyed || res.writableEnded) release();
    },
  };
}

/** The counters, for tests. */
export function inFlightStateForTests(): { process: number; principals: Record<string, number> } {
  return { process: inProcess, principals: Object.fromEntries(byPrincipal) };
}
