/**
 * amalit-server#9470 (follow-up to #9467 / #9438): a user whose only passkey is enrolled under another RP ID registers a first
 * passkey over HTTP, options then finish. The route hands `bindFirstRegistration` (options) and `finishRegistration` (finish)
 * the RP ID from `passkeyRpId()`; this pins that the two steps use the SAME, current one. A route that passed any other RP ID
 * to either call would count the stale passkey as the user's own and refuse (has-passkey at options, a refusal at finish).
 * The library calls are pinned in src/modules/auth/lib/passkeys/registrationOtherRp9438.test.ts; this is the route wiring.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey } from '../../modules/auth/test/softPasskey.js';

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';
const OLD_RP = 'old.example.test';
const realFetch = globalThis.fetch;
let server: Server | undefined;
let base: string;
let ana: string;

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  ana = (await db.user.create({ data: { handle: 'rp-http-ana', githubId: 5252, identityProvider: 'GITHUB', roles: [] } })).id;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gh-token' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 5252, login: 'gh-5252', name: null, avatar_url: '' });
    return realFetch(input, init);
  });
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cookieNamed = (r: Response, name: string) => (r.headers.getSetCookie?.() ?? [r.headers.get('set-cookie') ?? ''])
  .map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`)) ?? '';
const post = (path: string, body: unknown, cookie?: string) =>
  realFetch(`${base}${path}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body ?? {}),
  });

/** #9582: a status assertion that names the step, so a failure says which route broke (options or finish), not only "403 to be 200". */
const expectStep = (res: Response, step: 'options (/passkeys/register/start)' | 'finish (/passkeys/register/finish)') =>
  expect(res.status, `the ${step} step answered ${res.status}, not 200`).toBe(200);

/** A confirmed GitHub fresh sign-in in one browser; returns that browser's sign-in cookie. */
async function signInLeg(): Promise<string> {
  const start = await realFetch(`${base}/passkeys/sign-in/github/start`, {
    method: 'POST', redirect: 'manual', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: 'next=register',
  });
  const browser = cookieNamed(start, 'amalit_ceremony_browser');
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const cb = await realFetch(`${base}/auth/github/callback?code=c&state=${state}`, { redirect: 'manual' });
  const leg = cookieNamed(cb, 'amalit_ceremony_leg');
  const ok = await realFetch(`${base}/passkeys/sign-in/confirm`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie: `${browser}; ${leg}` }, body: '',
  });
  expect(ok.status).toBe(200);
  return browser;
}

describe('a first passkey over HTTP for a user whose only passkey is under another RP ID', () => {
  it('options then finish use the same current RP ID: the stale passkey does not block either step', async () => {
    const stale = await insertSoftPasskey(db, ana, softPasskey(), { rpId: OLD_RP });
    const browser = await signInLeg();
    const ch = await post('/passkeys/register/challenge', {});
    expect(ch.status).toBe(200);
    const { ceremonyId } = await ch.json() as { ceremonyId: string };
    const cookies = `${cookieNamed(ch, 'amalit_ceremony')}; ${browser}`;

    // Options: the route asks bindFirstRegistration under the current RP ID, so the stale passkey does not count.
    const start = await post('/passkeys/register/start', { ceremonyId }, cookies);
    expectStep(start, 'options (/passkeys/register/start)');
    const opts = await start.json() as { publicKey: { challenge: string; rp: { id: string }; excludeCredentials: unknown[] }; account: { handle: string } };
    expect(opts.account.handle).toBe('rp-http-ana');
    expect(opts.publicKey).toMatchObject({ rp: { id: RP }, excludeCredentials: [] });

    // Finish: the route asks finishRegistration under the same RP ID, so the ceremony completes as a first passkey.
    const key = softPasskey();
    const response = key.create({ rawChallenge: Buffer.from(opts.publicKey.challenge, 'base64url'), origin: ORIGIN, rpId: RP });
    const fin = await post('/passkeys/register/finish', { ceremonyId, response, label: 'Laptop' }, cookies);
    expectStep(fin, 'finish (/passkeys/register/finish)');
    expect(await fin.json()).toMatchObject({ ok: true, kind: 'first' });

    const rows = await db.$queryRaw<Array<{ enrollment_rp_id: string }>>`
      SELECT enrollment_rp_id FROM passkey_credentials WHERE owner_id = ${ana} AND id <> ${stale} AND revoked_at IS NULL`;
    expect(rows.map((r) => r.enrollment_rp_id)).toEqual([RP]);
    // The stale passkey is left as it was.
    expect((await db.$queryRaw<Array<{ revoked_at: Date | null }>>`SELECT revoked_at FROM passkey_credentials WHERE id = ${stale}`)[0].revoked_at).toBeNull();
  });
});
