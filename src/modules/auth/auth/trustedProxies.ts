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
 * - a range broader than MIN_PREFIX (IPv4 /8, IPv6 /32) is refused: `/0` would trust everyone, and two `/1` halves
 *   would too (Riana and Joshua, #7197 F1);
 * - an IPv6 entry that overlaps the IPv4-mapped space (`::ffff:0:0/96`) or the IPv4-compatible space (`::/96`) is
 *   refused, the loopback `::1` alone excepted: Express (proxy-addr) matches an IPv4 client against an IPv6 range
 *   through its mapped form, so `::ffff:0:0/96` or `0:0:0:0:0:1::/80` would trust every IPv4 address. Write the IPv4
 *   form instead;
 * - any bad entry refuses boot, naming the entry (no silent fallback).
 * Unset or empty is an empty list: the trust is exactly what it was before this setting.
 */
import { BlockList, isIP } from 'node:net';
import type { Express } from 'express';
import { parseSharedFormAddresses } from '../lib/rateLimit/index.js';
import { initCloudflareIps, type InitOptions } from './cloudflare-ips.js';

export class TrustedProxiesError extends Error {
  constructor(entry: string, why: string) {
    super(`TRUSTED_PROXIES: ${JSON.stringify(entry)} ${why}. Each entry is an IP address or a CIDR range such as 10.0.0.0/24 or ::1/128.`);
    this.name = 'TrustedProxiesError';
  }
}

/** The shortest prefix length allowed per family, i.e. the widest range: a broader range is refused. */
export const MIN_PREFIX = { 4: 8, 6: 32 } as const;

const subnet = (address: string, prefix: number) => { const b = new BlockList(); b.addSubnet(address, prefix, 'ipv6'); return b; };
const IPV4_MAPPED = subnet('::ffff:0:0', 96);
const IPV4_COMPATIBLE = subnet('::', 96);
const LOOPBACK = subnet('::1', 128);

/**
 * Which of the two IPv4 spaces the IPv6 range address/prefix shares an address with, or null. A range overlaps a /96
 * block when it contains the block's base address or its own address lies inside the block. `::1` alone is allowed.
 */
function ipv4SpaceOverlap(address: string, prefix: number): 'mapped' | 'compatible' | null {
  if (prefix === 128 && LOOPBACK.check(address, 'ipv6')) return null;
  const range = subnet(address, prefix);
  if (IPV4_MAPPED.check(address, 'ipv6') || range.check('::ffff:0:0', 'ipv6')) return 'mapped';
  if (IPV4_COMPATIBLE.check(address, 'ipv6') || range.check('::', 'ipv6')) return 'compatible';
  return null;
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
    const max = family === 4 ? 32 : 128;
    let prefix = max;
    if (slash !== -1) {
      const written = entry.slice(slash + 1);
      if (!/^\d{1,3}$/.test(written) || Number(written) > max) {
        throw new TrustedProxiesError(entry, `has a prefix length that is not a whole number from 1 to ${max}`);
      }
      prefix = Number(written);
      if (prefix === 0) throw new TrustedProxiesError(entry, 'would trust every address; list the proxies themselves');
      if (prefix < MIN_PREFIX[family as 4 | 6]) {
        throw new TrustedProxiesError(entry, `is broader than /${MIN_PREFIX[family as 4 | 6]}, the widest range a proxy list may name; list the proxies themselves`);
      }
    }
    const overlap = family === 6 ? ipv4SpaceOverlap(address, prefix) : null;
    if (overlap === 'mapped') {
      throw new TrustedProxiesError(entry, 'overlaps the IPv4-mapped IPv6 space (::ffff:0:0/96), which Express matches against IPv4 clients; write the IPv4 address or range instead');
    }
    if (overlap === 'compatible') {
      throw new TrustedProxiesError(entry, 'overlaps the IPv4-compatible IPv6 space (::/96), where only the loopback ::1 may be listed');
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
  env: { NODE_ENV?: string; TRUSTED_PROXIES?: string; PUBLIC_FORM_SHARED_ADDRESSES?: string } = process.env,
  cloudflare: InitOptions = {},
): Promise<void> {
  const trusted = parseTrustedProxies(env.TRUSTED_PROXIES);
  // A bad shared-address entry refuses boot in every environment, like a bad TRUSTED_PROXIES entry.
  parseSharedFormAddresses(env.PUBLIC_FORM_SHARED_ADDRESSES);
  if (env.NODE_ENV !== 'production') {
    app.set('trust proxy', true);
    // #7197 blind F4: say so, or an operator who sets it on a non-production server expects it to narrow the trust.
    if (trusted.length) console.info('[trust-proxy] TRUSTED_PROXIES is valid but has no effect outside production: every proxy is trusted here.');
    return;
  }
  app.set('trust proxy', productionTrustProxy(await initCloudflareIps(cloudflare), trusted));
  if (trusted.length) console.info(`[trust-proxy] trusting TRUSTED_PROXIES as well as Cloudflare's ranges: ${trusted.join(', ')}`);
}
