/**
 * amalit-server#8932 (S8a): the start and cancel routes' answers, on a bare app with the start step stubbed (BLIND F4). The step
 * itself is pinned in `lib/acceptLinkStart.test.ts`; this pins only what the routes make of its results.
 */
import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const step = vi.hoisted(() => ({ start: vi.fn(), cancel: vi.fn() }));
vi.mock('../lib/acceptLinkStart.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/acceptLinkStart.js')>()),
  acceptLinkStart: step.start,
  cancelLinkStart: step.cancel,
}));
const { AcceptLinkRefused } = await import('../lib/acceptLinkStart.js');
const { mountLinkRoutes } = await import('./linkRoutes.js');

let http: Server;
let base: string;
let from = 0;
beforeAll(async () => {
  const app = express();
  app.use(express.json()); // as the request frame mounts it: the default limit, 100 kB
  mountLinkRoutes(app);
  http = createServer(app);
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
});
afterAll(async () => { await new Promise((resolve) => http.close(resolve)); });
beforeEach(() => { step.start.mockReset(); step.cancel.mockReset(); });

// A fresh client address per request, so the start limit never answers for these.
const post = (path: string, body: unknown) => fetch(`${base}/auth/link/${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${++from}` }, body: JSON.stringify(body),
});

describe('#8932 POST /auth/link/start: the answers', () => {
  it('200 with the summary, no-store', async () => {
    const summary = { ceremony: 'c'.repeat(43), handle: 'pat', issuer: { id: 'a', url: 'https://a.example.test' }, proof: 'email', expiresAt: 1 };
    step.start.mockResolvedValue(summary);
    const r = await post('start', { link: 'x' });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toContain('no-store');
    expect(await r.json()).toEqual(summary);
  });

  it.each([['LINK_REFUSED', 400], ['LINK_HANDLE_TAKEN_HERE', 400], ['REGISTRY_UNAVAILABLE', 503]] as const)('%s is %i, with the code alone', async (code, status) => {
    step.start.mockRejectedValue(new AcceptLinkRefused(code));
    const r = await post('start', { link: 'x' });
    expect(r.status).toBe(status);
    expect(await r.json()).toEqual({ error: { code } });
  });

  it('any other error is a 500 that carries none of its text', async () => {
    step.start.mockRejectedValue(new Error('secret detail'));
    const r = await post('start', { link: 'x' });
    expect(r.status).toBe(500);
    expect(await r.text()).not.toContain('secret detail');
  });

  it('a token of the largest accepted size, and one past it, reach the step (the body limit is above 32 KB)', async () => {
    step.start.mockRejectedValue(new AcceptLinkRefused('LINK_REFUSED'));
    for (const size of [32_768, 40_000]) expect((await post('start', { link: 'x'.repeat(size) })).status).toBe(400);
    expect(step.start.mock.calls.map(([, link]) => (link as string).length)).toEqual([32_768, 40_000]);
  });
});

describe('#8932 POST /auth/link/cancel', () => {
  it('is 204 whether the step succeeds or throws', async () => {
    step.cancel.mockResolvedValue(undefined);
    expect((await post('cancel', { link: 'x', ceremony: 'y' })).status).toBe(204);
    step.cancel.mockRejectedValue(new Error('down'));
    expect((await post('cancel', { link: 'x', ceremony: 'y' })).status).toBe(204);
  });
});
