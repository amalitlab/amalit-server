/**
 * The three forms that need no sign-in each have a small fixed limit of their own, counted by the address
 * the server sees (`limiterIdentity.ip`), enforced from the start. The numbers are configuration with these defaults:
 * contact 5 an hour per address and 100 a day for everyone together, waiting list 10 an hour per address, invitation lookup
 * 60 per 15 minutes per address. An unreadable limit store refuses the contact form and the invitation lookup and serves the
 * waiting-list write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn();
vi.mock('resend', () => ({ Resend: class { emails = { send }; } }));

import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { orgQueries } from './resolvers.query.org.js';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { admitConstantWindow, admitWaitingListRate, CONTACT_FORM_CLASS, parseSharedFormAddresses, publicFormLimits, SharedAddressesError, STORE_UNREADABLE_RETRY_SECONDS } from '../../../lib/rateLimit/index.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { applyTrustProxy } from '../../../auth/trustedProxies.js';

type Fn = (p: unknown, a: Record<string, unknown>, ctx: unknown) => Promise<unknown>;
const M = orgMutations as unknown as Record<'sendContactMessage' | 'joinWaitingList', Fn>;
const Q = orgQueries as unknown as Record<'invitation', Fn>;
const at = (ip: string, database: unknown = db) => ({ db: database, limiterIdentity: Object.freeze({ ip, internal: false }) });
const contact = (ctx: unknown, n = 1) => M.sendContactMessage(null, { name: `V${n}`, email: 'visitor@example.test', message: 'hello' }, ctx);
const join = (ctx: unknown, email: string) => M.joinWaitingList(null, { email }, ctx);
const lookup = (ctx: unknown, slug = 'no-such-code') => Q.invitation(null, { slug }, ctx);
async function refusal(p: Promise<unknown>): Promise<{ code?: string; retryAfterSeconds?: number } | 'OK'> {
  try { await p; return 'OK'; } catch (e) {
    const x = (e as { extensions?: { code?: string; retryAfterSeconds?: number } }).extensions;
    return { code: x?.code, retryAfterSeconds: x?.retryAfterSeconds };
  }
}
const unreadableStore = (extra: Record<string, unknown> = {}) => ({
  $transaction: async () => { throw Object.assign(new Error('store down'), { code: 'P1001' }); },
  ...extra,
});

beforeEach(async () => {
  await cleanDb(db);
  await db.waitingListItem.deleteMany({});
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'Example <noreply@mail.example.test>');
  vi.stubEnv('CONTACT_EMAIL', 'contact@example.test');
  send.mockReset().mockResolvedValue({ data: { id: 'em_1' }, error: null });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('the limits and their defaults', () => {
  it('the defaults are the gate\'s numbers', () => {
    expect(publicFormLimits({})).toEqual({
      contact: { perAddress: 5, windowSeconds: 3600 }, contactAll: { perWindow: 100, windowSeconds: 86_400 },
      waitingList: { perAddress: 10, windowSeconds: 3600 }, invitation: { perAddress: 60, windowSeconds: 900 },
      shared: { waitingList: { perAddress: 120, windowSeconds: 3600 }, invitation: { perAddress: 600, windowSeconds: 900 } },
    });
  });
  it('are configuration: an environment value replaces a default; a value that is not a whole number above zero is ignored', () => {
    const l = publicFormLimits({ PUBLIC_FORM_CONTACT_PER_ADDRESS: '2', PUBLIC_FORM_CONTACT_PER_DAY: '7', PUBLIC_FORM_WAITLIST_PER_ADDRESS: '0', PUBLIC_FORM_INVITATION_PER_ADDRESS: 'many' });
    expect(l.contact.perAddress).toBe(2);
    expect(l.contactAll.perWindow).toBe(7);
    expect(l.waitingList.perAddress).toBe(10);
    expect(l.invitation.perAddress).toBe(60);
  });
});

describe('contact form', () => {
  it('beyond 5 an hour from one address is refused with RATE_LIMITED and a retry hint; no sixth mail; another address is unaffected', async () => {
    for (let i = 0; i < 5; i++) expect(await refusal(contact(at('203.0.113.7'), i))).toBe('OK');
    const sixth = await refusal(contact(at('203.0.113.7'), 6));
    expect(sixth).toMatchObject({ code: 'RATE_LIMITED' });
    expect((sixth as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    expect(send).toHaveBeenCalledTimes(5);
    expect(await refusal(contact(at('203.0.113.8')))).toBe('OK');
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('the daily cap holds across addresses', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_DAY', '3');
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) expect(await refusal(contact(at(ip)))).toBe('OK');
    expect(await refusal(contact(at('198.51.100.4')))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('an attempt one address\'s own limit refuses does not spend the daily cap', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '1');
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_DAY', '3');
    expect(await refusal(contact(at('198.51.100.1')))).toBe('OK');
    for (let i = 0; i < 6; i++) expect(await refusal(contact(at('198.51.100.1')))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(await refusal(contact(at('198.51.100.2')))).toBe('OK');
    expect(await refusal(contact(at('198.51.100.3')))).toBe('OK');
    expect(await refusal(contact(at('198.51.100.4')))).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('an unreadable limit store refuses the contact form and sends nothing', async () => {
    expect(await refusal(contact(at('203.0.113.9', unreadableStore())))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('waiting list', () => {
  it('a repeated address (any case, any spacing) adds one row and still answers true', async () => {
    const ctx = at('203.0.113.20');
    expect(await join(ctx, 'Person@Example.test')).toBe(true);
    expect(await join(ctx, ' person@example.TEST ')).toBe(true);
    expect(await db.waitingListItem.count({ where: { email: 'person@example.test' } })).toBe(1);
  });

  it('beyond 10 an hour from one address is refused and adds no row; another address is unaffected', async () => {
    const ctx = at('203.0.113.21');
    for (let i = 0; i < 10; i++) expect(await join(ctx, `wl${i}@example.test`)).toBe(true);
    expect(await refusal(join(ctx, 'wl10@example.test'))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(await db.waitingListItem.count({ where: { email: { startsWith: 'wl' } } })).toBe(10);
    expect(await db.waitingListItem.count({ where: { email: 'wl10@example.test' } })).toBe(0);
    expect(await join(at('203.0.113.22'), 'q@example.test')).toBe(true);
  });

  it('an unreadable limit store serves the write', async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const out = await join(at('203.0.113.23', unreadableStore({ waitingListItem: { createMany } })), 'p@example.test');
    expect(out).toBe(true);
    expect(createMany).toHaveBeenCalledTimes(1);
  });

  // #9648: the unique index decides a repeated address, so simultaneous first submissions add one row. Each call comes from its
  // own address, so the limiter's per-address lock does not line them up one behind the other.
  it('twelve simultaneous first submissions of one address add one row, and every call answers true', async () => {
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => join(at(`198.51.100.${100 + i}`), 'Race@Example.test')));
    expect(answers).toEqual(Array(12).fill(true));
    expect(await db.waitingListItem.count({ where: { email: 'race@example.test' } })).toBe(1);
  });

  it('the table itself refuses a second row of one address (the unique index), and the first row keeps its requested features', async () => {
    expect(await M.joinWaitingList(null, { email: 'keep@example.test', requestedFeatures: 'first' }, at('203.0.113.24'))).toBe(true);
    expect(await M.joinWaitingList(null, { email: 'keep@example.test', requestedFeatures: 'second' }, at('203.0.113.24'))).toBe(true);
    await expect(db.waitingListItem.create({ data: { email: 'keep@example.test' } })).rejects.toMatchObject({ code: 'P2002' });
    expect(await db.waitingListItem.findMany({ where: { email: 'keep@example.test' } })).toMatchObject([{ requestedFeatures: 'first' }]);
  });
});

describe('invitation lookup', () => {
  it('beyond the limit from one address is refused with RATE_LIMITED; another address is unaffected', async () => {
    vi.stubEnv('PUBLIC_FORM_INVITATION_PER_ADDRESS', '4');
    const ctx = at('203.0.113.30');
    for (let i = 0; i < 4; i++) expect(await lookup(ctx)).toBeNull();
    expect(await refusal(lookup(ctx))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(await lookup(at('203.0.113.31'))).toBeNull();
  });

  it('a real code still answers within the limit', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'invpub', urn: `invpub-${generateId()}` } });
    const sender = await db.user.create({ data: { id: generateId(), githubId: 90417, githubUsername: 'invpub', handle: 'invpub', name: 'Sender' } });
    await db.userInvitation.create({ data: { id: generateId(), slug: 'invpub-code', organization: { connect: { id: org.id } }, sender: { connect: { id: sender.id } }, memberRole: 'CONTRIBUTOR', maxActivations: 1 } });
    expect(await lookup(at('203.0.113.32'), 'invpub-code')).toMatchObject({ memberRole: 'CONTRIBUTOR' });
  });

  it('an unreadable limit store refuses the lookup and reads nothing', async () => {
    const findUnique = vi.fn();
    expect(await refusal(lookup(at('203.0.113.33', unreadableStore({ userInvitation: { findUnique } }))))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('each form counts in its own bucket', () => {
  it('using one form up for an address leaves the other two open for it, and each still refuses at its own limit', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '2');
    vi.stubEnv('PUBLIC_FORM_WAITLIST_PER_ADDRESS', '3');
    vi.stubEnv('PUBLIC_FORM_INVITATION_PER_ADDRESS', '4');
    const ctx = at('203.0.113.60');
    for (let i = 0; i < 2; i++) expect(await refusal(contact(ctx, i))).toBe('OK');
    expect(await refusal(contact(ctx))).toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 3; i++) expect(await join(ctx, `bk${i}@example.test`)).toBe(true);
    expect(await refusal(join(ctx, 'bk3@example.test'))).toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 4; i++) expect(await lookup(ctx)).toBeNull();
    expect(await refusal(lookup(ctx))).toMatchObject({ code: 'RATE_LIMITED' });
    // and the contact form, used up first, did not borrow from the others: it is still refused at 2, not at 3 or 4
    expect(await refusal(contact(ctx))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('an unreadable limit store (#9648)', () => {
  it('refuses the contact form and the invitation lookup with a short retry hint, not the whole window', async () => {
    const contactRefusal = await refusal(contact(at('203.0.113.70', unreadableStore())));
    const lookupRefusal = await refusal(lookup(at('203.0.113.71', unreadableStore())));
    for (const r of [contactRefusal, lookupRefusal]) {
      expect(r).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: STORE_UNREADABLE_RETRY_SECONDS });
    }
    expect(STORE_UNREADABLE_RETRY_SECONDS).toBeLessThanOrEqual(10);
  });

  it('a window shorter than the outage hint is named as it is: the hint is the smaller of the two (#9753)', async () => {
    // No form has a window under the hint (they are 900 s and up), so the clamp is reached through the shared admission itself.
    const identity = { ip: '203.0.113.72', internal: false };
    const refused = async (windowSeconds: number, failClosed = true) => {
      try { await admitConstantWindow(unreadableStore() as never, CONTACT_FORM_CLASS, 5, windowSeconds, identity, failClosed); return 'served'; }
      catch (e) { return (e as { extensions?: { code?: string; retryAfterSeconds?: number } }).extensions; }
    };
    for (const windowSeconds of [1, 2, STORE_UNREADABLE_RETRY_SECONDS - 1]) {
      expect(await refused(windowSeconds)).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: windowSeconds });
    }
    for (const windowSeconds of [STORE_UNREADABLE_RETRY_SECONDS, STORE_UNREADABLE_RETRY_SECONDS + 1, 3600]) {
      expect(await refused(windowSeconds)).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: STORE_UNREADABLE_RETRY_SECONDS });
    }
    expect(await refused(2, false)).toBe('served'); // a window that is not fail-closed serves on an unreadable store, as before
  });
});

describe('the address', () => {
  it('a call with no readable address emits one fixed observation per form, never the address; a call with one emits none', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const none = { db, limiterIdentity: undefined };
      await join(none, 'noaddr@example.test');
      await lookup(none);
      await contact(none);
      const noAddress = () => info.mock.calls.filter(c => c[0] === 'rate-limit-observation' && (c[1] as { mode?: string }).mode === 'NO_ADDRESS').map(c => c[1]);
      expect(noAddress()).toEqual([
        { fieldClass: 'WAITING_LIST_FORM', dimension: 'ip', mode: 'NO_ADDRESS' },
        { fieldClass: 'INVITATION_LOOKUP', dimension: 'ip', mode: 'NO_ADDRESS' },
        { fieldClass: 'CONTACT_FORM', dimension: 'ip', mode: 'NO_ADDRESS' },
      ]);
      info.mockClear();
      await join(at('203.0.113.72'), 'addr@example.test');
      expect(noAddress()).toEqual([]);
    } finally { info.mockRestore(); }
  });

  it('a call with no address the server could read is counted under one shared name, not skipped', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '1');
    const none = { db, limiterIdentity: undefined };
    expect(await refusal(contact(none))).toBe('OK');
    expect(await refusal(contact(none))).toMatchObject({ code: 'RATE_LIMITED' });
  });
});

describe('the portal host: PUBLIC_FORM_SHARED_ADDRESSES', () => {
  const PORTAL = '192.0.2.50';
  beforeEach(() => { vi.stubEnv('PUBLIC_FORM_SHARED_ADDRESSES', PORTAL); });

  it('an address in the setting gets the shared numbers on the waiting list and the invitation lookup; one outside it stays strict', async () => {
    vi.stubEnv('PUBLIC_FORM_WAITLIST_PER_ADDRESS', '2');
    vi.stubEnv('PUBLIC_FORM_SHARED_WAITLIST_PER_ADDRESS', '5');
    vi.stubEnv('PUBLIC_FORM_INVITATION_PER_ADDRESS', '2');
    vi.stubEnv('PUBLIC_FORM_SHARED_INVITATION_PER_ADDRESS', '5');
    for (let i = 0; i < 5; i++) expect(await join(at(PORTAL), `sh${i}@example.test`)).toBe(true);
    expect(await refusal(join(at(PORTAL), 'sh5@example.test'))).toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 5; i++) expect(await lookup(at(PORTAL))).toBeNull();
    expect(await refusal(lookup(at(PORTAL)))).toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 2; i++) expect(await join(at('192.0.2.51'), `st${i}@example.test`)).toBe(true);
    expect(await refusal(join(at('192.0.2.51'), 'st2@example.test'))).toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 2; i++) expect(await lookup(at('192.0.2.51'))).toBeNull();
    expect(await refusal(lookup(at('192.0.2.51')))).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('the contact form skips the per-address hour on the shared address, and the daily cap still refuses beyond it', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '2');
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_DAY', '7');
    for (let i = 0; i < 7; i++) expect(await refusal(contact(at(PORTAL), i))).toBe('OK');
    expect(await refusal(contact(at(PORTAL)))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(await refusal(contact(at('192.0.2.52')))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(send).toHaveBeenCalledTimes(7);
  });

  it('an empty setting is strict for every address', async () => {
    vi.stubEnv('PUBLIC_FORM_SHARED_ADDRESSES', '');
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '2');
    for (let i = 0; i < 2; i++) expect(await refusal(contact(at(PORTAL), i))).toBe('OK');
    expect(await refusal(contact(at(PORTAL)))).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('a call with no readable address is never shared', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '1');
    const none = { db, limiterIdentity: undefined };
    expect(await refusal(contact(none))).toBe('OK');
    expect(await refusal(contact(none))).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('an IPv6 entry matches the address in the form the limiter counts (its /56), an IPv4-mapped one as IPv4', () => {
    expect([...parseSharedFormAddresses('2001:db8:1:2::9, ::ffff:192.0.2.7')]).toEqual(['2001:db8:1::/56', '192.0.2.7']);
  });

  it('a malformed entry is refused, naming it, and refuses boot in every environment', async () => {
    for (const bad of ['nope', '192.0.2.0/24', 'fe80::1%eth0', '192.0.2.1,,192.0.2.2', ',', ' , ']) {
      expect(() => parseSharedFormAddresses(bad), bad).toThrow(SharedAddressesError);
    }
    expect(() => parseSharedFormAddresses('192.0.2.0/24')).toThrow(/"192\.0\.2\.0\/24"/);
    for (const NODE_ENV of ['development', 'production']) {
      const set = vi.fn();
      await expect(applyTrustProxy({ set } as never, { NODE_ENV, PUBLIC_FORM_SHARED_ADDRESSES: 'nope' })).rejects.toThrow(SharedAddressesError);
      expect(set).not.toHaveBeenCalled();
    }
  });

  describe('matching is on the address after trust-proxy resolution', () => {
    // The existing trustedProxies.test.ts pins the walk itself ("unset: a peer outside Cloudflare's ranges cannot spoof X-Forwarded-For").
    const servers: Server[] = [];
    afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise(r => { s.close(r); s.closeAllConnections(); }))); });
    async function form(): Promise<string> {
      const app = express();
      app.set('trust proxy', []);
      app.get('/', async (req, res) => {
        res.json({ refused: (await refusal(admitWaitingListRate(db, transportRateIdentity({} as never, req.ip)))) !== 'OK' });
      });
      const server = createServer(app);
      servers.push(server);
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    }
    it('a forwarded header naming the shared address, from a peer that is not trusted, changes nothing', async () => {
      vi.stubEnv('PUBLIC_FORM_SHARED_ADDRESSES', '192.0.2.77');
      vi.stubEnv('PUBLIC_FORM_WAITLIST_PER_ADDRESS', '2');
      vi.stubEnv('PUBLIC_FORM_SHARED_WAITLIST_PER_ADDRESS', '50');
      const url = await form();
      const ask = async () => (await (await fetch(url, { headers: { 'x-forwarded-for': '192.0.2.77' } })).json()) as { refused: boolean };
      expect([(await ask()).refused, (await ask()).refused, (await ask()).refused]).toEqual([false, false, true]);
    });
  });
});
