/**
 * #5842 (MCP scale T3; rulings QBH A, QBI A, QBJ A, Holger 2026-12-05) — the bounds on requests in flight on
 * sessionless `/mcp`: one for the process and one for each principal.
 *
 * Both are counted in this process's memory, so N instances admit N times each number (QBJ A). Bounded-resource
 * policy, not authorization.
 *
 * #6356: what is counted is the CALL, not the HTTP request. A request takes one slot for each JSON-RPC message it
 * carries, under both bounds at once, or none at all (a batch is admitted whole or refused whole). Before its credential
 * is known it holds ONE process slot, whatever it carries: authentication is work once per request, and charging every
 * message before it would let callers with no valid credential fill the process bound cheaply (#6581 security F1). The
 * rest is taken once the principal is known. A batch with more
 * messages than either bound can ever give is refused before it is counted (QGA B, Holger 2026-12-13:
 * `MCP_BATCH_TOO_LARGE`). A slot no tool call has taken is given back when the response closes. A tool call takes its
 * own slot when it starts and gives it back when its work settles, not when the response closes, so the work a client
 * that left is still counted. The work is asked to stop through an abort signal when the client leaves, and when the
 * call passes its deadline (`MCP_CALL_DEADLINE_MS`); at the deadline its slot is given back and its answer is the typed
 * `MCP_CALL_DEADLINE` refusal. Code that ignores the signal still runs to its own end after that: the bounds limit the
 * calls being answered, not work that does not look at the signal.
 */
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { mcpLog } from './mcp-log.js';
import { mcpPrincipalKey, releaseOnceOnResponseEnd, type ResponseLike } from './transportBounds.js';

export const MAX_INFLIGHT_PER_PROCESS_ENV = 'MCP_MAX_INFLIGHT_PER_PROCESS';
export const MAX_INFLIGHT_PER_PRINCIPAL_ENV = 'MCP_MAX_INFLIGHT_PER_PRINCIPAL';
export const DEFAULT_MAX_INFLIGHT_PER_PROCESS = 200;
export const DEFAULT_MAX_INFLIGHT_PER_PRINCIPAL = 50;
export const MAX_INFLIGHT_CEILING = 100_000;
/** #6356: how long a tool call may hold its slot before it is abandoned. */
export const CALL_DEADLINE_ENV = 'MCP_CALL_DEADLINE_MS';
/** A chosen starting value: no hadron tool waits on purpose, so two minutes is far past any answer that is coming. */
export const DEFAULT_CALL_DEADLINE_MS = 120_000;
export const CALL_DEADLINE_CEILING_MS = 3_600_000;

/** The refusal's own typed code (QBI A: never `RATE_LIMITED`). */
export const MCP_IN_FLIGHT_LIMIT_CODE = 'MCP_IN_FLIGHT_LIMIT';
/** `Retry-After` on the refusal, in seconds. One constant, so it says nothing about either load. */
export const IN_FLIGHT_RETRY_AFTER_SECONDS = 5;
/** One text for both bounds and every caller: it names no principal and no count, and not which bound was met. */
export const IN_FLIGHT_REFUSAL_MESSAGE = 'Too many requests in flight. Retry later.';

/** #6356 (QGA B): the refusal of a batch that no bound can ever admit. Its own code, so it is never read as "wait". */
export const MCP_BATCH_TOO_LARGE_CODE = 'MCP_BATCH_TOO_LARGE';
/** The ruled text, verbatim: no number and no wait time. */
export const BATCH_TOO_LARGE_MESSAGE = 'split the batch into smaller requests';

/** #6356 (cor:api:260:01): the typed refusal a call gets at its deadline. */
export const MCP_CALL_DEADLINE_CODE = 'MCP_CALL_DEADLINE';
/** Fixed text: no tool, argument, principal or count. It does not promise that nothing took effect, because it may have. */
export const CALL_DEADLINE_MESSAGE =
  'This call passed its deadline and its answer was abandoned. It was asked to stop, but what it had already done may have taken effect.';

/**
 * A call's answer at its deadline. The SDK answers a handler that throws an error with a numeric `code` as that JSON-RPC
 * error, `data` included, so this reaches the caller as `-32000` with `data.code = MCP_CALL_DEADLINE`: a refusal raised
 * on purpose, never the unexpected-fault shape.
 */
export class McpCallDeadlineError extends Error {
  readonly code = -32000;
  readonly data = { code: MCP_CALL_DEADLINE_CODE };
  constructor() {
    super(CALL_DEADLINE_MESSAGE);
    this.name = 'McpCallDeadlineError';
  }
}

/** A call that would start after its client left. Nothing reads the answer; it only keeps the call from running uncounted. */
export class McpRequestAbandonedError extends Error {
  readonly code = -32000;
  constructor() {
    super('The request was abandoned before this call started.');
    this.name = 'McpRequestAbandonedError';
  }
}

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
function inFlightEnv(name: string, fallback: number, ceiling = MAX_INFLIGHT_CEILING): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (n >= 1 && n <= ceiling) return n;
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

/** #6356: milliseconds, read per call, parsed like the bounds (1 to {@link CALL_DEADLINE_CEILING_MS}); no value switches it off. */
export function callDeadlineMs(): number {
  return inFlightEnv(CALL_DEADLINE_ENV, DEFAULT_CALL_DEADLINE_MS, CALL_DEADLINE_CEILING_MS);
}

