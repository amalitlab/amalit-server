import { describe, expect, it } from 'vitest';
import { connectedSignIns, signInIsEnough, strongSignIns, type SignInColumns } from './strongSignIns.js';

// amalit-server#9133 (BLIND F4 of #9095; cor:aut:030:01 "Strong sign-ins"): a column absent from a partial select must
// never read as "not connected", because that would accept an emailed link for an account that holds a strong sign-in
// (fail-open). A caller must pass every column, or the predicate refuses loudly.

const FULL: SignInColumns = { identityProvider: 'GOOGLE', appleId: null, googleId: 'g-1', githubId: null, githubUsername: null };
const COLUMNS = ['identityProvider', 'appleId', 'googleId', 'githubId', 'githubUsername'] as const;
const without = (column: (typeof COLUMNS)[number]) => {
  const partial: Record<string, unknown> = { ...FULL };
  delete partial[column];
  return partial as unknown as SignInColumns;
};
// No database is read by the predicate; a typed stand-in for the client is enough.
const NO_DB = {} as Parameters<typeof signInIsEnough>[0];

describe('#9133: a partial select is refused, not read as "not connected"', () => {
  it('a full row still reads as before (control)', async () => {
    expect(connectedSignIns(FULL)).toEqual(['google']);
    expect(await strongSignIns(NO_DB, FULL)).toEqual(['google']);
    expect(await signInIsEnough(NO_DB, FULL, 'google')).toBe(true);
    expect(await signInIsEnough(NO_DB, FULL, 'email')).toBe(false);
  });

  for (const column of COLUMNS) {
    it(`a row without ${column} throws from connectedSignIns, strongSignIns and signInIsEnough`, async () => {
      const partial = without(column);
      expect(() => connectedSignIns(partial)).toThrow(column);
      await expect(strongSignIns(NO_DB, partial)).rejects.toThrow(column);
      await expect(signInIsEnough(NO_DB, partial, 'email')).rejects.toThrow(column);
    });
  }

  it('the type refuses a partial select at compile time', () => {
    // @ts-expect-error googleId, appleId, githubId and githubUsername are missing
    const call = () => connectedSignIns({ identityProvider: 'GOOGLE' });
    expect(call).toThrow();
  });
});
