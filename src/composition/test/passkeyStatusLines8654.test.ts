/**
 * amalit-server#8654 (N1, N2, F3 from the #8640 deltas): the add-a-passkey page's two status lines. The page script runs
 * against the served HTML in a linkedom document, as in src/modules/auth/api/ceremonyClientPages3700.test.ts. Nothing here changes what the
 * page sends: the pins read the requests and assert they are the same as before.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';

let server: Server | undefined;
let base: string;

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', 'example.test');
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', 'https://sign.example.test');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_ID', 'gh-client');
  vi.stubEnv('GITHUB_OAUTH_APP_CLIENT_SECRET', 'gh-secret');
  vi.stubEnv('GITHUB_ORG', '');
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => e ? reject(e) : resolve()));
  server = undefined;
  vi.unstubAllEnvs();
});

const get = async (path: string) => (await fetch(`${base}${path}`)).text();
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const options = { account: { handle: 'ana' }, publicKey: { challenge: 'AA', user: { id: 'AA' }, excludeCredentials: [] } };

/** `answers` are the fetch replies in order; an answer `{ network: true }` rejects the fetch like a lost connection. */
async function load(answers: Array<{ status?: number; body?: unknown; network?: boolean }>, opts: { clock?: { now: number } } = {}) {
  let html = await get('/passkeys/register');
  html = html.replace('<div id="confirm-choices">',
    '<p class="done" id="confirm-live"><span role="status"><strong>Confirmed with GitHub</strong>.</span> <span id="minutes-left" data-seconds-left="600" role="timer">10 minutes left</span> to add your passkey.</p><div id="confirm-choices" hidden>');
  const { document, window } = parseHTML(html);
  const queue = structuredClone(answers);
  const calls: Array<{ path: string; body: unknown }> = [];
  const fetchFake = async (path: string, init?: { body?: string }) => {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    const a = queue.shift() ?? { status: 500 };
    if (a.network) throw new TypeError('Failed to fetch');
    const status = a.status ?? 200; return { ok: status < 300, status, json: async () => a.body };
  };
  const assertion = { rawId: new Uint8Array([1]), response: { authenticatorData: new Uint8Array([1]), clientDataJSON: new Uint8Array([1]), signature: new Uint8Array([1]) } };
  const intervals = { set: 0, cleared: 0, tick: undefined as undefined | (() => void) };
  const assigned: string[] = [];
  (window as any).location = { assign: (u: string) => { assigned.push(u); } };
  const listeners: Record<string, Array<() => void>> = {};
  (document as any).addEventListener = (n: string, f: () => void) => { (listeners[n] ??= []).push(f); };
  const RealDate = Date;
  const FakeDate = Object.assign(function (...a: unknown[]) { return new (RealDate as any)(...(a.length ? a : [opts.clock?.now ?? RealDate.now()])); }, { now: () => opts.clock?.now ?? RealDate.now() });
  const script = await get('/passkeys/assets/ceremony.js');
  runInNewContext(script, {
    document, window: Object.assign(window, { confirm: () => true }), fetch: fetchFake,
    navigator: { credentials: { get: async () => assertion, create: async () => ({ id: 'x', rawId: new Uint8Array([1]), type: 'public-key', response: { clientDataJSON: new Uint8Array([1]), attestationObject: new Uint8Array([1]) }, getClientExtensionResults: () => ({}) }) } },
    btoa, atob, Uint8Array, JSON, Error, TypeError, Date: FakeDate, Promise, Array, Number, Math,
    setInterval: (f: () => void) => { intervals.set++; intervals.tick = f; return 7; }, clearInterval: () => { intervals.cleared++; },
  });
  const ev = () => new (document.defaultView as any).Event('click');
  const visible = () => { listeners.visibilitychange?.forEach((f) => f()); };
  return { document, calls, assigned, intervals, visible, ev, unconsumed: () => queue.length };
}

describe('#8654 N1: the countdown line does not outlive the spent confirmation', () => {
  it('after register/start the minutes-left text no longer says "N minutes left"', async () => {
    const { document, ev, calls } = await load([{ body: { ceremonyId: 'c', challenge: 'AA' } }, { body: options }, { body: { kind: 'first' } }]);
    document.getElementById('add-first')!.dispatchEvent(ev());
    await flush();
    // the account check is open; the confirmation is spent
    expect(calls.map((c) => c.path)).toEqual(['/passkeys/register/challenge', '/passkeys/register/start']);
    const live = document.getElementById('confirm-live')!;
    expect(live.hidden).toBe(false);
    expect(live.textContent).not.toMatch(/minutes? left/);
    expect(live.textContent).toContain('Confirmed with GitHub');
  });
});

describe('#8654 F3: the countdown stops at zero', () => {
  it('a tab coming back after zero does not re-run the tick and move focus again', async () => {
    const clock = { now: Date.now() };
    const { document, intervals, visible } = await load([], { clock });
    let focused = 0;
    (document.getElementById('confirm-step') as any).focus = () => { focused++; };
    clock.now += 11 * 60 * 1000;
    intervals.tick!();
    expect(focused).toBe(1);
    visible(); visible();
    expect(focused).toBe(1);
  });
});

