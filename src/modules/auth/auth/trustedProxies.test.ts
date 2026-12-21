/**
 * amalit-server#7195 — TRUSTED_PROXIES: the operator's own proxies, trusted in addition to Cloudflare's ranges.
 *
 * The requests below reach a real Express app over HTTP from 127.0.0.1, so the TCP peer is always loopback: loopback
 * plays the operator's proxy (Caddy on the same host). Listed, it is believed; unlisted, its X-Forwarded-For is
 * ignored and req.ip is the peer itself.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyTrustProxy, parseTrustedProxies, productionTrustProxy, TrustedProxiesError } from './trustedProxies.js';
import { _resetCloudflareIpsForTesting } from './cloudflare-ips.js';

const CLOUDFLARE = { ipv4_cidrs: ['173.245.48.0/20'], ipv6_cidrs: ['2400:cb00::/32'] };
const CLIENT = '198.51.100.7';
const CF_EDGE = '173.245.48.1';

describe('parseTrustedProxies', () => {
  it('unset or blank is an empty list (trust exactly as before)', () => {
    expect(parseTrustedProxies(undefined)).toEqual([]);
    expect(parseTrustedProxies('')).toEqual([]);
    expect(parseTrustedProxies('   ')).toEqual([]);
  });

  it('takes addresses and prefix CIDRs, IPv4 and IPv6, explicit loopback included, trimming spaces', () => {
    expect(parseTrustedProxies(' 127.0.0.1, ::1 ,10.0.0.0/24,fd00::/32, 192.0.2.5/32,2001:db8::7')).toEqual([
      '127.0.0.1', '::1', '10.0.0.0/24', 'fd00::/32', '192.0.2.5/32', '2001:db8::7',
    ]);
    expect(parseTrustedProxies('127.0.0.1/32,::1/128')).toEqual(['127.0.0.1/32', '::1/128']);
    // The widest ranges allowed (MIN_PREFIX): IPv4 /8, IPv6 /32.
    expect(parseTrustedProxies('10.0.0.0/8,2001:db8::/32')).toEqual(['10.0.0.0/8', '2001:db8::/32']);
  });

  it.each([
    ['loopback', 'is not an IP address'],
    ['linklocal', 'is not an IP address'],
    ['uniquelocal', 'is not an IP address'],
    ['true', 'is not an IP address'],
    ['2', 'is not an IP address'],
    ['caddy.internal', 'is not an IP address'],
    ['10.0.0.0/255.0.0.0', 'prefix length'],
    ['10.0.0.0/33', 'prefix length'],
    ['::1/129', 'prefix length'],
    ['10.0.0.0/', 'prefix length'],
    ['10.0.0.0/-1', 'prefix length'],
    ['10.0.0.0/8/8', 'prefix length'],
    ['0.0.0.0/0', 'would trust every address'],
    ['::/0', 'would trust every address'],
    ['10.0.0.0/00', 'would trust every address'],
    ['fe80::1%eth0', 'is not an IP address'],
    ['300.0.0.1', 'is not an IP address'],
    // #7197 F1 (Riana, Joshua): ranges that trust every IPv4 client without being written /0.
    ['0.0.0.0/1', 'is broader than /8'],
    ['128.0.0.0/1', 'is broader than /8'],
    ['10.0.0.0/7', 'is broader than /8'],
    ['::/1', 'is broader than /32'],
    ['2000::/31', 'is broader than /32'],
    ['fd00::/8', 'is broader than /32'],
    ['::ffff:0:0/96', 'IPv4-mapped'],
    ['::ffff:10.0.0.0/80', 'IPv4-mapped'],
    ['::ffff:10.0.0.0/120', 'IPv4-mapped'],
    ['::ffff:10.1.2.3', 'IPv4-mapped'],
    ['0:0:0:0:0:1::/80', 'IPv4-mapped'],
    ['::/96', 'IPv4-compatible'],
    ['::10.0.0.1', 'IPv4-compatible'],
    ['::', 'IPv4-compatible'],
    ['::1/127', 'IPv4-compatible'],
    // #7199: only the range-contains-`::` arm catches this one (its own address is outside ::/96).
    ['::ff:0:0/88', 'IPv4-compatible'],
  ])('refuses %j, naming it', (entry, why) => {
    let error: unknown;
    try { parseTrustedProxies(`127.0.0.1,${entry}`); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(TrustedProxiesError);
    expect((error as Error).message).toContain(JSON.stringify(entry));
    expect((error as Error).message).toContain(why);
  });

  it('refuses a stray comma', () => {
    expect(() => parseTrustedProxies('127.0.0.1,,::1')).toThrow(TrustedProxiesError);
    expect(() => parseTrustedProxies('127.0.0.1,')).toThrow(/stray comma/);
  });
});

describe('why the IPv6 refusals exist (a canary on Express\'s proxy-addr)', () => {
  // If this ever fails, Express stopped matching IPv4 clients through IPv6 ranges and the IPv4-space refusals above
  // could be relaxed; until then they are what stops an IPv6 entry from trusting every IPv4 client (#7197 F1).
  it('an IPv6 range over the IPv4-mapped space trusts any IPv4 client; a plain IPv6 range does not', () => {
    const app = express();
    const trusts = (range: string, client: string) => { app.set('trust proxy', [range]); return (app.get('trust proxy fn') as (a: string, i: number) => boolean)(client, 0); };
    expect(trusts('::ffff:0:0/96', '8.8.8.8')).toBe(true);
    expect(trusts('0:0:0:0:0:1::/80', '8.8.8.8')).toBe(true);
    expect(trusts('2001:db8::/32', '8.8.8.8')).toBe(false);
    expect(trusts('::1', '127.0.0.1')).toBe(false);
  });
});

describe('applyTrustProxy at boot', () => {
  const settings = () => { const set = vi.fn(); return { app: { set } as never, set }; };
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'trusted-proxies-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  afterEach(() => { _resetCloudflareIpsForTesting(); vi.restoreAllMocks(); });
  const cloudflare = () => ({
    cachePath: join(dir, 'cf.json'), skipRefresh: true,
    fetchImpl: (async () => new Response(JSON.stringify({ success: true, result: CLOUDFLARE }), { status: 200 })) as unknown as typeof fetch,
  });

  it('production, unset: exactly Cloudflare\'s ranges, as before', async () => {
    const { app, set } = settings();
    await applyTrustProxy(app, { NODE_ENV: 'production' }, cloudflare());
    expect(set).toHaveBeenCalledWith('trust proxy', ['173.245.48.0/20', '2400:cb00::/32']);
  });

  it('production, set: Cloudflare\'s ranges and the listed proxies, never true', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { app, set } = settings();
    await applyTrustProxy(app, { NODE_ENV: 'production', TRUSTED_PROXIES: '127.0.0.1, ::1' }, cloudflare());
    expect(set).toHaveBeenCalledWith('trust proxy', ['173.245.48.0/20', '2400:cb00::/32', '127.0.0.1', '::1']);
  });

  it('outside production the trust stays true, and a bad entry still refuses boot there', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { app, set } = settings();
    await applyTrustProxy(app, { NODE_ENV: 'development', TRUSTED_PROXIES: '127.0.0.1' }, cloudflare());
    expect(set).toHaveBeenCalledWith('trust proxy', true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('no effect outside production'));
    await expect(applyTrustProxy(settings().app, { NODE_ENV: 'development', TRUSTED_PROXIES: 'loopback' }, cloudflare())).rejects.toThrow(TrustedProxiesError);
  });

  it('production with a bad entry refuses before anything is set or fetched', async () => {
    const { app, set } = settings();
    const fetchImpl = vi.fn();
    await expect(applyTrustProxy(app, { NODE_ENV: 'production', TRUSTED_PROXIES: '0.0.0.0/0' }, { ...cloudflare(), fetchImpl: fetchImpl as never }))
      .rejects.toThrow(TrustedProxiesError);
    expect(set).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('who the server believes about the client address', () => {
  const servers: Server[] = [];
  afterAll(async () => { await Promise.all(servers.map((s) => new Promise((r) => { s.close(r); s.closeAllConnections(); }))); });

  /** An app trusting what production trusts with this TRUSTED_PROXIES value; answers its req.ip and req.protocol. */
  async function serverTrusting(trustedProxies: string | undefined): Promise<string> {
    const app = express();
    app.set('trust proxy', productionTrustProxy(CLOUDFLARE, parseTrustedProxies(trustedProxies)));
    app.get('/', (req, res) => { res.json({ ip: req.ip, protocol: req.protocol }); });
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }
  const ask = async (url: string, forwardedFor: string) =>
    (await fetch(url, { headers: { 'x-forwarded-for': forwardedFor, 'x-forwarded-proto': 'https' } })).json() as Promise<{ ip: string; protocol: string }>;
  const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::ffff:127.0.0.1';

  it('through a listed proxy the client address and scheme come from the forwarded headers', async () => {
    const answer = await ask(await serverTrusting('127.0.0.1,::1'), CLIENT);
    expect(answer).toEqual({ ip: CLIENT, protocol: 'https' });
  });

  it('through an unlisted proxy they do not: req.ip is the proxy', async () => {
    const answer = await ask(await serverTrusting('10.0.0.5'), CLIENT);
    expect(isLoopback(answer.ip)).toBe(true);
    expect(answer.protocol).toBe('http');
  });

  it('unset: a peer outside Cloudflare\'s ranges cannot spoof X-Forwarded-For, as before', async () => {
    const answer = await ask(await serverTrusting(undefined), CLIENT);
    expect(isLoopback(answer.ip)).toBe(true);
    expect(answer.protocol).toBe('http');
  });

  it('Cloudflare then the listed proxy: the client is found past both trusted hops', async () => {
    const answer = await ask(await serverTrusting('127.0.0.1'), `${CLIENT}, ${CF_EDGE}`);
    expect(answer.ip).toBe(CLIENT);
  });

  it('a spoofed hop the client wrote is not followed: the walk stops at the first untrusted address', async () => {
    // The client sent "X-Forwarded-For: 192.0.2.66" itself; the listed proxy appended the address it saw (203.0.113.9,
    // not Cloudflare). 203.0.113.9 is untrusted, so the spoofed 192.0.2.66 is never reached.
    const answer = await ask(await serverTrusting('127.0.0.1'), '192.0.2.66, 203.0.113.9');
    expect(answer.ip).toBe('203.0.113.9');
  });
});
