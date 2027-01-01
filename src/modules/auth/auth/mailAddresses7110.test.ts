/**
 * #7110: every mail this server sends carries the configured sender, and with none configured the send is refused
 * before the provider is called. The contact form goes to the configured recipient.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const send = vi.fn();
vi.mock('resend', () => ({ Resend: class { emails = { send }; } }));

import { isEmailSenderConfigured, sendAccountDeletionNotice, sendCeremonySignInLink, sendMagicLink, sendPasskeyRegisteredNotice } from './email.js';
import { orgMutations } from '../api/graphql/schema/resolvers.mutation.org.js';
import { db } from '../../../shared/integrations/db/client.js';

const SENDER = 'Example <noreply@mail.example.test>';
const CONTACT = 'contact@example.test';
const TO = 'person@example.test';

const tokens = { create: vi.fn(), deleteMany: vi.fn() };
const SENDERS: Array<[string, () => Promise<void>]> = [
  ['sendMagicLink', () => sendMagicLink(TO, { emailVerificationToken: tokens } as never)],
  ['sendAccountDeletionNotice', () => sendAccountDeletionNotice(TO)],
  ['sendCeremonySignInLink', () => sendCeremonySignInLink(TO, 'https://api.example.test/v?t=1')],
  ['sendPasskeyRegisteredNotice', () => sendPasskeyRegisteredNotice(TO, { kind: 'later', label: 'laptop', registeredAt: new Date() })],
];
// The form is limited by address, so each call comes from an address of its own: counted up in 198.18.0.0/24 (RFC 2544),
// never drawn at random, and outside the 192.0.2.x, 198.51.100.x and 203.0.113.x addresses resolvers.publicFormRate.test.ts uses (#9648).
let nextContactAddress = 0;
const sendContact = () => (orgMutations as unknown as {
  sendContactMessage: (p: unknown, a: { name: string; email: string; message: string }, ctx: unknown) => Promise<boolean>;
}).sendContactMessage(null, { name: 'A', email: TO, message: 'hello' }, { db, limiterIdentity: { ip: `198.18.0.${++nextContactAddress}`, internal: false } });

const fetchSpy = vi.fn();

beforeEach(() => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', SENDER);
  vi.stubEnv('CONTACT_EMAIL', CONTACT);
  send.mockReset().mockResolvedValue({ data: { id: 'em_1' }, error: null });
  tokens.create.mockReset();
  fetchSpy.mockReset().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('mail addresses come from configuration (#7110)', () => {
  it.each(SENDERS)('%s sends from EMAIL_FROM', async (_name, call) => {
    await call();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ from: SENDER, to: TO });
  });

  it.each(SENDERS)('%s refuses without EMAIL_FROM and calls no provider', async (_name, call) => {
    vi.stubEnv('EMAIL_FROM', '');
    await expect(call()).rejects.toThrow('EMAIL_FROM env var is required');
    expect(send).not.toHaveBeenCalled();
    // A sign-in token whose link can never be sent is not written.
    expect(tokens.create).not.toHaveBeenCalled();
  });

  it('sendContactMessage sends from EMAIL_FROM to CONTACT_EMAIL', async () => {
    await expect(sendContact()).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ from: SENDER, to: CONTACT });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['EMAIL_FROM', 'CONTACT_EMAIL'])('sendContactMessage refuses without %s and sends nothing', async (name) => {
    vi.stubEnv(name, '');
    await expect(sendContact()).rejects.toThrow('Email service not configured');
    expect(send).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Joran F3 (#7153): the contact form posted to the provider and answered true whatever came back.
  it('sendContactMessage fails when the mail provider refuses the message', async () => {
    send.mockResolvedValue({ data: null, error: { name: 'validation_error', message: `bad recipient ${CONTACT}` } });
    fetchSpy.mockResolvedValue(new Response('{"name":"validation_error"}', { status: 422 }));
    await expect(sendContact()).rejects.toThrow(/^mail provider did not acknowledge: validation_error$/);
  });

  it('sendContactMessage fails, naming no address, when the mail provider cannot be reached', async () => {
    send.mockRejectedValue(new Error(`connect ECONNRESET while sending to ${CONTACT}`));
    fetchSpy.mockRejectedValue(new Error(`connect ECONNRESET while sending to ${CONTACT}`));
    const err = await sendContact().then(() => null, (e: Error) => e);
    expect(err?.message).toBe('mail provider send failed: Error');
  });

  // Jill F2 / Joran F6 (#7153): a provider key without a sender is not a configured sender, so the notice jobs mark
  // the notice unavailable instead of claiming it and burning a try.
  it('isEmailSenderConfigured needs both RESEND_API_KEY and EMAIL_FROM', () => {
    expect(isEmailSenderConfigured()).toBe(true);
    vi.stubEnv('EMAIL_FROM', ' ');
    expect(isEmailSenderConfigured()).toBe(false);
    vi.stubEnv('EMAIL_FROM', SENDER);
    vi.stubEnv('RESEND_API_KEY', '');
    expect(isEmailSenderConfigured()).toBe(false);
  });
});
