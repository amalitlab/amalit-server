import { describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { testContext } from './testContext.js';

describe('#8224: the shared test context', () => {
  it('is a caller that is nobody, with the worker credential stated as null', () => {
    const ctx = testContext(db);
    expect(ctx.workerCredential).toBeNull();
    expect(ctx.roles).toEqual([]);
    expect(ctx.userId).toBeUndefined();
    expect(ctx.db).toBe(db);
  });

  it('takes the fields the test states, a worker credential included', () => {
    const credential = { id: 'c', sessionId: 's', workerId: 'w' } as const;
    const ctx = testContext(db, { userId: 'u1', roles: ['READER'], workerCredential: credential });
    expect(ctx).toMatchObject({ userId: 'u1', roles: ['READER'], workerCredential: credential });
    expect(ctx.db).toBe(db);
  });
});
