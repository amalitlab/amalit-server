/**
 * #7745 F4: `validateRequest` of the authorize CSRF utilities adopts the former cookie as the two other functions do
 * (#4534), so a caller that checks a request by hand gets the answer the middleware gives. NODE lane, a real express app.
 */
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { Server } from 'node:http';
import { buildAuthorizeCsrfProtection } from './oauth.js';

const csrf = buildAuthorizeCsrfProtection();
// An unsigned token is enough: the session identifier is read with decodeJwt, not verified (the handler verifies, see oauth.ts).
const jwt = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"sub":"user-7745"}').toString('base64url')}.x`;
const SESSION = `amalit_token=${jwt}`;

let server: Server | undefined;
afterEach(async () => { if (server) await new Promise((resolve) => server!.close(resolve)); server = undefined; });

async function boot(): Promise<string> {
  const app = express();
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false }));
  app.get('/token', (req, res) => { res.json({ token: csrf.generateCsrfToken(req, res) }); });
  app.post('/by-hand', (req, res) => { res.json({ valid: csrf.validateRequest(req) }); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server!.once('listening', resolve));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

async function issue(base: string): Promise<{ token: string; cookie: string }> {
  const res = await fetch(`${base}/token`, { headers: { cookie: SESSION } });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('_amalit_csrf='))!.split(';')[0]!.split('=')[1]!;
  return { token: ((await res.json()) as { token: string }).token, cookie };
}

const byHand = async (base: string, token: string, cookie: string): Promise<boolean> => {
  const res = await fetch(`${base}/by-hand`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ _csrf: token }).toString(),
  });
  return ((await res.json()) as { valid: boolean }).valid;
};

describe('validateRequest by hand (#7745 F4)', () => {
  it('accepts the token with the current cookie, and with only the former one (a page opened before the rename)', async () => {
    const base = await boot();
    const { token, cookie } = await issue(base);
    expect(await byHand(base, token, `${SESSION}; _amalit_csrf=${cookie}`)).toBe(true);
    expect(await byHand(base, token, `${SESSION}; _hadron_csrf=${cookie}`)).toBe(true);
  });

  it('keeps its answer when the cookie is wrong, absent or the token is not the cookie\'s: the former name never rescues a wrong current one', async () => {
    const base = await boot();
    const { token, cookie } = await issue(base);
    expect(await byHand(base, token, SESSION)).toBe(false);
    expect(await byHand(base, token, `${SESSION}; _amalit_csrf=wrong; _hadron_csrf=${cookie}`)).toBe(false);
    expect(await byHand(base, token, `${SESSION}; _hadron_csrf=wrong`)).toBe(false);
    expect(await byHand(base, 'not-the-token', `${SESSION}; _amalit_csrf=${cookie}`)).toBe(false);
  });
});