describe('#8654 N2: a finish whose reply was lost says so', () => {
  const finishLost = (answer: { network?: boolean; status?: number }) => [
    { body: { ceremonyId: 'c', challenge: 'AA' } }, { body: options }, answer];
  for (const [name, answer] of [['a network failure', { network: true }], ['a 500', { status: 500 }]] as const) {
    it(`${name} on the finish POST: plain words, a check-the-list button, no retry inside the ceremony`, async () => {
      const { document, ev, calls, assigned } = await load(finishLost(answer));
      document.getElementById('add-first')!.dispatchEvent(ev());
      await flush();
      document.getElementById('confirm-account')!.dispatchEvent(ev());
      await flush();
      const status = document.getElementById('status-first')!;
      expect(status.textContent).toMatch(/couldn't confirm your passkey was saved/i);
      expect(status.textContent).toMatch(/confirm it's you again/i);
      expect(status.querySelector('button')!.textContent).toBe('Open my passkey list');
      expect(status.textContent).not.toContain('Try again');
      status.querySelector('button')!.dispatchEvent(ev());
      expect(assigned).toEqual(['/passkeys/revoke']); // the passkey list page, pinned (#8798 LOCAL P2)
      expect(document.getElementById('confirm-choices')!.hasAttribute('hidden')).toBe(false);
      // what the page sends is unchanged: one challenge, one start, one finish, and nothing after
      expect(calls.map((c) => c.path)).toEqual(['/passkeys/register/challenge', '/passkeys/register/start', '/passkeys/register/finish']);
    });
  }
});

describe('#8654 N2 (BLIND P3 a, P3 b): focus stays on the message; the later-passkey path says the same', () => {
  it('the non-vouched path leaves focus on the message and its button, not on the sign-in step', async () => {
    const { document, ev } = await load([{ body: { ceremonyId: 'c', challenge: 'AA' } }, { body: options }, { network: true }]);
    const order: string[] = [];
    (document.getElementById('status-first') as any).focus = () => order.push('status');
    (document.getElementById('confirm-step') as any).focus = () => order.push('step');
    document.getElementById('add-first')!.dispatchEvent(ev());
    await flush();
    document.getElementById('confirm-account')!.dispatchEvent(ev());
    await flush();
    expect(order[order.length - 1]).toBe('status');
  });

  it('the later-passkey (vouched) path shows the same message on its own line, with no retry', async () => {
    const { document, ev, calls } = await load([{ body: { ceremonyId: 'c', challenge: 'AA' } }, { body: options }, { network: true }]);
    document.getElementById('add-later')!.dispatchEvent(ev());
    await flush();
    document.getElementById('confirm-account')!.dispatchEvent(ev());
    await flush();
    const status = document.getElementById('status-later')!;
    expect(status.textContent).toMatch(/couldn't confirm your passkey was saved/i);
    expect(status.querySelector('button')!.textContent).toBe('Open my passkey list');
    expect(calls.map((c) => c.path)).toEqual(['/passkeys/register/challenge', '/passkeys/register/start', '/passkeys/register/finish']);
    // A vouched page never had sign-in choices to bring back: showConfirmAgain is for the non-vouched path only (#8831 item 1).
    expect(document.getElementById('confirm-choices')!.hasAttribute('hidden')).toBe(true);
  });

  // #8831 item 2: after a finish whose reply was lost, the ceremony is spent (`open = null`): the next opener click starts a
  // NEW ceremony and finishes it with its own id; nothing from the spent one is reused. Nothing reads `open` between the two
  // today, so this pins the intent rather than a difference a mutant can show.
  it('a second click after a lost finish starts a new ceremony and finishes it with its own id', async () => {
    const fresh = { ok: true };
    const { document, ev, calls } = await load([
      { body: { ceremonyId: 'c1', challenge: 'AA' } }, { body: options }, { network: true },
      { body: { ceremonyId: 'c2', challenge: 'AA' } }, { body: options }, { body: { kind: 'later', fresh } },
    ]);
    document.getElementById('add-later')!.dispatchEvent(ev());
    await flush();
    document.getElementById('confirm-account')!.dispatchEvent(ev());
    await flush();
    expect(document.getElementById('status-later')!.textContent).toMatch(/couldn't confirm your passkey was saved/i);
    document.getElementById('add-later')!.dispatchEvent(ev());
    await flush();
    document.getElementById('confirm-account')!.dispatchEvent(ev());
    await flush();
    expect(calls.map((c) => c.path)).toEqual([
      '/passkeys/register/challenge', '/passkeys/register/start', '/passkeys/register/finish',
      '/passkeys/register/challenge', '/passkeys/register/start', '/passkeys/register/finish',
    ]);
    expect((calls[2].body as { ceremonyId: string }).ceremonyId).toBe('c1');
    expect((calls[5].body as { ceremonyId: string }).ceremonyId).toBe('c2');
    expect(document.getElementById('status-later')!.textContent).toMatch(/Passkey added/);
  });
});
