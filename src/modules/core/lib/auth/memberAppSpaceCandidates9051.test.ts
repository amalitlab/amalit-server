/** #9051: each clause of the candidate prefilter, so none can be dropped or loosened unnoticed (cor:acl:010:01). */
import { expect, it } from 'vitest';
import { adminCandidateWhere, memberAppSpaceWhere } from './memberAppSpaceCandidates.js';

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

// #9307: the admin candidate query keeps what `scope` carries in `AND` and `OR`; the exclusion joins them, never replaces them.
const EXCLUDE = { NOT: { class: 'personal' as const } };
it('keeps an AND array that scope carries, next to the exclusion', () => {
  const own = { class: 'knowledge' as const };
  expect(adminCandidateWhere({ AND: [own] }, EXCLUDE)).toStrictEqual({ deletedAt: null, AND: [own, EXCLUDE] });
});
it('keeps a single AND object that scope carries', () => {
  const own = { class: 'knowledge' as const };
  expect(adminCandidateWhere({ AND: own }, EXCLUDE)).toStrictEqual({ deletedAt: null, AND: [own, EXCLUDE] });
});
it('keeps an OR that scope carries, outside the AND', () => {
  const or = [{ id: 'a' }, { id: 'b' }];
  expect(adminCandidateWhere({ OR: or }, EXCLUDE)).toStrictEqual({ OR: or, deletedAt: null, AND: [EXCLUDE] });
});
it.each([
  ['an id filter', { id: { in: ['m1'] } }, { id: { in: ['m1'] }, deletedAt: null, AND: [EXCLUDE] }],
  ['no scope', {}, { deletedAt: null, AND: [EXCLUDE] }],
])('gives the rows it gave before for %s', (_label, scope, want) => {
  expect(adminCandidateWhere(scope, EXCLUDE)).toStrictEqual(want);
});
it('lets scope never lift deletedAt', () => {
  expect(adminCandidateWhere({ deletedAt: { not: null } }, EXCLUDE).deletedAt).toBeNull();
});

// hadron-internal#287: the clause each credential gets.
it.each([
  ['an App key', { userId: 'u1', appId: 'b', appKeyId: 'k' }, 'b'],
  ['a run', { userId: 'u1', appId: 'b', clientId: 'run:r' }, 'b'],
  ['a selection', { userId: 'u1', appId: 'b' }, undefined],
])('limits the offer by App for %s as its credential says', (_label, caller, appId) => {
  expect(memberAppSpaceWhere(caller)?.appId).toBe(appId);
});
