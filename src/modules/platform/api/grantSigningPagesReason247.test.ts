/**
 * hadron-internal#247, page half: the server-served grant signing pages (one grant, and a selection) show the `unsignableReason`
 * the proof answer carries (amalit-server#8805), once, as its own sentence, and show nothing of the kind when the field is absent
 * (a viewer the issuer gate refused gets no view at all, so there is nothing to show). The page scripts run against the served
 * HTML in a linkedom document, with the proof answers faked.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { ENDED_REASON, UNSIGNABLE_REASON } from '../lib/signing/grantCeremony.js';

let server: Server | undefined;
let base: string;

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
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

const author = { name: 'ana', via: null, run: false, agent: null };
const holder = { kind: 'user', id: 'u-max-01', name: 'max' };

/** Serve the page, run its script, press "Use passkey", and let the faked proof answer render. */
async function open(kind: 'one' | 'selection', proof: unknown) {
  const dir = kind === 'one' ? '/grant-signing' : '/grant-selection-signing';
  const html = await get(`${dir}/abc`);
  const { document, window } = parseHTML(html);
  const queue: Array<{ body: unknown }> = [{ body: { challenge: 'AA', rpId: 'example.test', ceremonyId: 'c' } }, { body: proof }];
  const fetchFake = async () => { const a = queue.shift() ?? { body: {} }; return { ok: true, status: 200, json: async () => a.body }; };
  const assertion = { rawId: new Uint8Array([1]), response: { authenticatorData: new Uint8Array([1]), clientDataJSON: new Uint8Array([1]), signature: new Uint8Array([1]) } };
  const script = await get(`${dir}/ceremony.js`);
  runInNewContext(script, {
    document, window: Object.assign(window, { PublicKeyCredential: class {} }), fetch: fetchFake, location: { pathname: `${dir}/abc` },
    navigator: { credentials: { get: async () => assertion } },
    btoa, atob, Uint8Array, JSON, Error, Date, Promise, Array, Number, Math, encodeURIComponent, setTimeout,
  });
  document.getElementById('go')!.dispatchEvent(new window.Event('click'));
  await flush();
  const text = () => document.getElementById('view')!.textContent ?? '';
  return { document, text, buttons: () => [...document.querySelectorAll('button')].map((b) => b.textContent) };
}

const oneView = (unsignableReason?: string | null) => ({
  summary: null, requesterReason: 'because', reasonAuthor: author, requester: { name: 'dan', via: null }, holder, app: { urn: 'hrn:app:x:y' },
  startsAt: null, expiresAt: null, maxUses: null, requestExpiresAt: '2030-01-01T00:00:00.000Z',
  ...(unsignableReason === undefined ? {} : { unsignableReason }),
});
const item = (grantId: string, status: string, o: Record<string, unknown> = {}) => ({
  grantId, status, endedState: null, summary: status === 'OFFERED' ? `Grant ${grantId}.` : null, requesterReason: 'because', reasonAuthor: author, holder,
  startsAt: null, expiresAt: null, maxUses: null, ...o,
});
const selView = (items: unknown[]) => ({ app: { urn: 'hrn:app:x:y' }, requester: { name: 'dan', via: null }, requestExpiresAt: '2030-01-01T00:00:00.000Z', items });

