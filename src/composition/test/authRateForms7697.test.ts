/**
 * #8251 (split from #7697 item 6): each auth route's rate admission FORM is stated here, route by route, so that
 * switching a route between the page form and the JSON form fails a test that names the route.
 *
 * `buildAuthRateAdmission(db, { protocol, credential, form })` (authRate.ts): a `page` route answers a refusal with the
 * HTML page when the request names text/html; a `json` route never does, whatever Accept says. The expectation is
 * observed over HTTP on the real server with the real limiter, the same harness as src/modules/auth/auth/authRateHtml4675.test.ts, with a
 * browser Accept on every route (the one request where the two forms differ).
 *
 * Left out on purpose: the mailbox connect routes (`/auth/<provider>/start`, `/auth/<provider>` and its callback for
 * microsoft, gmail, google-cal and google-drive) build their admissions in `src/modules/platform/integrations/mailboxConnect.ts`
 * (both `json`); that is a platform module, so this auth-module pin does not state them (authRateHtml4675.test.ts drives
 * them). It lives in src/composition/test/ because it needs the assembled server (scripts/modules/README.md). The send limiters on POST /auth/email and the other oauth.ts routes (/oauth/register, /oauth/authorize/email*)
 * use their own limiters, not `buildAuthRateAdmission`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { createServerOnCleanDb, closeServerIfStarted } from './startServerFixture.js';
import { withinOneRateWindow, RATE_WINDOW_TEST_TIMEOUT_MS } from '../../shared/test/rateWindow.js';

type Form = 'page' | 'json';
/** [method, path, the form its admission is built with, where it is mounted]. The table is the stated expectation. */
const ROUTE_FORMS: Array<[string, string, Form, string]> = [
  ['GET', '/oauth/authorize', 'page', 'oauth.ts'],
  ['POST', '/oauth/authorize', 'json', 'oauth.ts'],
  ['POST', '/oauth/authorize/switch', 'json', 'oauth.ts'],
  ['POST', '/oauth/token', 'json', 'oauth.ts'],
  ['GET', '/auth/github', 'page', 'providerSignInRoutes.ts'],
  ['GET', '/auth/github/callback', 'page', 'providerSignInRoutes.ts'],
  ['GET', '/auth/google', 'page', 'providerSignInRoutes.ts'],
  ['GET', '/auth/google/callback', 'page', 'providerSignInRoutes.ts'],
  ['GET', '/auth/apple', 'page', 'providerSignInRoutes.ts'],
  ['POST', '/auth/apple/callback', 'page', 'providerSignInRoutes.ts'],
  ['GET', '/auth/email/code', 'page', 'emailSignInRoutes.ts'],
  ['GET', '/auth/email/verify', 'page', 'emailSignInRoutes.ts'],
  ['POST', '/auth/session', 'json', 'sessionRoutes.ts'],
  ['GET', '/auth/me', 'json', 'sessionRoutes.ts'],
];
const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';

let server: Server | undefined;
let base: string;
const request = (method: string, path: string) =>
  fetch(base + path, { method, headers: { Accept: BROWSER }, redirect: 'manual' });
const setPolicy = (data: Record<string, unknown>) => db.rateLimitPolicy.update({ where: { fieldClass: 'CREDENTIALS' }, data });

beforeAll(async () => {
  server = httpServer(await createServerOnCleanDb());
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await db.rateLimitBucket.deleteMany();
  // One request from this address per window: the first (the spend below) is admitted, every route after it is refused.
  await setPolicy({ enforcementMode: 'ENFORCING', principalLimit: 30, keyLimit: 30, ipLimit: 1 });
  await withinOneRateWindow(db, 'CREDENTIALS');
  await (await request('GET', '/auth/me')).arrayBuffer();
});
afterAll(async () => { vi.restoreAllMocks(); await closeServerIfStarted(server); });

describe('#8251 each auth route states its rate admission form', () => {
  it.each(ROUTE_FORMS)('%s %s is built with form %s (%s)', async (method, path, form) => {
    const r = await request(method, path);
    expect(r.status, `${method} ${path} is refused`).toBe(429);
    const type = r.headers.get('content-type') ?? '';
    // The page form answers a browser with the HTML page; the JSON form answers JSON whatever Accept says.
    expect(type, `${method} ${path} must use the ${form} form`).toMatch(form === 'page' ? /^text\/html/ : /^application\/json/);
    await r.arrayBuffer();
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('the table names every route once, with a form from the two the admission allows', () => {
    const keys = ROUTE_FORMS.map(([m, p]) => `${m} ${p}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const [, , form] of ROUTE_FORMS) expect(['page', 'json']).toContain(form);
  });
});
