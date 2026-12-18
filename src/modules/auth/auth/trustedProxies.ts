/**
 * hadron-server#7195 — the operator's own proxies, trusted in addition to Cloudflare's ranges.
 *
 * In production the server believes `X-Forwarded-For` / `X-Forwarded-Proto` only from Cloudflare's published ranges
 * (cloudflare-ips.ts). A server behind its own reverse proxy (Caddy or nginx on the same host, every self-hosted
 * install) then sees that proxy as `req.ip` for every request, so every user shares one per-IP rate bucket.
 * `TRUSTED_PROXIES` names those proxies: a comma-separated list of IP addresses or prefix-length CIDR ranges.
 *
 * The parse is strict on purpose, because an entry decides whose word about a client's address the server takes:
 * - only an address or `<address>/<prefix>`; Express's keywords (`loopback`, `linklocal`, `uniquelocal`), `true`, hop
 *   counts and netmask forms are refused, so the value always says exactly which hosts it trusts;
 * - a `/0` range (`0.0.0.0/0`, `::/0`) is refused: it would trust everyone, which production never does;
 * - any bad entry refuses boot, naming the entry (no silent fallback).
 * Unset or empty is an empty list: the trust is exactly what it was before this setting.
 */
import { isIP } from 'node:net';
import type { Express } from 'express';
import { initCloudflareIps, type InitOptions } from './cloudflare-ips.js';

export class TrustedProxiesError extends Error {
  constructor(entry: string, why: string) {
    super(`TRUSTED_PROXIES: ${JSON.stringify(entry)} ${why}. Each entry is an IP address or a CIDR range such as 10.0.0.0/24 or ::1/128.`);
    this.name = 'TrustedProxiesError';
  }
}

/** The entries of a `TRUSTED_PROXIES` value, each checked; throws TrustedProxiesError on the first bad one. */
export function parseTrustedProxies(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const out: string[] = [];
  for (const piece of raw.split(',')) {
    const entry = piece.trim();
    if (entry === '') throw new TrustedProxiesError(piece, 'is empty (a stray comma)');
    const slash = entry.indexOf('/');
    const address = slash === -1 ? entry : entry.slice(0, slash);
    const family = address.includes('%') ? 0 : isIP(address); // an IPv6 zone (`fe80::1%eth0`) is no address Express compares
    if (family === 0) throw new TrustedProxiesError(entry, 'is not an IP address or CIDR range');
    if (slash !== -1) {
      const prefix = entry.slice(slash + 1);
      const max = family === 4 ? 32 : 128;
      if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max) {
        throw new TrustedProxiesError(entry, `has a prefix length that is not a whole number from 1 to ${max}`);
      }
      if (Number(prefix) === 0) throw new TrustedProxiesError(entry, 'would trust every address; list the proxies themselves');
    }
    out.push(entry);
  }
  return out;
}

/**
 * Express's `trust proxy` value in production: Cloudflare's ranges, then the operator's own proxies. Never `true`.
 * With no `TRUSTED_PROXIES` this is the Cloudflare list exactly as before #7195.
 */
export function productionTrustProxy(cloudflare: { ipv4_cidrs: string[]; ipv6_cidrs: string[] }, trusted: readonly string[]): string[] {
  return [...cloudflare.ipv4_cidrs, ...cloudflare.ipv6_cidrs, ...trusted];
}

/**
 * Sets the app's `trust proxy` at boot (createServer). `TRUSTED_PROXIES` is parsed in every environment, so a bad entry
 * refuses boot on staging and in dev too. Production trusts Cloudflare's ranges plus the listed proxies; elsewhere the
 * trust stays `true`, as before #7195. `cloudflare` passes options to initCloudflareIps (tests stub its fetch).
 */
export async function applyTrustProxy(
  app: Pick<Express, 'set'>,
  env: { NODE_ENV?: string; TRUSTED_PROXIES?: string } = process.env,
  cloudflare: InitOptions = {},
): Promise<void> {
  const trusted = parseTrustedProxies(env.TRUSTED_PROXIES);
  if (env.NODE_ENV !== 'production') {
    app.set('trust proxy', true);
    return;
  }
  app.set('trust proxy', productionTrustProxy(await initCloudflareIps(cloudflare), trusted));
  if (trusted.length) console.info(`[trust-proxy] trusting TRUSTED_PROXIES as well as Cloudflare's ranges: ${trusted.join(', ')}`);
}
