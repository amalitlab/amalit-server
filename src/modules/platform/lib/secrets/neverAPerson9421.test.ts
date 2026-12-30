/**
 * #9421 item 5: `neverAPerson` is the one early-empty predicate of `currentPerson` and of `mySecretReadClients` and its page. Each way a
 * caller can never be a person is pinned alone, so dropping one condition from the predicate turns exactly one row red.
 */
import { describe, expect, it } from 'vitest';
import type { ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { neverAPerson } from './readClientList.js';

const person = { userId: 'u1' } as unknown as ContextBase;

describe('neverAPerson', () => {
  it('is false for a signed-in person acting directly', () => {
    expect(neverAPerson(person)).toBe(false);
  });

  it.each([
    ['no user', { userId: undefined }],
    ['an App key', { appKeyId: 'k1' }],
    ['impersonation', { impersonation: { actorId: 'a1' } }],
    ['a run principal', { clientId: 'run:app1' }],
  ])('is true for %s', (_name, extra) => {
    expect(neverAPerson({ ...person, ...extra } as unknown as ContextBase)).toBe(true);
  });
});