/**
 * #6356 (QGA B): true when a request of `calls` messages could never be admitted, because it needs more slots than the
 * per-principal bound or the process bound holds in all. Judged on the configured numbers alone, so the answer is the
 * same for every caller and whatever is in flight.
 */
export function batchCanNeverBeAdmitted(calls: number): boolean {
  return calls > Math.min(maxInFlightPerPrincipal(), maxInFlightPerProcess());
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

/** One tool call's slot, taken from its request. */
export interface InFlightCall {
  /** Gives the slot back; only the first call counts. */
  release(): void;
}

/** The slots one admitted request holds. */
export interface InFlightSlot {
  /**
   * Once the principal is known: takes the request's other process slots and all its slots under the principal, both at
   * once or neither. Null when they were taken (or the client already left); otherwise the bound that had no room, and
   * then the request keeps only its one slot until it closes.
   */
  admitCalls(key: string): InFlightBound | null;
  /**
   * True once the client is gone and the request's untaken slots with it. Work not yet started must then not start: it
   * would be counted against neither bound.
   */
  abandoned(): boolean;
  /**
   * Called when the handler is done. `close` and `finish` do not replay, so a response that had already ended when the
   * slot was taken would otherwise never release it.
   */
  releaseIfEnded(): void;
  /** #6356: aborted when the response closes, so the work of a client that left is asked to stop. */
  readonly signal: AbortSignal;
  /**
   * #6356: moves one of the request's slots to a tool call, which then holds it until it releases it, past the response's
   * close. Null when the client has already left: the call must not start.
   */
  takeCall(): InFlightCall | null;
}

/**
 * Takes ONE process slot for the request answered by `res`, before its credential is known; null when the process bound
 * has no room. The request carries `calls` JSON-RPC messages (#6356): its other slots are taken by
 * {@link InFlightSlot.admitCalls} once the principal is known.
 */
export function admitInFlight(
  res: ResponseLike & { destroyed?: boolean; writableEnded?: boolean },
  calls = 1,
): InFlightSlot | null {
  if (!Number.isSafeInteger(calls) || calls < 1) throw new Error(`#6356: a request takes at least one slot, not ${calls}`);
  if (inProcess + 1 > maxInFlightPerProcess()) return null;
  inProcess += 1;
  /** The slots the request still holds itself: those no tool call has taken. One until {@link InFlightSlot.admitCalls}. */
  let untaken = 1;
  let released = false;
  let principal: string | null = null;
  const closed = new AbortController();
  const giveBack = (n: number): void => {
    if (n === 0) return;
    inProcess -= n;
    if (principal === null) return;
    const left = (byPrincipal.get(principal) ?? n) - n;
    if (left <= 0) byPrincipal.delete(principal);
    else byPrincipal.set(principal, left);
  };
  const release = releaseOnceOnResponseEnd(res, () => {
    released = true;
    const n = untaken;
    untaken = 0;
    giveBack(n);
    closed.abort();
  });
  return {
    admitCalls(key) {
      // The client left while the credential was being checked: the release has run and will not run again, so
      // counting now would hold the slots for ever.
      if (released) return null;
      if (principal !== null) throw new Error('#6356: a request is admitted under its principal once');
      if (inProcess + (calls - 1) > maxInFlightPerProcess()) return 'process';
      const held = byPrincipal.get(key) ?? 0;
      if (held + calls > maxInFlightPerPrincipal()) return 'principal';
      inProcess += calls - 1;
      untaken = calls;
      byPrincipal.set(key, held + calls);
      principal = key;
      return null;
    },
    abandoned() {
      return released || res.destroyed === true || res.writableEnded === true;
    },
    releaseIfEnded() {
      if (res.destroyed || res.writableEnded) release();
    },
    signal: closed.signal,
    takeCall() {
      if (released || res.destroyed === true || res.writableEnded === true) return null;
      // One slot per message: a request cannot start more calls than it carries messages.
      if (untaken === 0) throw new Error('#6356: a request started more tool calls than it took slots');
      untaken -= 1;
      let done = false;
      return {
        release() {
          if (done) return;
          done = true;
          giveBack(1);
        },
      };
    },
  };
}

/**
 * #6356: runs one tool call under its own slot and the call deadline. `run` gets the signal the work should watch: it
 * aborts when the SDK cancels the call, when the client leaves, and at the deadline. The slot is given back exactly once,
 * when the work settles or at the deadline, whichever comes first; after the deadline the work's own result or error is
 * dropped, never delivered. The tool is logged by name only.
 */
export async function runInFlightCall<T>(
  slot: InFlightSlot,
  tool: string,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const call = slot.takeCall();
  if (!call) throw new McpRequestAbandonedError();
  const deadline = new AbortController();
  const signal = AbortSignal.any(callerSignal ? [callerSignal, slot.signal, deadline.signal] : [slot.signal, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      call.release();
      deadline.abort();
      mcpLog('warn', 'mcp_call_deadline', { tool });
      reject(new McpCallDeadlineError());
    }, callDeadlineMs());
  });
  const work = (async () => run(signal))();
  void work.then(
    () => { clearTimeout(timer); call.release(); },
    () => { clearTimeout(timer); call.release(); },
  );
  return Promise.race([work, passed]);
}

/** The counters, for tests. */
export function inFlightStateForTests(): { process: number; principals: Record<string, number> } {
  return { process: inProcess, principals: Object.fromEntries(byPrincipal) };
}
