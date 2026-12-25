/**
 * #7190 — GET /capabilities lists the sign-in providers this deployment has configured (`signin-google`,
 * `signin-apple`, `signin-github`), so the portal shows only buttons that work. One definition of "configured" serves
 * the report and the `/auth/<provider>` routes, so the two cannot disagree: a provider is listed exactly when its
 * start route does not answer 503. A provider that is not configured is left out, never `false`. MCP's capabilities
 * line keeps only the deployment switches: agents do not sign in through these providers.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { switchCapabilities } from '../../modules/auth/lib/signing/surface.js';

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
});

async function listen(handler: RequestListener): Promise<string> {
  server = httpServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Every variable each provider reads, with a value that counts as set. */
const VARS = {
  google: { GOOGLE_CLIENT_ID: 'g-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'g-secret' },
  apple: { APPLE_CLIENT_ID: 'com.example.signin', APPLE_TEAM_ID: 'TEAM000001', APPLE_KEY_ID: 'KEY0000001', APPLE_PRIVATE_KEY: 'pem' },
  github: { GITHUB_OAUTH_APP_CLIENT_ID: 'gh-client', GITHUB_OAUTH_APP_CLIENT_SECRET: 'gh-secret' },
} as const;
type Provider = keyof typeof VARS;
const ALL_VARS = Object.values(VARS).flatMap((v) => Object.keys(v));

/** Set exactly `set` (every other provider variable unset), then boot the real server. */
async function boot(set: Record<string, string>): Promise<string> {
  for (const name of ALL_VARS) vi.stubEnv(name, set[name]);
  return listen((await createServer()) as unknown as RequestListener);
}

async function capabilities(base: string): Promise<string[]> {
  const r = await fetch(`${base}/capabilities`);
  expect(r.status).toBe(200);
  return ((await r.json()) as { capabilities: string[] }).capabilities;
}

/** The start route, on the portal-handoff path (a client_state), with redirects not followed. */
async function start(base: string, provider: Provider): Promise<number> {
  const r = await fetch(`${base}/auth/${provider}?client_state=${'c'.repeat(64)}`, { redirect: 'manual' });
  await r.arrayBuffer();
  return r.status;
}

const only = (...ps: Provider[]) => Object.assign({}, ...ps.map((p) => VARS[p])) as Record<string, string>;
const without = (p: Provider, name: string) => {
  const vars: Record<string, string> = { ...VARS[p] };
  delete vars[name];
  return vars;
};

const CASES: Array<[string, Record<string, string>, string[]]> = [
  ['none configured', {}, []],
  ['Google only (the Micromentor server)', only('google'), ['signin-google']],
  ['Apple only', only('apple'), ['signin-apple']],
  ['GitHub only', only('github'), ['signin-github']],
  ['all three', only('google', 'apple', 'github'), ['signin-google', 'signin-apple', 'signin-github']],
  ['Google without its secret', without('google', 'GOOGLE_CLIENT_SECRET'), []],
  ['Apple without its private key', without('apple', 'APPLE_PRIVATE_KEY'), []],
  ['GitHub without its secret (the callback cannot exchange the code)', without('github', 'GITHUB_OAUTH_APP_CLIENT_SECRET'), []],
  ['GitHub without its client id', without('github', 'GITHUB_OAUTH_APP_CLIENT_ID'), []],
];

describe('#7190 GET /capabilities lists the configured sign-in providers', () => {
  it.each(CASES)('%s: the listed providers are exactly those whose start route does not answer 503', async (_name, set, expected) => {
    await cleanDb(db);
    const base = await boot(set);
    const tokens = await capabilities(base);
    expect(tokens.filter((t) => t.startsWith('signin-'))).toEqual(expected);
    for (const provider of Object.keys(VARS) as Provider[]) {
      const status = await start(base, provider);
      if (expected.includes(`signin-${provider}`)) expect(status, provider).toBe(302);
      else expect(status, provider).toBe(503);
    }
  });

  it('the sign-in tokens follow the switch tokens, and the switches are unchanged', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    await cleanDb(db);
    const base = await boot(only('github', 'google'));
    const switches = switchCapabilities();
    expect(switches).not.toEqual([]); // the stubs above turn switches on, so the prefix is not vacuous
    expect(await capabilities(base)).toEqual([...switches, 'signin-google', 'signin-github']);
  });

  it('MCP\'s capabilities line carries no sign-in token: agents do not sign in through these providers', async () => {
    await cleanDb(db);
    const base = await boot(only('google', 'apple', 'github'));
    expect(await capabilities(base)).toEqual(['signin-google', 'signin-apple', 'signin-github']);
    const user = await db.user.create({ data: { handle: 'caps-7190', roles: [] } });
    const headers = { authorization: `Bearer ${await signJwt({ sub: user.id, roles: [] })}` };
    const client = new Client({ name: 'caps-7190', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
      const info = await client.callTool({ name: 'amalit_server_info', arguments: {} });
      const text = (info.content as Array<{ text: string }>).map((c) => c.text).join('\n');
      const line = /^capabilities: (.*)$/m.exec(text)?.[1];
      expect(line, 'the capabilities line').toBeDefined();
      expect((line ?? '').split(', ').filter((t) => t.startsWith('signin-'))).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
