/** hadron-server#7097 — the caller kind of a request line: a kind of credential, never an identifier. */
import { describe, expect, it } from 'vitest';
import { callerKind } from './callerKind.js';

describe('#7097 callerKind', () => {
  it('names the credential kind, impersonation first', () => {
    expect(callerKind({ impersonation: {} as never, userId: 'u', signInCredential: true })).toBe('impersonation');
    expect(callerKind({ appKeyId: 'k', userId: 'u' })).toBe('app_key');
    expect(callerKind({ apiKeyId: 'k', oauthClientId: 'c', userId: 'u' })).toBe('oauth_key');
    expect(callerKind({ apiKeyId: 'k', userId: 'u' })).toBe('user_key');
    expect(callerKind({ signInCredential: true, userId: 'u' })).toBe('sign_in');
    expect(callerKind({})).toBe('anonymous');
  });
});
