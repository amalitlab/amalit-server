/**
 * #8140: `AppManagerCaller.workerCredential` and `AuthContext.workerCredential` are REQUIRED (nullable). A context built by
 * hand says whether it carries a worker session's credential (`null` when it carries none, and a comment where it judges
 * another person); a context that silently drops the field no longer compiles. The pins are `@ts-expect-error` lines, so
 * `tsc` (the CI `tsc` check) fails on main (TS2578, an unused directive) and on any later change that makes the field
 * optional again. Type-level only: nothing here runs against the database.
 */
import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import type { AppManagerCaller } from '../../modules/platform/lib/auth/appManagement.js';
import type { Context } from '../api/graphql/schema/resolvers.js';

const db = {} as AppManagerCaller['db'];

describe('the worker credential is required on a hand-built context (#8140)', () => {
  it('an AppManagerCaller must state its credential', () => {
    // @ts-expect-error `workerCredential` is required: a caller that judges another person passes `null`.
    const omitted: AppManagerCaller = { db, userId: 'u', roles: [] };
    const stated: AppManagerCaller = { db, userId: 'u', roles: [], workerCredential: null };
    expect([omitted.workerCredential, stated.workerCredential]).toEqual([undefined, null]);
  });

  it('an AuthContext must state its credential', () => {
    // @ts-expect-error `workerCredential` is required on the auth context too, so a context builder cannot drop it.
    const omitted: AuthContext = { userId: 'u', roles: [] };
    const stated: AuthContext = { userId: 'u', roles: [], workerCredential: null };
    expect([omitted.workerCredential, stated.workerCredential]).toEqual([undefined, null]);
  });

  it('a GraphQL Context, which carries the auth context, must state it as well', () => {
    // @ts-expect-error the Context inherits the required field.
    const omitted: Context = { db: {} as Context['db'], userId: 'u', roles: [] };
    expect(omitted.workerCredential).toBeUndefined();
    // Control: with the field stated the same literal compiles, so the directive above can only be answering the omission.
    const stated: Context = { db: {} as Context['db'], userId: 'u', roles: [], workerCredential: null };
    expect(stated.workerCredential).toBeNull();
  });

  it('a worker credential is still carried as is', () => {
    const credential = { id: 'c', sessionId: 's', workerId: 'w' };
    const carried: AuthContext = { workerCredential: credential };
    expect(carried.workerCredential).toBe(credential);
  });
});
