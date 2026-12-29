/** #9051: each clause of the candidate prefilter, so none can be dropped or loosened unnoticed (cor:acl:010:01). */
import { expect, it } from 'vitest';
import { memberAppSpaceWhere } from './memberAppSpaceCandidates.js';

it('offers only live, person-owned Apps the caller is a member of, and only their team spaces and install memories', () => {
  expect(memberAppSpaceWhere({ userId: 'u1' })).toStrictEqual({
    ownerUserId: { not: 'u1' },
    OR: [
      { class: 'app', userMemoryOfAgentId: null },
      { class: 'system', isInstallMemory: true },
    ],
    app: { is: { deletedAt: null, uninstalledAt: null, ownerUserId: { not: null }, members: { some: { userId: 'u1' } } } },
  });
});

it.each([
  ['no user', {}],
  ['a null user', { userId: null }],
  ['an impersonation', { userId: 'u1', impersonation: { orgId: 'o', adminUserId: 'a' } }],
])('offers nothing to %s', (_label, caller) => {
  expect(memberAppSpaceWhere(caller)).toBeUndefined();
});
