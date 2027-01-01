/**
 * #6122 — unit pin for `appKeyCaller`'s `!ctx.userId` arm. A call that carries an App key AND a user must not
 * read as a pure key caller, or it would be recorded as a host-key use and judged under the key-only gates.
 */
import { describe, it, expect } from 'vitest';
import { appKeyCaller } from './scopes.js';

describe('appKeyCaller (#6122)', () => {
  it('answers the key for a pure App-key context', () => {
    expect(appKeyCaller({ appKeyId: 'key1', appId: 'app1' })).toEqual({ appKeyId: 'key1', appId: 'app1' });
  });

  it('answers null when the context also carries a user', () => {
    expect(appKeyCaller({ appKeyId: 'key1', appId: 'app1', userId: 'user1' })).toBeNull();
  });

  it('answers null without an appKeyId (a person with an active App)', () => {
    expect(appKeyCaller({ appId: 'app1' })).toBeNull();
    expect(appKeyCaller({ appId: 'app1', userId: 'user1' })).toBeNull();
  });

  it('answers null without an appId', () => {
    expect(appKeyCaller({ appKeyId: 'key1' })).toBeNull();
  });
});
