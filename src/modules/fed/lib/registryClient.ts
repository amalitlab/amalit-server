/** amalit-server#8921 — this server's one client of the registry, and how its failures reach a caller. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { RegistryClient, RegistryClientError } from '@amalit/registry-client';
import { log } from '../../../shared/lib/log/index.js';
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';
import { activeRegistryConfig, type RegistryConfig } from '../../../shared/lib/registryConfig.js';

/** The registry cannot serve this server, and no caller can do anything about which way. */
const UNAVAILABLE: ReadonlySet<string> = new Set(['REGISTRY_UNAVAILABLE', 'RATE_LIMITED']);
/** The same, and only this server's admin can act: the server's state at the registry, its key, its clock, its limit. */
const TELL_ADMIN: ReadonlySet<string> = new Set([
  'SERVER_SUSPENDED', 'SERVER_NOT_JOINED', 'SERVER_REVOKED', 'KEY_NOT_ACTIVE',
  'UNAUTHENTICATED', 'REQUEST_SIGNATURE_INVALID', 'REQUEST_EXPIRED', 'CLAIM_LIMIT_REACHED',
]);
const ADMIN_LINE_EVERY_MS = 60_000;

/**
 * The registry refused a reserve for the day's claim limit (amalit-server#8930). It is a `RegistryUnavailable` to every caller that does not ask
 * (a sign-up fails as it always did); the backfill asks, to stop cleanly and say that the registry's operator must raise the limit.
 */
export class ClaimLimitReached extends RegistryUnavailable {}

/** The signal of the call being made (amalit-server#9393): the client has no per-call signal, so the one `fetch` it is given reads it from here. */
const callSignal = new AsyncLocalStorage<AbortSignal>();

let client: RegistryClient | null = null;
let lastAdminLineAt: number | null = null;

/** The one place a registry client is built from the settings: the server's own client and the key script (#9288). It signs with the first key. */
export function buildRegistryClient(config: RegistryConfig, fetchImpl?: typeof fetch): RegistryClient {
  return new RegistryClient({
    registryUrl: config.url,
    serverId: config.serverId,
    key: config.keys[0],
    // Late-bound, as the client's own default is: a test that swaps `globalThis.fetch` after the client was built is still heard.
    fetch: (input, init) => {
      const signal = callSignal.getStore();
      const send = fetchImpl ?? globalThis.fetch;
      return send(input, signal ? { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal } : init);
    },
    // The settings admit `http` for localhost outside production only; the builder holds to the same rule, so an http address that is
    // not localhost is refused by the client even if a caller hands it one (#9316).
    allowInsecureHttp: new URL(config.url).protocol === 'http:' && new URL(config.url).hostname === 'localhost',
  });
}

/** null on an island. Built once, from the settings, on first use. */
export function getRegistryClient(): RegistryClient | null {
  if (client) return client;
  const config = activeRegistryConfig();
  if (!config) return null;
  client = buildRegistryClient(config);
  return client;
}

/** Puts `value` in the client's place; null makes the next use read the settings again. Forgets the last admin line. */
export function setRegistryClientForTests(value: RegistryClient | null): void {
  client = value;
  lastAdminLineAt = null;
}

/**
 * Runs one registry call. A refusal the caller can handle (`NAME_TAKEN`, ...) passes through unchanged. With `signal`, aborting it
 * ends the request on the wire (a transport failure, so `RegistryUnavailable`): the caller that gave up does not leave it running.
 * `keep` names codes the caller answers itself, which pass through unchanged even when they would be folded into `RegistryUnavailable`
 * (`RATE_LIMITED` for the suspend calls, amalit-server#8935).
 */
export async function callRegistry<T>(fn: (registry: RegistryClient) => Promise<T>, opts: { signal?: AbortSignal; keep?: readonly string[] } = {}): Promise<T> {
  const registry = getRegistryClient();
  if (!registry) throw new Error('callRegistry on a server that has not joined a registry: ask registryMode first.');
  try {
    return await (opts.signal ? callSignal.run(opts.signal, () => fn(registry)) : fn(registry));
  } catch (error) {
    if (!(error instanceof RegistryClientError)) throw error;
    if (opts.keep?.includes(error.code)) throw error;
    if (TELL_ADMIN.has(error.code)) {
      const now = Date.now();
      if (lastAdminLineAt === null || now - lastAdminLineAt >= ADMIN_LINE_EVERY_MS) {
        lastAdminLineAt = now;
        log.error({ event: 'fed.registry.refused', code: error.code });
      }
    } else if (!UNAVAILABLE.has(error.code)) {
      throw error;
    }
    throw error.code === 'CLAIM_LIMIT_REACHED' ? new ClaimLimitReached() : new RegistryUnavailable();
  }
}
