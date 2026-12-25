/**
 * #7110: a production server names no address of its own in code, so it refuses to boot without them. The refusal
 * lists every missing variable at once and never prints a value.
 */
import { describe, it, expect } from 'vitest';
import { assertProductionAddresses } from './ownAddresses.js';

const COMPLETE = {
  NODE_ENV: 'production',
  BASE_URL: 'https://api.example.test',
  FRONTEND_URL: 'https://portal.example.test',
  RESEND_API_KEY: 're_secret_value',
  EMAIL_FROM: 'Example <noreply@example.test>',
  CONTACT_EMAIL: 'contact@example.test',
};

function refusal(env: Record<string, string | undefined>): string | null {
  try {
    assertProductionAddresses(env);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

describe('assertProductionAddresses (#7110)', () => {
  it('accepts a production server with every address set', () => {
    expect(refusal(COMPLETE)).toBeNull();
  });

  it.each(['BASE_URL', 'FRONTEND_URL', 'EMAIL_FROM', 'CONTACT_EMAIL'])('refuses a missing, empty or blank %s, and names only it', (name) => {
    for (const value of [undefined, '', '  ']) {
      const message = refusal({ ...COMPLETE, [name]: value });
      expect(message).toContain(name);
      for (const other of ['BASE_URL', 'FRONTEND_URL', 'EMAIL_FROM', 'CONTACT_EMAIL'].filter((n) => n !== name)) {
        expect(message).not.toContain(other);
      }
    }
  });

  it('names every missing variable in one refusal, and prints no value', () => {
    const message = refusal({ NODE_ENV: 'production', RESEND_API_KEY: COMPLETE.RESEND_API_KEY })!;
    for (const name of ['BASE_URL', 'FRONTEND_URL', 'EMAIL_FROM', 'CONTACT_EMAIL']) expect(message).toContain(name);
    expect(message).not.toContain(COMPLETE.RESEND_API_KEY);
  });

  it('asks for the mail addresses only when a mail provider is configured', () => {
    expect(refusal({ ...COMPLETE, RESEND_API_KEY: '', EMAIL_FROM: undefined, CONTACT_EMAIL: undefined })).toBeNull();
  });

  it('asks for nothing outside production', () => {
    for (const NODE_ENV of ['development', 'test', undefined]) expect(refusal({ NODE_ENV })).toBeNull();
  });
});
