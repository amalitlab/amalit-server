/**
 * amalit-server#8932 (S8a, item 2) — the page a person lands on with a link, and its start route, on the running app.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { joinFake, leaveFake } from '../../modules/fed/test/registryFixture.js';
import { LINK_PAGE_SCRIPT, LINK_START_LIMIT } from '../../modules/fed/api/linkRoutes.js';

let http: Server;
let base: string;
beforeAll(async () => {
  http = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });
afterEach(() => { leaveFake(); vi.unstubAllEnvs(); });

const start = (body: unknown, from = '203.0.113.1') => fetch(`${base}/auth/link/start`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify(body),
});

describe('#8932 GET /auth/link', () => {
  it('is the same page for everyone, with no-store, no-referrer and a content-security policy', async () => {
    await joinFake();
    const one = await fetch(`${base}/auth/link`, { headers: { cookie: 'a=1' } });
    const two = await fetch(`${base}/auth/link?x=1`);
    expect(one.status).toBe(200);
    expect(await one.text()).toBe(await two.text());
    expect(one.headers.get('cache-control')).toBe('no-store');
    expect(one.headers.get('referrer-policy')).toBe('no-referrer');
    expect(one.headers.get('content-security-policy')).toContain("script-src 'self'");
    // Requests go only to this origin, and the start and cancel posts send no cookie (SECURITY P3 6).
    for (const part of ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) {
      expect(one.headers.get('content-security-policy')).toContain(part);
    }
    expect(LINK_PAGE_SCRIPT).toContain("credentials:'omit'");
    expect(one.headers.get('set-cookie')).toBeNull();
  });

  it('the page\'s script removes the fragment before any request', async () => {
    const script = await (await fetch(`${base}/auth/link/link.js`)).text();
    expect(script).toBe(LINK_PAGE_SCRIPT);
    const replace = script.indexOf('history.replaceState');
    expect(replace).toBeGreaterThan(-1);
    expect(script.indexOf('location.hash')).toBeLessThan(replace);
    expect(replace).toBeLessThan(script.indexOf('fetch('));
    expect(script).toContain('sessionStorage');
  });

  it('on an island the page says the server does not accept links', async () => {
    const page = await (await fetch(`${base}/auth/link`)).text();
    expect(page).toContain('Account links are not accepted here');
    expect(page).not.toContain('/auth/link/link.js');
  });
});

describe('#8932 POST /auth/link/start', () => {
  it('on an island the start route refuses', async () => {
    const answer = await start({ link: 'a.b.c' }, '203.0.113.9');
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ error: { code: 'LINK_REFUSED' } });
    expect(answer.headers.get('cache-control')).toBe('no-store');
  });

  it('is limited per client address', async () => {
    await joinFake();
    expect(LINK_START_LIMIT).toBe(10); // the number the PR states (SECURITY P3 6)
    for (let i = 0; i < LINK_START_LIMIT; i++) expect((await start({ link: 'junk' }, '198.51.100.7')).status).toBe(400);
    const over = await start({ link: 'junk' }, '198.51.100.7');
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ error: { code: 'RATE_LIMITED' } });
    // Another address is not limited by the first one's tries.
    expect((await start({ link: 'junk' }, '198.51.100.8')).status).toBe(400);
  });

  it('POST /auth/link/cancel answers 204 always', async () => {
    await joinFake();
    expect((await fetch(`${base}/auth/link/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(204);
  });
});
