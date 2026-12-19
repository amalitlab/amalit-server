/**
 * #6560 HTTP shell of the passkey confirmation page: the same bytes for every id, never cached or framed, gone with either
 * passkey switch off, and no proof opened without the ceremony Origin. The served script is run in a small synthetic DOM
 * (no browser, no WebAuthn): it shows the act before approval and a minted key or invitation slug once, as text only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { type Server } from 'node:http';
import { runInNewContext } from 'node:vm';
import { mountActConfirmationRoutes } from './actConfirmationRoutes.js';

let server: Server | undefined;
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});
async function host(signing: boolean, registration: boolean) {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', String(signing)); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', String(registration));
  const app = express(); mountActConfirmationRoutes(app);
  server = app.listen(0, '127.0.0.1'); await new Promise<void>((r) => server!.once('listening', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe('#6560 confirmation page shell', () => {
  it('is byte identical for every id, no-store and protected from framing', async () => {
    const base = await host(true, true);
    const a = await fetch(`${base}/confirmations/real-id`), b = await fetch(`${base}/confirmations/missing`);
    expect(await a.text()).toBe(await b.text());
    expect(a.headers.get('cache-control')).toBe('no-store');
    expect(a.headers.get('x-frame-options')).toBe('DENY');
    expect(a.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it.each([[false, true], [true, false], [false, false]])('has no page or proof route with signing=%s registration=%s', async (s, r) => {
    const base = await host(s, r);
    expect((await fetch(`${base}/confirmations/missing`)).status).toBe(404);
    expect((await fetch(`${base}/confirmations/missing/proof/challenge`, { method: 'POST' })).status).toBe(404);
  });

  it('refuses a missing or foreign Origin before opening any proof', async () => {
    vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'http://localhost:4000');
    const base = await host(true, true);
    for (const headers of [{}, { origin: 'https://evil.example' }] as Array<Record<string, string>>) {
      const r = await fetch(`${base}/confirmations/missing/proof/challenge`, { method: 'POST', headers });
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ code: 'FORBIDDEN' });
    }
  });
});

class El {
  children: El[] = []; hidden = false; disabled = false; textContent = ''; id = ''; onclick?: () => Promise<void>; focused = false;
  constructor(public tagName: string) { Object.defineProperty(this, 'innerHTML', { set() { throw new Error('unsafe HTML'); } }); }
  append(...n: El[]) { this.children.push(...n); }
  replaceChildren(...n: El[]) { this.children = [...n]; }
  focus() { this.focused = true; }
}
const texts = (e: El): string[] => [e.textContent, ...e.children.flatMap(texts)].filter(Boolean);

async function page(summary: Record<string, unknown>, done: Record<string, unknown> | { code: string }) {
  const base = await host(true, true);
  const script = await (await fetch(`${base}/confirmations/ceremony.js`)).text();
  const els = Object.fromEntries(['status', 'review', 'result', 'start', 'title'].map((id) => [id, new El(id)]));
  els.review.hidden = true; els.result.hidden = true;
  const failed = 'code' in done;
  const fetchModel = vi.fn(async (url: string) => ({
    ok: !(url.endsWith('/complete') && failed),
    json: async () => url.endsWith('/proof/challenge') ? { challenge: 'AA', rpId: 'localhost', ceremonyId: 'proof' }
      : url.endsWith('/proof') ? { outcome: 'confirm', summary, challenge: 'AA', rpId: 'localhost', ceremonyId: 'complete' } : done,
  }));
  const get = vi.fn(async () => ({ rawId: new ArrayBuffer(1), response: { authenticatorData: new ArrayBuffer(1), clientDataJSON: new ArrayBuffer(1), signature: new ArrayBuffer(1) } }));
  runInNewContext(script, { document: { getElementById: (id: string) => els[id], createElement: (t: string) => new El(t) },
    location: { pathname: '/confirmations/request' }, navigator: { credentials: { get } }, fetch: fetchModel, Uint8Array, ArrayBuffer, Date, Intl,
    btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'), atob: (s: string) => Buffer.from(s, 'base64').toString('binary') });
  await els.start.onclick!();
  return { els, fetchModel, approve: async () => { const b = els.review.children.find((c) => c.tagName === 'button')!; await b.onclick!(); } };
}

describe('#6560 confirmation page model (Node VM; no browser)', () => {
  it('shows what is approved first, then the new key once, as text', async () => {
    const { els, approve, fetchModel } = await page({ act: 'API_KEY_MINT', change: 'Create a new API key labelled "<b>laptop</b>"', details: [], expiresAt: '2030-01-02T03:04:05Z' },
      { act: 'API_KEY_MINT', rawKey: 'hdr_user_' + 'a'.repeat(64) });
    expect(texts(els.review)).toContain('Create a new API key labelled "<b>laptop</b>"');
    expect(fetchModel.mock.calls.some(([u]) => String(u).endsWith('/complete'))).toBe(false);
    await approve();
    expect(fetchModel.mock.calls.some(([u]) => String(u).endsWith('/complete'))).toBe(true);
    expect(els.result.hidden).toBe(false);
    expect(texts(els.result)).toContain('hdr_user_' + 'a'.repeat(64));
    expect(texts(els.result).join(' ')).toContain('shown only once');
  });

  it('shows an OWNER invitation slug once', async () => {
    const { els, approve } = await page({ act: 'OWNER_GRANT', change: 'Create an invitation to become an OWNER of Acme (acme)', details: [['Invitee email', 'a@b.test']], expiresAt: '2030-01-02T03:04:05Z' },
      { act: 'OWNER_GRANT', invitationSlug: 'slug-canary' });
    expect(texts(els.review)).toEqual(expect.arrayContaining(['Invitee email', 'a@b.test']));
    await approve();
    expect(texts(els.result)).toContain('slug-canary');
  });

  it('warns that a deletion cannot be undone, and names the sole-owner block in words', async () => {
    const { els, approve } = await page({ act: 'ACCOUNT_DELETE', change: 'Delete your own account (@ana)', details: [], expiresAt: '2030-01-02T03:04:05Z' }, { code: 'SOLE_ORG_OWNER' });
    expect(texts(els.review)).toContain('Deleting an account cannot be undone.');
    await approve();
    expect(els.status.textContent).toMatch(/only owner of an organization/);
    expect(els.result.hidden).toBe(true);
  });
});