describe('the one-grant page', () => {
  it('shows the reason a grant cannot be signed, and the sentence that says so', async () => {
    const p = await open('one', { outcome: 'open', canSign: false, view: oneView(UNSIGNABLE_REASON.WORKER_ASKED) });
    expect(p.text()).toContain(UNSIGNABLE_REASON.WORKER_ASKED);
    expect(p.text()).toContain('You cannot sign this grant.');
    expect(p.text().split(UNSIGNABLE_REASON.WORKER_ASKED).length - 1).toBe(1);
    expect(p.buttons()).not.toContain('Sign with passkey');
  });

  it.each([['absent', undefined], ['null', null]] as const)('shows no reason when the field is %s (still says it cannot be signed)', async (_l, reason) => {
    const p = await open('one', { outcome: 'open', canSign: false, view: oneView(reason) });
    expect(p.text()).toContain('You cannot sign this grant.');
    expect(p.text()).not.toContain('revokeGrant');
    expect(p.text()).not.toContain('undefined');
    expect(p.text()).not.toContain('null');
  });

  it('#8368 the "Held by" row names the holder by its id beside its name', async () => {
    const p = await open('one', { outcome: 'open', canSign: false, view: oneView(null) });
    expect(p.text()).toContain('Held bymax (user, id u-max-01)');
  });

  it('#8368 a holder whose name is gone still shows its id; an id or name that looks like markup is shown as text', async () => {
    const gone = await open('one', { outcome: 'open', canSign: false, view: { ...oneView(null), holder: { kind: 'app', id: 'a-7', name: null } } });
    expect(gone.text()).toContain('Held by(unnamed) (app, id a-7)');
    const marked = await open('one', { outcome: 'open', canSign: false, view: { ...oneView(null), holder: { kind: 'agent', id: '<b>x</b>', name: '<i>n</i>' } } });
    expect(marked.text()).toContain('Held by<i>n</i> (agent, id <b>x</b>)');
    expect(marked.document.querySelector('#view b, #view i')).toBeNull();
  });

  it('shows no reason on a grant that can be signed', async () => {
    const p = await open('one', { outcome: 'open', canSign: true, sessionNonce: undefined, view: oneView(null) });
    expect(p.buttons()).toContain('Sign with passkey');
    expect(p.text()).not.toContain('You cannot sign this grant.');
  });

  it('an ended request shows the server\'s sentence for its state, and the old line when there is none', async () => {
    const withReason = await open('one', { outcome: 'ended', state: 'STALE', unsignableReason: ENDED_REASON.STALE });
    expect(withReason.text()).toContain(ENDED_REASON.STALE);
    expect(withReason.text()).not.toContain('Ask for a new signature request to sign again.');
    const without = await open('one', { outcome: 'ended', state: 'STALE' });
    expect(without.text()).toContain('Ask for a new signature request to sign again.');
  });
});

describe('the selection page', () => {
  it('shows each item\'s own reason under it, and none under a signable item', async () => {
    const p = await open('selection', { outcome: 'open', canSign: true, offered: ['a'], view: selView([
      item('a', 'OFFERED', { unsignableReason: null }),
      item('b', 'UNREADABLE', { unsignableReason: UNSIGNABLE_REASON.WORKER_ASKED }),
      item('c', 'ENDED', { endedState: 'STALE', unsignableReason: ENDED_REASON.STALE }),
    ]) });
    expect(p.text()).toContain(UNSIGNABLE_REASON.WORKER_ASKED);
    expect(p.text()).toContain(ENDED_REASON.STALE);
    expect(p.text().split(UNSIGNABLE_REASON.WORKER_ASKED).length - 1).toBe(1);
    expect(p.text()).toContain('Grant a.');
  });

  it('#8368 each item\'s "Held by" row names the holder by its id beside its name', async () => {
    const p = await open('selection', { outcome: 'open', canSign: true, offered: ['g1'], view: selView([item('g1', 'OFFERED', { unsignableReason: null })]) });
    expect(p.text()).toContain('Held bymax (user, id u-max-01)');
  });

  it('#8368 an item whose holder name is gone still shows its id, and markup in it is text', async () => {
    const p = await open('selection', { outcome: 'open', canSign: true, offered: ['g1'], view: selView([item('g1', 'OFFERED', { unsignableReason: null, holder: { kind: 'worker', id: '<b>w</b>', name: null } })]) });
    expect(p.text()).toContain('Held by(unnamed) (worker, id <b>w</b>)');
    expect(p.document.querySelector('#view b')).toBeNull();
  });

  it('falls back to the page\'s own note for an item with no reason', async () => {
    const p = await open('selection', { outcome: 'open', canSign: false, offered: [], view: selView([item('b', 'UNREADABLE'), item('c', 'ENDED', { endedState: 'STALE' })]) });
    expect(p.text()).toContain('This grant is not shown and will not be signed');
    expect(p.text()).toContain('This grant can no longer be signed (STALE).');
    expect(p.text()).toContain('You cannot sign any of these grants.');
    expect(p.text()).not.toContain('revokeGrant');
  });

  it('an ended selection shows the server\'s sentence for its state', async () => {
    const p = await open('selection', { outcome: 'ended', state: 'WITHDRAWN', unsignableReason: ENDED_REASON.WITHDRAWN });
    expect(p.text()).toContain(ENDED_REASON.WITHDRAWN);
  });
});
