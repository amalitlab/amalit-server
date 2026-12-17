/**
 * #7110: every mail this server sends carries the configured sender, and with none configured the send is refused
 * before the provider is called. The contact form goes to the configured recipient.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const send = vi.fn();
vi.mock('resend', () => ({ Resend: class { emails = { send }; } }));

import { sendAccountDeletionNotice, sendCeremonySignInLink, sendMagicLink, sendPasskeyRegisteredNotice } from './email.js';
import { orgMutations } from '../api/graphql/schema/resolvers.mutation.org.js';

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
const sendContact = () => (orgMutations as unknown as {
  sendContactMessage: (p: unknown, a: { name: string; email: string; message: string }) => Promise<boolean>;
}).sendContactMessage(null, { name: 'A', email: TO, message: 'hello' });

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
    expect(JSON.parse(fetchSpy.mock.calls[0]![1].body)).toMatchObject({ from: SENDER, to: CONTACT });
  });

  it.each(['EMAIL_FROM', 'CONTACT_EMAIL'])('sendContactMessage refuses without %s and sends nothing', async (name) => {
    vi.stubEnv(name, '');
    await expect(sendContact()).rejects.toThrow('Email service not configured');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
