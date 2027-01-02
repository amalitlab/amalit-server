import { describe, expect, it } from 'vitest';
import { requireUserOwnedAssetAuthority } from './userOwnedAssetAuthority.js';

// #10056: the rule on its own, with no database. `requireUserOwnedAssetAuthority` runs after the write gate, on the locked memory row.
const MESSAGE = 'fail-closed message';
const run = (memory: { organizationId: string | null; ownerUserId: string | null }, uploadedBy: string | null, userId: string) =>
  () => requireUserOwnedAssetAuthority(memory, uploadedBy, { userId }, MESSAGE);

describe('requireUserOwnedAssetAuthority', () => {
  it('fails closed with NOT_FOUND and the given message for a memory with neither organization nor owner, whoever the caller is', () => {
    expect(run({ organizationId: null, ownerUserId: null }, 'u1', 'u1')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND', message: MESSAGE }));
    expect(run({ organizationId: null, ownerUserId: null }, null, 'u1')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  });
  it('fails closed for a memory that has an organization', () => {
    expect(run({ organizationId: 'o1', ownerUserId: 'u1' }, 'u1', 'u1')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  });
  it('admits the uploader, and the owner whoever uploaded', () => {
    expect(run({ organizationId: null, ownerUserId: 'o' }, 'u1', 'u1')).not.toThrow();
    expect(run({ organizationId: null, ownerUserId: 'o' }, 'u1', 'o')).not.toThrow();
    expect(run({ organizationId: null, ownerUserId: 'o' }, null, 'o')).not.toThrow();
  });
  it('does not take a missing uploader for the caller', () => {
    expect(run({ organizationId: null, ownerUserId: 'o' }, null, 'u1')).toThrowError(expect.objectContaining({ code: 'PERMISSION_DENIED' }));
  });
  it('does not match a server-authored asset (no uploader) to a caller whose id is also null', () => {
    expect(run({ organizationId: null, ownerUserId: 'o' }, null, null as never)).toThrowError(expect.objectContaining({ code: 'PERMISSION_DENIED' }));
  });
  it('refuses anyone else with PERMISSION_DENIED', () => {
    expect(run({ organizationId: null, ownerUserId: 'o' }, 'u1', 'u2')).toThrowError(expect.objectContaining({ code: 'PERMISSION_DENIED' }));
  });
});
