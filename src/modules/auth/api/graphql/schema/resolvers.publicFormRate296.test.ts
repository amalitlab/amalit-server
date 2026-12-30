/**
 * hadron-internal#296: the three forms that need no sign-in each have a small fixed limit of their own, counted by the address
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
import { publicFormLimits } from '../../../lib/rateLimit/index.js';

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

describe('#296 the limits and their defaults', () => {
  it('the defaults are the gate\'s numbers', () => {
    expect(publicFormLimits({})).toEqual({
      contact: { perAddress: 5, windowSeconds: 3600 }, contactAll: { perWindow: 100, windowSeconds: 86_400 },
      waitingList: { perAddress: 10, windowSeconds: 3600 }, invitation: { perAddress: 60, windowSeconds: 900 },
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

describe('#296 contact form', () => {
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

describe('#296 waiting list', () => {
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
    const create = vi.fn().mockResolvedValue({});
    const findFirst = vi.fn().mockResolvedValue(null);
    const out = await join(at('203.0.113.23', unreadableStore({ waitingListItem: { create, findFirst } })), 'p@example.test');
    expect(out).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('#296 invitation lookup', () => {
  it('beyond the limit from one address is refused with RATE_LIMITED; another address is unaffected', async () => {
    vi.stubEnv('PUBLIC_FORM_INVITATION_PER_ADDRESS', '4');
    const ctx = at('203.0.113.30');
    for (let i = 0; i < 4; i++) expect(await lookup(ctx)).toBeNull();
    expect(await refusal(lookup(ctx))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(await lookup(at('203.0.113.31'))).toBeNull();
  });

  it('a real code still answers within the limit', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'inv296', urn: `inv296-${generateId()}` } });
    const sender = await db.user.create({ data: { id: generateId(), githubId: 29601, githubUsername: 'inv296', handle: 'inv296', name: 'Sender' } });
    await db.userInvitation.create({ data: { id: generateId(), slug: 'inv296-code', organization: { connect: { id: org.id } }, sender: { connect: { id: sender.id } }, memberRole: 'CONTRIBUTOR', maxActivations: 1 } });
    expect(await lookup(at('203.0.113.32'), 'inv296-code')).toMatchObject({ memberRole: 'CONTRIBUTOR' });
  });

  it('an unreadable limit store refuses the lookup and reads nothing', async () => {
    const findUnique = vi.fn();
    expect(await refusal(lookup(at('203.0.113.33', unreadableStore({ userInvitation: { findUnique } }))))).toMatchObject({ code: 'RATE_LIMITED' });
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('#296 the address', () => {
  it('a call with no address the server could read is counted under one shared name, not skipped', async () => {
    vi.stubEnv('PUBLIC_FORM_CONTACT_PER_ADDRESS', '1');
    const none = { db, limiterIdentity: undefined };
    expect(await refusal(contact(none))).toBe('OK');
    expect(await refusal(contact(none))).toMatchObject({ code: 'RATE_LIMITED' });
  });
});
