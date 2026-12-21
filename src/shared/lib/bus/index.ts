/**
 * Bus entry point (spec 039 Phase 1).
 *
 * `getBusClient()` is the ONLY way features obtain a bus handle:
 *   - `NATS_URL` set   → a lazily-connected, process-wide NATS client.
 *   - `NATS_URL` unset → `null`, always. The open core runs standalone
 *     (D-2026-06-17-004): features MUST degrade to their DB-backed sweep
 *     loops when this returns null — absence of a broker never breaks boot
 *     or the API.
 *
 * Env:
 *   NATS_URL    e.g. nats://172.17.0.1:4222 (alpha: the Docker bridge
 *               gateway — NATS runs bare-metal on the host) or
 *               nats://localhost:4222 (compose `nats` service in dev).
 *   NATS_TOKEN  static-token auth (D-2026-06-11-007 V1 tier). Optional in
 *               dev; required on alpha once the ops checklist lands.
 */

import { log } from '../log/index.js';
import { NatsBusClient } from './natsBusClient.js';
import type { BusClient } from './types.js';

export type { BusClient, BusMessage, BusPublishOpts, BusQueueHandler } from './types.js';
export { NotImplementedError } from './types.js';

let clientPromise: Promise<BusClient | null> | null = null;

/**
 * amalit-server#7149: what a log line may say about `NATS_URL`: the host and port of each server, comma-joined, and
 * nothing else. A NATS URL may carry a user, a password or a token (`nats://user:pass@host`, `nats://token@host`) and
 * a query, so the URL itself never reaches a line, and neither does any part of it whose place is in doubt: a server
 * is written as `unparseable`, never as itself, when
 * - the text before its last `@` holds `/`, `?` or `#` (an unencoded slash in a token, or an `@` in a path or query:
 *   `new URL` would end the authority early and read the start of the credential as the host);
 * - it has no `@` while another server of the URL has one (a comma inside a credential splits it into two pieces;
 *   a list that mixes servers with and without credentials loses the host of the bare ones, on purpose);
 * - its host does not parse.
 * A server without a scheme is read as `nats://`.
 */
export function natsHostsOf(url: string): string {
  const anyCredentials = url.includes('@');
  const hosts = url.split(',').map((server) => server.trim()).filter(Boolean).map((server) => {
    const rest = server.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const at = rest.lastIndexOf('@');
    if (at < 0 ? anyCredentials : /[/?#]/.test(rest.slice(0, at))) return 'unparseable';
    const hostPart = rest.slice(at + 1).split(/[/?#]/, 1)[0];
    if (!hostPart) return 'unparseable';
    try {
      return new URL(`nats://${hostPart}`).host || 'unparseable';
    } catch {
      return 'unparseable';
    }
  });
  return hosts.length ? hosts.join(',') : 'unparseable';
}

export function getBusClient(): Promise<BusClient | null> {
  if (clientPromise) return clientPromise;
  const url = process.env.NATS_URL;
  if (!url) {
    clientPromise = Promise.resolve(null);
    return clientPromise;
  }
  // #7149: both lines name the host at most (natsHostsOf), and the error by its name and code only (the logger's
  // serializer): a connection error's message can repeat the URL.
  clientPromise = NatsBusClient.connect(url, process.env.NATS_TOKEN).then((client) => {
    log.info({ event: 'bus.connected', nats_hosts: natsHostsOf(url) }, 'connected to NATS');
    return client;
  }, (err: unknown) => {
    // Configured but unreachable: log, return null for THIS call (features
    // fall back to their sweep loops) and CLEAR the cache so the next
    // getBusClient() call retries — a broker that boots after us gets picked
    // up without a process restart. Callers are periodic (boot + sweep
    // loops), so retry frequency is naturally bounded; an established-then-
    // lost connection is instead handled by the NATS client's own infinite
    // reconnect. Never throw past this boundary. (PR-462 review: policy made
    // explicit — retry-on-next-call, not fail-for-process-lifetime.)
    // The serializer reduces an Error only; anything else thrown is named by its type, never written.
    log.error({
      event: 'bus.connect_failed', nats_hosts: natsHostsOf(url), err: err instanceof Error ? err : { thrown: typeof err },
    }, 'could not connect to NATS');
    clientPromise = null;
    return null;
  });
  return clientPromise;
}

/** Close and forget the process-wide client (shutdown + tests). */
export async function closeBusClient(): Promise<void> {
  const p = clientPromise;
  clientPromise = null;
  const client = p ? await p : null;
  if (client) {
    await client.close().catch((err) => console.error('[bus] close error:', err));
  }
}
