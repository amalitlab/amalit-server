import { describe, expect, it } from 'vitest';
import { ownsSession } from './sessionOwnership.js';

const userSession = { id: 's', userId: 'alice', appId: 'app-a' };
const appSession = { id: 's', userId: null, appId: 'app-a' };

describe('session attribution ownership (#1662)', () => {
  it.each([
    [{ workerCredential: null, userId: 'alice' }, userSession, true],
    [{ workerCredential: null, userId: 'bob' }, userSession, false],
    [{ workerCredential: null, appId: 'app-a' }, userSession, true],
    [{ workerCredential: null, appId: 'app-a' }, appSession, true],
    [{ workerCredential: null, appId: 'app-b' }, userSession, false],
    [{ workerCredential: null, appId: 'app-b' }, appSession, false],
    [{ workerCredential: null, userId: 'bob', appId: 'app-a' }, userSession, false],
    [{ workerCredential: null, userId: 'alice', appId: 'app-b' }, userSession, true],
    [{ workerCredential: null, userId: 'alice', appId: 'app-a' }, appSession, false],
    [{ workerCredential: null, userId: 'alice', impersonation: {} }, userSession, false],
    [{ workerCredential: null, appId: 'app-a', impersonation: {} }, appSession, false],
    [{ workerCredential: null }, appSession, false],
    [{ workerCredential: null }, { id: 's', userId: null, appId: null }, false],
    [{ workerCredential: null, appId: 'app-a' }, { id: 's', userId: 'alice', appId: null }, false],
    // #1880 (S3): a worker session's credential owns its one session, not its holder's others.
    [{ userId: 'alice', workerCredential: { sessionId: 's' } }, userSession, true],
    [{ userId: 'alice', workerCredential: { sessionId: 'other' } }, userSession, false],
  ])('principal %j on %j owns=%s', (principal, session, expected) => {
    expect(ownsSession(principal, session)).toBe(expected);
  });
});
